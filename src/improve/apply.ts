import { validateSpec } from '../agents/validate.ts';
import { AgentSpec } from '../contracts/agent-spec.ts';
import { ProposalPatch } from '../contracts/improve.ts';
import { AppError } from '../lib/errors.ts';

const clamp = (n: number, lo: number, hi: number): number => Math.max(lo, Math.min(hi, n));

/**
 * Purely applies one ProposalPatch to an AgentSpec (05 §7.4, 06 §1.6), ensuring
 * immutable sections stay untouched and the resulting spec passes validateSpec.
 */
export function applyPatch(
  spec: AgentSpec,
  patch: ProposalPatch,
): { spec: AgentSpec } | { needs: 'fact' } | { chunk: { id: string; add_variants: string[] } } {
  const p = ProposalPatch.parse(patch);

  if (p.kind === 'ask_admin_fact') {
    return { needs: 'fact' };
  }
  if (p.kind === 'faq_variant') {
    return { chunk: { id: p.chunk_id, add_variants: [...p.add_variants] } };
  }

  const next = AgentSpec.parse(structuredClone(spec));

  switch (p.kind) {
    case 'line_edit': {
      const existing = next.lines[p.line];
      next.lines[p.line] = {
        who: existing?.who ?? 'model',
        text: { ...(existing?.text ?? {}), ...p.text },
      };
      break;
    }

    case 'objection_playbook': {
      const idx = next.objections.findIndex((o) => o.id === p.id);
      if (idx >= 0) {
        const cur = next.objections[idx]!;
        next.objections[idx] = {
          ...cur,
          triggers: [...new Set([...cur.triggers, ...p.triggers])].slice(0, 40),
          guidance: p.guidance,
        };
      } else {
        if (next.objections.length >= 30) {
          throw new AppError('validation_failed', 'Maximum 30 objections allowed');
        }
        next.objections.push({
          id: p.id,
          triggers: [...new Set(p.triggers)].slice(0, 40),
          guidance: p.guidance,
        });
      }
      break;
    }

    case 'prompt_patch': {
      let found = false;
      for (const mission of next.missions) {
        const node = mission.flow.find((n) => n.id === p.node_id);
        if (node) {
          node.goal = p.goal;
          if (p.when !== undefined) {
            node.when = structuredClone(p.when);
          }
          found = true;
          break;
        }
      }
      if (!found) {
        throw new AppError('validation_failed', `Node "${p.node_id}" does not exist`);
      }
      break;
    }

    case 'stt_keyterm': {
      const seen = new Set(next.keyterms);
      const merged = [...next.keyterms];
      for (const raw of p.add) {
        const term = raw.trim();
        if (!term || seen.has(term) || merged.length >= 50) continue;
        seen.add(term);
        merged.push(term);
      }
      next.keyterms = merged;
      break;
    }

    case 'pronunciation': {
      next.pronunciations[p.word] = {
        ...(next.pronunciations[p.word] ?? {}),
        ...p.spoken,
      };
      break;
    }

    case 'endpointing_param': {
      const tt = next.turn_taking;
      const cur = tt[p.param];
      if (p.param === 'bargein_min_words') {
        const step = Math.max(1, Math.round(cur * 0.2));
        tt.bargein_min_words = clamp(p.value, Math.max(1, cur - step), Math.min(4, cur + step));
      } else {
        const loStep = Math.round(cur * 0.8);
        const hiStep = Math.round(cur * 1.2);
        const bounds =
          p.param === 'min_silence_ms'
            ? { lo: 150, hi: Math.min(600, tt.base_silence_ms) }
            : p.param === 'base_silence_ms'
              ? { lo: Math.max(200, tt.min_silence_ms), hi: Math.min(1200, tt.max_silence_ms) }
              : { lo: Math.max(600, tt.base_silence_ms), hi: 2500 };
        tt[p.param] = clamp(p.value, Math.max(bounds.lo, loStep), Math.min(bounds.hi, hiStep));
      }
      break;
    }
  }

  const parsed = AgentSpec.parse(next);
  const problems = validateSpec(parsed, {
    languages: parsed.languages,
    max_call_seconds: parsed.policies.max_call_sec,
  });
  if (problems.length > 0) {
    throw new AppError('validation_failed', problems[0]!.message, { problems });
  }
  return { spec: parsed };
}
