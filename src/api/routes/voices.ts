import type { FastifyInstance } from 'fastify';
import type { RateCard } from '../../billing/cost.ts';
import { VoicePreview } from '../../contracts/api.ts';
import type { Db } from '../../db/client.ts';
import { AppError } from '../../lib/errors.ts';
import { wavHeader } from '../../voice/audio.ts';
import { createDeepgramTts } from '../../voice/tts/deepgram.ts';
import { createSarvamTts } from '../../voice/tts/sarvam.ts';
import { buildTtsCostEvent } from '../../voice/tts/types.ts';
import { route } from '../route.ts';

const PER_HOUR = 60;

async function assertRoom(db: Db, tenantId: string): Promise<void> {
  const [row] = await db.query<{ n: number }>(
    `select count(*)::int as n from audit_log where tenant_id = $1 and action = 'voice.preview' and created_at > now() - interval '1 hour'`,
    [tenantId],
  );
  if (row!.n >= PER_HOUR) {
    throw new AppError('rate_limited', `You have used the ${PER_HOUR} voice previews an hour your account allows. Try again in a while`);
  }
}

export function voiceRoutes(app: FastifyInstance, o: { fetchFn?: typeof fetch; card?: RateCard } = {}): void {
  route(app, {
    method: 'POST',
    url: '/api/v1/voices/preview',
    auth: 'admin',
    body: VoicePreview,
    slow: true,
    mime: 'audio/wav',
    handler: async (c) => {
      const text = c.body.text.trim();
      if (!text) throw new AppError('validation_failed', 'Enter some text to preview');
      if (c.body.pace < 0.5 || c.body.pace > 2) throw new AppError('validation_failed', 'Pace must be between 0.5 and 2');
      await assertRoom(c.db, c.tenantId);

      const ac = new AbortController();
      let accepted = false;
      const tts = c.body.provider === 'deepgram'
        ? createDeepgramTts(c.deps.env.DEEPGRAM_API_KEY, { fetchFn: o.fetchFn, onAccepted: () => { accepted = true; } })
        : createSarvamTts(c.deps.env.SARVAM_API_KEY, { fetchFn: o.fetchFn, onAccepted: () => { accepted = true; } });

      try {
        const chunks: Buffer[] = [];
        for await (const buf of tts({
          text,
          lang: c.body.language,
          model: c.body.model,
          voice: c.body.voice,
          pace: c.body.pace,
          signal: ac.signal,
        })) {
          chunks.push(buf);
        }
        const pcm = Buffer.concat(chunks);
        if (accepted) {
          c.deps.costs.add(buildTtsCostEvent(
            { purpose: 'voice_preview', tenantId: c.tenantId },
            {
              key: `tts:preview:${c.reqId}`,
              provider: c.body.provider,
              model: c.body.model,
              chars: text.length,
              at: c.deps.now(),
              card: o.card,
            },
          ));
        }
        return Buffer.concat([wavHeader({ bytes: pcm.length, format: 'pcm16', channels: 1 }), pcm]);
      } finally {
        await c.audit('voice.preview', `${c.body.provider}:${c.body.voice}`);
      }
    },
  });
}
