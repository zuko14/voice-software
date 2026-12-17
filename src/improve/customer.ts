import { z } from 'zod';
import type { Lang } from '../contracts/common.ts';
import type { Llm } from '../lib/deps.ts';

export type CustomerTurnInput = {
  agentSaid: string;
  turnIndex: number;
  language: Lang;
  history: Array<{ role: 'agent' | 'customer'; text: string }>;
};

export type CustomerAction = {
  text: string;
  dtmf?: string;
  interruptAfterMs?: number;
  gapAfterMs?: number;
  hangup?: boolean;
};

export type CustomerLine = string | CustomerAction;

export interface CustomerDriver {
  kind: 'scripted' | 'persona';
  next(input: CustomerTurnInput): Promise<CustomerAction | null>;
}

const PersonaReply = z.object({
  say: z.string().max(400),
  dtmf: z.string().max(20).nullable().default(null),
  hangup: z.boolean().default(false),
});

export type CustomerPersona = {
  name: string;
  goal: string;
  language: Lang;
  style?: string;
  maxTurns?: number;
  models?: string[];
};

/** Replays a fixed list of customer utterances (and optional DTMF / timing cues) in order. */
export function scriptedCustomer(lines: CustomerLine[]): CustomerDriver {
  let idx = 0;
  return {
    kind: 'scripted',
    async next() {
      if (idx >= lines.length) return null;
      const item = lines[idx++]!;
      return typeof item === 'string' ? { text: item } : item;
    },
  };
}

/** Uses the LLM to role-play a customer persona across turns until hangup or maxTurns. */
export function personaCustomer(llm: Llm, persona: CustomerPersona): CustomerDriver {
  const maxTurns = persona.maxTurns ?? 10;
  let turns = 0;
  let hungUp = false;

  return {
    kind: 'persona',
    async next(input) {
      if (hungUp || turns >= maxTurns) return null;
      turns++;
      const models = persona.models ?? ['anthropic/claude-haiku-5.5'];
      const hist = input.history
        .map((h) => `${h.role === 'agent' ? 'Agent' : 'Customer'}: ${h.text}`)
        .join('\n');
      const system = [
        `You are role-playing a phone customer named ${persona.name}.`,
        `Language: ${persona.language}. Goal: ${persona.goal}.`,
        persona.style ? `Style: ${persona.style}.` : '',
        'Reply naturally as the customer on a live phone call in 1-2 short sentences. Set hangup=true when you want to end the call.',
      ]
        .filter(Boolean)
        .join('\n');
      const user = hist
        ? `Conversation so far:\n${hist}\n\nAgent just said: "${input.agentSaid}"\nYour reply:`
        : `Agent just said: "${input.agentSaid}"\nYour reply:`;

      const { value } = await llm.json({
        models,
        messages: [
          { role: 'system', content: system },
          { role: 'user', content: user },
        ],
        schema: PersonaReply,
        maxTokens: 160,
        cost: { purpose: 'replay', tenantId: null },
      });

      if (value.hangup) hungUp = true;
      return {
        text: value.say,
        ...(value.dtmf ? { dtmf: value.dtmf } : {}),
        hangup: value.hangup,
      };
    },
  };
}
