// Fake Exotel: runs a full call against the server's /media websocket with a scripted "parent" voice.
// Uses real Deepgram + Claude, so it tests the whole pipeline without a phone. IRA's audio is saved to a WAV.
//   node scripts/simulate.js [scenario] [ws-url]     scenarios: visit | callback | fees | dnc | silent
import WebSocket from 'ws';
import { writeFileSync } from 'node:fs';
import { synth } from '../src/tts.js';

const SCENARIOS = {
  visit: ['Yes, tell me.', 'We stay in MVP Colony.', 'My son is seven years old.', 'Dance.', 'Around 5 PM would be good.', 'Yes, I can come today.', 'Around 6 in the evening.'],
  callback: ['Yes.', 'Seethammadhara.', "Actually I'm busy right now, I need to discuss with my wife.", 'Call me tomorrow at 7 PM.'],
  fees: ['Yes, okay.', 'Gajuwaka. What are the fees?', 'Okay. My daughter is nine.', 'Gymnastics.', 'Do you give any discount?', "Not today, maybe Saturday at 11 AM. I'm busy now, bye."],
  dnc: ['Please do not call me again.'],
  silent: [],
};
const name = process.argv[2] || 'visit';
const lines = SCENARIOS[name];
if (!lines) { console.error(`unknown scenario. pick: ${Object.keys(SCENARIOS).join(', ')}`); process.exit(1); }
const url = process.argv[3] || `ws://localhost:${process.env.PORT || 3000}/media?token=${encodeURIComponent(process.env.STREAM_TOKEN || '')}`;

const SILENCE = Buffer.alloc(320); // 20 ms
const iraAudio = [];
let queue = []; // parent audio frames waiting to be "spoken"
let turn = 0;
const t0 = Date.now();
const ts = () => ((Date.now() - t0) / 1000).toFixed(1).padStart(5) + 's';

const parentAudio = await Promise.all(lines.map((l) => synth(l)));
const ws = new WebSocket(url);

ws.on('open', () => {
  ws.send(JSON.stringify({ event: 'connected' }));
  ws.send(JSON.stringify({ event: 'start', sequence_number: 1, stream_sid: 'SIM-STREAM', start: { stream_sid: 'SIM-STREAM', call_sid: `SIM-${Date.now()}`, from: '09999999999', to: 'sim', custom_parameters: { token: process.env.STREAM_TOKEN }, media_format: { encoding: 'raw', sample_rate: '8000' } } }));
  // Stream 20 ms frames in real time like a phone line: parent audio when speaking, silence otherwise.
  let seq = 2;
  setInterval(() => {
    const frame = queue.length ? queue.shift() : SILENCE;
    ws.send(JSON.stringify({ event: 'media', sequence_number: seq++, stream_sid: 'SIM-STREAM', media: { payload: frame.toString('base64') } }));
  }, 20);
});

let pendingBytes = 0;
ws.on('message', (raw) => {
  const m = JSON.parse(raw);
  if (m.event === 'media') { const b = Buffer.from(m.media.payload, 'base64'); iraAudio.push(b); pendingBytes += b.length; }
  if (m.event === 'clear') { console.log(ts(), '  [IRA cleared / barge-in]'); pendingBytes = 0; }
  if (m.event === 'mark') {
    const playMs = pendingBytes / 16; pendingBytes = 0;
    setTimeout(() => {
      ws.readyState === 1 && ws.send(JSON.stringify({ event: 'mark', stream_sid: 'SIM-STREAM', mark: { name: m.mark.name } }));
      if (turn < lines.length) {
        console.log(ts(), 'PARENT:', lines[turn]);
        const a = parentAudio[turn++];
        setTimeout(() => { for (let i = 0; i < a.length; i += 320) queue.push(a.subarray(i, i + 320)); }, 400); // human reaction time
      }
    }, playMs);
  }
});

ws.on('close', () => {
  const pcm = Buffer.concat(iraAudio);
  const h = Buffer.alloc(44);
  h.write('RIFF', 0); h.writeUInt32LE(36 + pcm.length, 4); h.write('WAVEfmt ', 8); h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22);
  h.writeUInt32LE(8000, 24); h.writeUInt32LE(16000, 28); h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34); h.write('data', 36); h.writeUInt32LE(pcm.length, 40);
  const out = `sim-${name}.wav`;
  writeFileSync(out, Buffer.concat([h, pcm]));
  console.log(ts(), `call ended by IRA. IRA audio saved to ${out}. See the transcript on the dashboard.`);
  process.exit(0);
});
ws.on('error', (e) => { console.error('ws error:', e.message); process.exit(1); });
