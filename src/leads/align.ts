import { nameSimilarity } from './dedupe.ts';
import type { ReadRow } from './ocr.ts';

export type Scored = ReadRow & {
  phone_candidate: string;
  digit_confidence: number[];
  confidence: number;
  status: 'auto_accepted' | 'needs_review' | 'duplicate' | 'invalid';
  duplicate_of: string | null;
};

const CONF_AGREE = 0.99;
const CONF_ONE_UNSURE = 0.60;
const CONF_DIFFER = 0.35;
const MISSING_NAME_PENALTY = 0.98;
const MAX_CENTER_Y_DIFF = 0.02;
const MAX_CENTER_X_DIFF = 0.30;
const MAX_EDIT_DISTANCE = 3;

const PATTERN_PHONES = new Set(['9876543210', '6789012345', '7890123456', '8901234567']);

/** Strips a leading `0`, `91` (only when > 10 chars), or `+91` before the 10-digit Indian mobile check. */
export function stripLeadingPrefix(raw: string): string {
  const s = raw.trim().replace(/[^0-9?+]/g, '');
  if (!s) return '';
  if (s.startsWith('+91')) return s.slice(3);
  if (s.startsWith('+')) return s.slice(1);
  if (s.startsWith('091') && s.length >= 12) return s.slice(3);
  if (s.startsWith('0')) return s.slice(1);
  if (s.startsWith('91') && s.length > 10) return s.slice(2);
  return s;
}

function digitEditDistance(a: string, b: string): number {
  const n = a.length;
  const m = b.length;
  if (n === 0) return m;
  if (m === 0) return n;
  const prev = Array.from({ length: m + 1 }, (_, j) => j);
  const curr = new Array<number>(m + 1);
  for (let i = 0; i < n; i++) {
    curr[0] = i + 1;
    for (let j = 0; j < m; j++) {
      const ca = a[i]!;
      const cb = b[j]!;
      const cost = ca === cb || ca === '?' || cb === '?' ? 0 : 1;
      curr[j + 1] = Math.min(curr[j]! + 1, prev[j + 1]! + 1, prev[j]! + cost);
    }
    for (let j = 0; j <= m; j++) prev[j] = curr[j]!;
  }
  return prev[m]!;
}

function bboxCenterY(r: ReadRow): number {
  return r.bbox.y + r.bbox.h / 2;
}

function bboxCenterX(r: ReadRow): number {
  return r.bbox.x + r.bbox.w / 2;
}

function horizCompatible(a: ReadRow, b: ReadRow): boolean {
  const ax1 = a.bbox.x;
  const ax2 = a.bbox.x + a.bbox.w;
  const bx1 = b.bbox.x;
  const bx2 = b.bbox.x + b.bbox.w;
  const overlap = Math.min(ax2, bx2) - Math.max(ax1, bx1);
  if (overlap > 0) return true;
  return Math.abs(bboxCenterX(a) - bboxCenterX(b)) <= MAX_CENTER_X_DIFF;
}

/** Aligns rows from two readers by bbox centre (<= 2% height apart) and digit edit distance <= 3. */
export function alignRows(a: ReadRow[], b: ReadRow[]): Array<[ReadRow | null, ReadRow | null]> {
  type Candidate = { i: number; j: number; dist: number; dy: number; dx: number };
  const candidates: Candidate[] = [];

  for (let i = 0; i < a.length; i++) {
    const ra = a[i]!;
    const da = stripLeadingPrefix(ra.phone_digits);
    for (let j = 0; j < b.length; j++) {
      const rb = b[j]!;
      const dy = Math.abs(bboxCenterY(ra) - bboxCenterY(rb));
      if (dy > MAX_CENTER_Y_DIFF) continue;
      if (!horizCompatible(ra, rb)) continue;
      const db = stripLeadingPrefix(rb.phone_digits);
      if (!da && !db && nameSimilarity(ra.name, rb.name) < 0.6 && Math.abs(bboxCenterX(ra) - bboxCenterX(rb)) > 0.15) {
        continue;
      }
      const dist = digitEditDistance(da, db);
      if (dist > MAX_EDIT_DISTANCE) continue;
      candidates.push({ i, j, dist, dy, dx: Math.abs(bboxCenterX(ra) - bboxCenterX(rb)) });
    }
  }

  candidates.sort((x, y) => x.dist - y.dist || x.dy - y.dy || x.dx - y.dx);

  const usedA = new Set<number>();
  const usedB = new Set<number>();
  const pairs: Array<{ y: number; x: number; pair: [ReadRow | null, ReadRow | null] }> = [];

  for (const c of candidates) {
    if (usedA.has(c.i) || usedB.has(c.j)) continue;
    usedA.add(c.i);
    usedB.add(c.j);
    const ra = a[c.i]!;
    const rb = b[c.j]!;
    pairs.push({ y: (ra.bbox.y + rb.bbox.y) / 2, x: Math.min(ra.bbox.x, rb.bbox.x), pair: [ra, rb] });
  }

  for (let i = 0; i < a.length; i++) {
    if (!usedA.has(i)) {
      const ra = a[i]!;
      pairs.push({ y: ra.bbox.y, x: ra.bbox.x, pair: [ra, null] });
    }
  }
  for (let j = 0; j < b.length; j++) {
    if (!usedB.has(j)) {
      const rb = b[j]!;
      pairs.push({ y: rb.bbox.y, x: rb.bbox.x, pair: [null, rb] });
    }
  }

  pairs.sort((p, q) => p.y - q.y || p.x - q.x);
  return pairs.map((p) => p.pair);
}

function scoreCharacters(da: string, db: string): { candidate: string; digitConf: number[]; allAgreed: boolean } {
  if (da.length === db.length) {
    let candidate = '';
    const digitConf: number[] = [];
    let allAgreed = true;
    for (let i = 0; i < da.length; i++) {
      const ca = da[i]!;
      const cb = db[i]!;
      if (ca === '?' && cb === '?') {
        candidate += '?';
        digitConf.push(CONF_DIFFER);
        allAgreed = false;
      } else if (ca === cb) {
        candidate += ca;
        digitConf.push(CONF_AGREE);
      } else if (ca === '?') {
        candidate += cb;
        digitConf.push(CONF_ONE_UNSURE);
        allAgreed = false;
      } else if (cb === '?') {
        candidate += ca;
        digitConf.push(CONF_ONE_UNSURE);
        allAgreed = false;
      } else {
        candidate += ca;
        digitConf.push(CONF_DIFFER);
        allAgreed = false;
      }
    }
    return { candidate, digitConf, allAgreed };
  }

  // Align differing lengths with Needleman-Wunsch / Levenshtein backtrace
  const n = da.length;
  const m = db.length;
  const dp: number[][] = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0));
  for (let i = 0; i <= n; i++) dp[i]![0] = i;
  for (let j = 0; j <= m; j++) dp[0]![j] = j;
  for (let i = 1; i <= n; i++) {
    for (let j = 1; j <= m; j++) {
      const ca = da[i - 1]!;
      const cb = db[j - 1]!;
      const sub = ca === cb || ca === '?' || cb === '?' ? 0 : 1;
      dp[i]![j] = Math.min(dp[i - 1]![j]! + 1, dp[i]![j - 1]! + 1, dp[i - 1]![j - 1]! + sub);
    }
  }

  const chars: string[] = [];
  const confs: number[] = [];
  let i = n;
  let j = m;
  while (i > 0 || j > 0) {
    if (i > 0 && j > 0) {
      const ca = da[i - 1]!;
      const cb = db[j - 1]!;
      const sub = ca === cb || ca === '?' || cb === '?' ? 0 : 1;
      if (dp[i]![j] === dp[i - 1]![j - 1]! + sub) {
        if (ca === '?' && cb === '?') {
          chars.push('?');
          confs.push(CONF_DIFFER);
        } else if (ca === cb) {
          chars.push(ca);
          confs.push(CONF_AGREE);
        } else if (ca === '?') {
          chars.push(cb);
          confs.push(CONF_ONE_UNSURE);
        } else if (cb === '?') {
          chars.push(ca);
          confs.push(CONF_ONE_UNSURE);
        } else {
          chars.push(ca);
          confs.push(CONF_DIFFER);
        }
        i--;
        j--;
        continue;
      }
    }
    if (i > 0 && dp[i]![j] === dp[i - 1]![j]! + 1) {
      chars.push(da[i - 1]!);
      confs.push(CONF_DIFFER);
      i--;
    } else {
      chars.push(db[j - 1]!);
      confs.push(CONF_DIFFER);
      j--;
    }
  }

  chars.reverse();
  confs.reverse();
  return { candidate: chars.join(''), digitConf: confs, allAgreed: false };
}

function isDittoText(name: string, rawText: string): boolean {
  const t = name.trim();
  if (/^(?:["″〃]{1,2}|''|,,|-{1,2}\s*do\s*-{0,2}|ditto|(?:the\s+)?same(?:\s+as\s+above)?|as\s+above)$/i.test(t)) {
    return true;
  }
  if (!t && /(?:^|\s)(?:ditto|same\s+as\s+above|as\s+above|["″〃]{1,2})(?:\s|$)/i.test(rawText)) {
    return true;
  }
  return false;
}

function isPatternPhone(p: string): boolean {
  return /^(\d)\1{9}$/.test(p) || PATTERN_PHONES.has(p);
}

function unionBox(a: ReadRow | null, b: ReadRow | null): ReadRow['bbox'] {
  if (!a) return b!.bbox;
  if (!b) return a.bbox;
  const x1 = Math.min(a.bbox.x, b.bbox.x);
  const y1 = Math.min(a.bbox.y, b.bbox.y);
  const x2 = Math.max(a.bbox.x + a.bbox.w, b.bbox.x + b.bbox.w);
  const y2 = Math.max(a.bbox.y + a.bbox.h, b.bbox.y + b.bbox.h);
  return { x: x1, y: y1, w: x2 - x1, h: y2 - y1 };
}

function mergeNotes(a: string, b: string): string {
  const na = a.trim();
  const nb = b.trim();
  if (!na) return nb;
  if (!nb || na === nb) return na;
  return `${na}; ${nb}`;
}

function roundConf(n: number): number {
  return Number(n.toFixed(6));
}

/** Scores aligned reader pairs, applies ditto name propagation, checks known leads and near-duplicate collisions. */
export function decide(pairs: Array<[ReadRow | null, ReadRow | null]>, known: ReadonlyMap<string, string>): Scored[] {
  const scored: Scored[] = [];
  let prevName = '';

  for (const [ra, rb] of pairs) {
    const bothPresent = ra !== null && rb !== null;
    const rawName = (ra?.name.trim() || rb?.name.trim() || '').trim();
    const rawText = (ra?.raw_text || rb?.raw_text || '').trim();

    let name = rawName;
    if (isDittoText(rawName, rawText)) {
      name = prevName;
    } else if (rawName) {
      prevName = rawName;
    }

    const da = ra ? stripLeadingPrefix(ra.phone_digits) : '';
    const db = rb ? stripLeadingPrefix(rb.phone_digits) : '';

    let candidate: string;
    let digitConf: number[];
    let allAgreed: boolean;

    if (bothPresent) {
      const res = scoreCharacters(da, db);
      candidate = res.candidate;
      digitConf = res.digitConf;
      allAgreed = res.allAgreed;
    } else {
      const single = ra ? da : db;
      candidate = single;
      digitConf = [...single].map((ch) => (ch === '?' ? CONF_DIFFER : CONF_ONE_UNSURE));
      allAgreed = false;
    }

    const minDigit = digitConf.length > 0 ? Math.min(...digitConf) : 0;
    const confidence = digitConf.length === 0 ? 0 : roundConf(minDigit * (name ? 1 : MISSING_NAME_PENALTY));

    const validTenDigits = /^[6-9]\d{9}$/.test(candidate);
    const digitsReadCount = candidate.replace(/\?/g, '').length;

    let status: Scored['status'];
    let duplicateOf: string | null = null;

    if (bothPresent && allAgreed && validTenDigits) {
      const e164 = `+91${candidate}`;
      const existingId = known.get(e164) ?? known.get(candidate) ?? null;
      if (existingId) {
        status = 'duplicate';
        duplicateOf = existingId;
      } else if (isPatternPhone(candidate)) {
        status = 'needs_review';
      } else {
        status = 'auto_accepted';
      }
    } else if (validTenDigits || candidate.length >= 8 && digitsReadCount >= 8) {
      status = 'needs_review';
    } else if (/^[6-9?][0-9?]{9}$/.test(candidate) && digitsReadCount >= 5) {
      // Valid 10-character length with a few '?' digits goes to review/arbiter
      status = 'needs_review';
    } else {
      status = 'invalid';
    }

    scored.push({
      raw_text: ra?.raw_text ?? rb!.raw_text,
      phone_digits: ra?.phone_digits ?? rb!.phone_digits,
      name,
      notes: mergeNotes(ra?.notes ?? '', rb?.notes ?? ''),
      bbox: unionBox(ra, rb),
      phone_candidate: candidate,
      digit_confidence: digitConf,
      confidence,
      status,
      duplicate_of: duplicateOf,
    });
  }

  // Flag pairs that are 1 digit apart with similar names (>= 0.6) so a human checks both
  for (let i = 0; i < scored.length; i++) {
    const a = scored[i]!;
    if (a.status === 'invalid' || !/^\d{10}$/.test(a.phone_candidate)) continue;
    for (let j = i + 1; j < scored.length; j++) {
      const b = scored[j]!;
      if (b.status === 'invalid' || !/^\d{10}$/.test(b.phone_candidate)) continue;
      let diff = 0;
      for (let k = 0; k < 10; k++) {
        if (a.phone_candidate[k] !== b.phone_candidate[k]) diff++;
      }
      if (diff === 1 && a.name && b.name && nameSimilarity(a.name, b.name) >= 0.6) {
        if (a.status === 'auto_accepted') a.status = 'needs_review';
        if (b.status === 'auto_accepted') b.status = 'needs_review';
      }
    }
  }

  return scored;
}
