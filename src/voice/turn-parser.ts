import { z } from 'zod';
import { Lang } from '../contracts/common.ts';
import { Turn } from '../contracts/turn.ts';

export type TurnParserHandlers = {
  onLanguage(lang: Lang): void;
  onLine(key: string): void;
  onFact(id: string): void;
  onSentence(text: string): void;
  onDone(turn: Turn): void;
  onError(e: Error): void;
  schema?: z.ZodType<Turn>;
  now?: () => number;
};

type Frame =
  | { kind: 'object'; state: 'key_or_end' | 'colon' | 'val' | 'comma_or_end'; key: string }
  | { kind: 'array'; state: 'val_or_end' | 'comma_or_end' };

type StrRole = 'key' | 'language' | 'line' | 'fact' | 'text' | 'other';

const SENTENCE_END = new Set(['.', '?', '!', '।']);
const ABBR = /\b(Dr|Mr|Mrs|Ms|St|No|Rs)\.$/i;
const LITERAL = /^(?:true|false|null|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?)$/;
const HEX4 = /^[0-9a-fA-F]{4}$/;
const ESCAPES: Record<string, string> = { '"': '"', '\\': '\\', '/': '/', b: '\b', f: '\f', n: '\n', r: '\r', t: '\t' };

const isWs = (ch: string) => ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r';
const wordCount = (s: string) => s.trim().split(/\s+/).filter(Boolean).length;

/**
 * Character-level streaming parser for strict-JSON Turn replies (05 §2.4).
 * Never calls JSON.parse on partial input; emits language, lines, facts, and sentences as they complete.
 */
export function createTurnParser(h: TurnParserHandlers): { push(delta: string): void; end(): void } {
  const schema = h.schema ?? Turn;
  const now = h.now ?? (() => Date.now());

  let raw = '';
  let done = false;
  let rootStarted = false;
  let rootClosed = false;
  const stack: Frame[] = [];

  let inString = false;
  let strRole: StrRole = 'other';
  let strBuf = '';
  let escaped = false;
  let unicodeHex: string | null = null;
  let literal = '';

  let sentBuf = '';
  let pendingStop = false;
  let pendingComma = false;
  let clauseReleased = false;
  let textStartMs = 0;

  const fail = (err: unknown) => {
    if (done) return;
    done = true;
    h.onError(err instanceof Error ? err : new Error(String(err)));
  };

  const emitSentence = (text: string) => {
    const trimmed = text.trim();
    if (trimmed) h.onSentence(trimmed);
  };

  const pushTextChar = (ch: string) => {
    if (pendingStop) {
      if (ch === '\n') {
        emitSentence(sentBuf);
        sentBuf = '';
        pendingStop = false;
        pendingComma = false;
        clauseReleased = true;
        return;
      }
      if (isWs(ch)) {
        pendingStop = false;
        if (ABBR.test(sentBuf)) {
          sentBuf += ch;
        } else {
          emitSentence(sentBuf);
          sentBuf = '';
          pendingComma = false;
          clauseReleased = true;
        }
        return;
      }
      sentBuf += ch;
      pendingStop = SENTENCE_END.has(ch);
      return;
    }

    if (pendingComma) {
      pendingComma = false;
      if (isWs(ch) && !clauseReleased && now() - textStartMs >= 350 && wordCount(sentBuf) >= 6) {
        emitSentence(sentBuf);
        sentBuf = '';
        clauseReleased = true;
        return;
      }
    }

    if (ch === '\n') {
      if (sentBuf.trim()) {
        emitSentence(sentBuf);
        clauseReleased = true;
      }
      sentBuf = '';
      pendingComma = false;
      return;
    }

    if (SENTENCE_END.has(ch)) {
      sentBuf += ch;
      pendingStop = true;
      pendingComma = false;
      return;
    }

    if (ch === ',') {
      sentBuf += ch;
      if (!clauseReleased) pendingComma = true;
      return;
    }

    sentBuf += ch;
  };

  const acceptChar = (ch: string) => {
    if (strRole === 'text') pushTextChar(ch);
    else if (strRole !== 'other') strBuf += ch;
  };

  const finishValue = () => {
    const top = stack.at(-1);
    if (!top) {
      rootClosed = true;
      return;
    }
    top.state = 'comma_or_end';
  };

  const openString = () => {
    const top = stack.at(-1);
    inString = true;
    escaped = false;
    unicodeHex = null;
    strBuf = '';
    if (top?.kind === 'object' && top.state === 'key_or_end') {
      strRole = 'key';
      return;
    }
    if (top?.kind === 'object' && top.state === 'val') {
      if (stack.length === 1 && top.key === 'language') strRole = 'language';
      else if (
        stack.length === 3 &&
        stack[0]?.kind === 'object' &&
        stack[0].key === 'parts' &&
        stack[1]?.kind === 'array' &&
        (top.key === 'line' || top.key === 'fact' || top.key === 'text')
      ) {
        strRole = top.key;
        if (strRole === 'text') {
          sentBuf = '';
          pendingStop = false;
          pendingComma = false;
          clauseReleased = false;
          textStartMs = now();
        }
      } else {
        strRole = 'other';
      }
      return;
    }
    strRole = 'other';
  };

  const closeString = () => {
    inString = false;
    const top = stack.at(-1);
    if (strRole === 'key') {
      if (top?.kind === 'object') {
        top.key = strBuf;
        top.state = 'colon';
      }
      return;
    }
    if (strRole === 'language') {
      if (Lang.safeParse(strBuf).success) h.onLanguage(strBuf as Lang);
    } else if (strRole === 'line') {
      h.onLine(strBuf);
    } else if (strRole === 'fact') {
      h.onFact(strBuf);
    } else if (strRole === 'text') {
      emitSentence(sentBuf);
      sentBuf = '';
      pendingStop = false;
      pendingComma = false;
    }
    finishValue();
  };

  const stepToken = (ch: string): boolean => {
    if (isWs(ch)) return true;

    if (!rootStarted) {
      if (ch !== '{') {
        fail(new Error('Expected root object'));
        return false;
      }
      rootStarted = true;
      stack.push({ kind: 'object', state: 'key_or_end', key: '' });
      return true;
    }

    if (rootClosed) {
      fail(new Error('Unexpected trailing data after JSON'));
      return false;
    }

    const top = stack.at(-1);
    if (!top) {
      fail(new Error('Unexpected token outside root'));
      return false;
    }

    if (top.kind === 'object') {
      if (top.state === 'key_or_end') {
        if (ch === '}' && top.key === '') {
          stack.pop();
          finishValue();
          return true;
        }
        if (ch === '"') {
          openString();
          return true;
        }
        fail(new Error(`Expected object key or }, got ${ch}`));
        return false;
      }
      if (top.state === 'colon') {
        if (ch === ':') {
          top.state = 'val';
          return true;
        }
        fail(new Error(`Expected :, got ${ch}`));
        return false;
      }
      if (top.state === 'comma_or_end') {
        if (ch === ',') {
          top.state = 'key_or_end';
          return true;
        }
        if (ch === '}') {
          stack.pop();
          finishValue();
          return true;
        }
        fail(new Error(`Expected , or }, got ${ch}`));
        return false;
      }
    } else {
      if (top.state === 'comma_or_end') {
        if (ch === ',') {
          top.state = 'val_or_end';
          return true;
        }
        if (ch === ']') {
          stack.pop();
          finishValue();
          return true;
        }
        fail(new Error(`Expected , or ], got ${ch}`));
        return false;
      }
      if (ch === ']' && top.state === 'val_or_end') {
        stack.pop();
        finishValue();
        return true;
      }
    }

    // Expecting a value (top.kind === 'object' && top.state === 'val', or array && val_or_end)
    if (ch === '"') {
      openString();
      return true;
    }
    if (ch === '{') {
      stack.push({ kind: 'object', state: 'key_or_end', key: '' });
      return true;
    }
    if (ch === '[') {
      stack.push({ kind: 'array', state: 'val_or_end' });
      return true;
    }
    if (/[tfn0-9-]/.test(ch)) {
      literal = ch;
      return true;
    }
    fail(new Error(`Unexpected token ${ch}`));
    return false;
  };

  return {
    push(delta: string) {
      if (done || !delta) return;
      raw += delta;

      for (let i = 0; i < delta.length; i++) {
        if (done) return;
        const ch = delta[i]!;

        if (inString) {
          if (unicodeHex !== null) {
            unicodeHex += ch;
            if (unicodeHex.length === 4) {
              if (!HEX4.test(unicodeHex)) {
                fail(new Error(`Invalid unicode escape \\u${unicodeHex}`));
                return;
              }
              acceptChar(String.fromCharCode(parseInt(unicodeHex, 16)));
              unicodeHex = null;
            }
            continue;
          }
          if (escaped) {
            escaped = false;
            if (ch === 'u') {
              unicodeHex = '';
              continue;
            }
            const mapped = ESCAPES[ch];
            if (mapped === undefined) {
              fail(new Error(`Invalid escape \\${ch}`));
              return;
            }
            acceptChar(mapped);
            continue;
          }
          if (ch === '\\') {
            escaped = true;
            continue;
          }
          if (ch === '"') {
            closeString();
            continue;
          }
          if (ch.charCodeAt(0) < 0x20) {
            fail(new Error('Unescaped control character in string'));
            return;
          }
          acceptChar(ch);
          continue;
        }

        if (literal) {
          if (/[a-zA-Z0-9.+_-]/.test(ch)) {
            literal += ch;
            continue;
          }
          if (!LITERAL.test(literal)) {
            fail(new Error(`Invalid JSON literal ${literal}`));
            return;
          }
          literal = '';
          finishValue();
          // Re-process delimiter ch after closing the literal
        }

        if (!stepToken(ch)) return;
      }
    },

    end() {
      if (done) return;
      if (literal) {
        if (!LITERAL.test(literal)) {
          fail(new Error(`Invalid JSON literal ${literal}`));
          return;
        }
        literal = '';
        finishValue();
      }
      if (!rootClosed || inString || stack.length > 0) {
        fail(new Error('Truncated JSON'));
        return;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch (err) {
        fail(err);
        return;
      }
      const res = schema.safeParse(parsed);
      if (!res.success) {
        fail(res.error);
        return;
      }
      done = true;
      h.onDone(res.data);
    },
  };
}
