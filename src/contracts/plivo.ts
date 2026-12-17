// generated from docs/06-API-AND-EVENT-CONTRACTS.md: src/contracts/plivo.ts
import { z } from 'zod';

const num = z.union([z.string(), z.number()]).transform(Number); // Plivo documents several numbers as strings
const str = z.union([z.string(), z.number()]).transform(String);

// ---------- audio stream (WebSocket), JSON text frames ----------
// Plivo -> us. An event that is not in this list is counted and ignored, never an error.
export const PlivoIn = z.discriminatedUnion('event', [
  z.object({ event: z.literal('start'), sequenceNumber: num.optional(), extra_headers: z.unknown().optional(),
    start: z.object({ callId: z.string(), streamId: z.string(), accountId: str.optional(), tracks: z.array(z.string()).optional(),
      mediaFormat: z.object({ encoding: z.string(), sampleRate: num }).partial().optional() }) }),
  z.object({ event: z.literal('media'), sequenceNumber: num.optional(), streamId: z.string().optional(),
    media: z.object({ payload: z.string(), track: z.string().optional(), chunk: num.optional(), timestamp: num.optional() }) }),
  z.object({ event: z.literal('dtmf'), streamId: z.string().optional(), dtmf: z.object({ digit: str }) }),
  z.object({ event: z.literal('playedStream'), streamId: z.string().optional(), name: z.string() }),   // the audio before this checkpoint has been heard
  z.object({ event: z.literal('clearedAudio'), streamId: z.string().optional() }),
  z.object({ event: z.literal('stop'), streamId: z.string().optional() }),                              // shape not documented (V-23); the socket close counts too
]);
export type PlivoIn = z.infer<typeof PlivoIn>;

// us -> Plivo. Audio: s16le, mono, 8000 Hz, base64.
export type PlivoOut =
  | { event: 'playAudio'; media: { contentType: 'audio/x-l16'; sampleRate: 8000; payload: string } }
  | { event: 'checkpoint'; streamId: string; name: string }
  | { event: 'clearAudio'; streamId: string };

// ---------- HTTP callbacks (form POST, signed) ----------
export const PlivoCallback = z.object({
  CallUUID: z.string(), RequestUUID: z.string().optional(), From: str.default(''), To: str.default(''),
  Direction: z.string().optional(), CallStatus: z.string().optional(), Event: z.string().optional(), // Direction: "inbound" | "outbound"
}).loose();
export type PlivoCallback = z.infer<typeof PlivoCallback>;
// Plivo's pages name these fields differently, so all are optional. The call record below is the truth for length and price.
export const PlivoHangup = PlivoCallback.extend({
  HangupCause: z.string().optional(), HangupCauseName: z.string().optional(), HangupCauseCode: num.optional(), HangupSource: z.string().optional(),
  StartTime: z.string().optional(), AnswerTime: z.string().optional(), EndTime: z.string().optional(),
  Duration: num.optional(), BillDuration: num.optional(), TotalCost: str.optional(), BillRate: str.optional(),
});
export const PlivoAmd = PlivoCallback.extend({ Machine: z.string().transform((s) => s.toLowerCase() === 'true') });
export const PlivoDialDone = PlivoCallback.extend({ // after <Dial>: the transfer ended
  DialStatus: z.enum(['completed', 'busy', 'failed', 'cancel', 'timeout', 'no-answer']).or(z.string()), DialBLegUUID: z.string().optional(), DialHangupCause: z.string().optional(),
});

// ---------- REST ----------
export const PlivoCallCreated = z.object({ request_uuid: z.union([z.string(), z.array(z.string())]).transform((v) => [v].flat()[0] ?? ''), message: z.string().optional() }).loose();
export const PlivoCallRecord = z.object({ // GET /Call/{uuid}/ after the call has ended
  call_uuid: z.string(), call_direction: z.string().optional(), from_number: str.optional(), to_number: str.optional(),
  initiation_time: z.string().nullish(), answer_time: z.string().nullish(), end_time: z.string().nullish(),
  call_duration: num.optional(), bill_duration: num, billed_duration: num.optional(),
  hangup_cause_code: num.nullish(), hangup_cause_name: z.string().nullish(), hangup_source: z.string().nullish(),
  total_amount: str, total_rate: str.optional(), // the currency is not documented (V-25)
}).loose();
export type PlivoCallRecord = z.infer<typeof PlivoCallRecord>;

// What each hang-up code means for us. `then`: what the dialer does besides the normal retry plan (docs/05 §6.3).
export const PLIVO_HANGUP: Record<number, { status: 'completed' | 'no_answer' | 'busy' | 'failed' | 'canceled'; then?: 'invalid_number' | 'pause_account' | 'pause_number' }> = {
  1000: { status: 'canceled' }, 4000: { status: 'completed' }, 4010: { status: 'completed' }, 6000: { status: 'completed' }, 9100: { status: 'completed' },
  3000: { status: 'no_answer' }, 6010: { status: 'no_answer' }, 3010: { status: 'busy' }, 3020: { status: 'busy' }, 3110: { status: 'busy' },
  2000: { status: 'failed', then: 'invalid_number' }, 3050: { status: 'failed', then: 'invalid_number' }, 3120: { status: 'failed', then: 'invalid_number' },
  1010: { status: 'failed', then: 'pause_account' },                                                    // our Plivo account has no money
  2070: { status: 'failed', then: 'pause_account' }, 4590: { status: 'failed', then: 'pause_account' }, // audio left India: see V-21
  5030: { status: 'failed', then: 'pause_account' },                                                    // more lines than Plivo allows
  3030: { status: 'failed', then: 'pause_number' }, 3040: { status: 'failed', then: 'pause_number' }, 3130: { status: 'failed', then: 'pause_number' }, // caller ID refused or marked as spam
}; // every other code: 'failed', or 'completed' when the call was answered
