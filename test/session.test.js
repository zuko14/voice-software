import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { CallSession } from '../src/session.js';
import * as db from '../src/db.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function harness({ brain, opts = {} } = {}) {
  const ws = new EventEmitter();
  ws.readyState = 1;
  ws.sent = [];
  ws.send = (s) => ws.sent.push(JSON.parse(s));
  ws.close = () => { ws.readyState = 3; ws.emit('close'); };
  let stt;
  const calls = [];
  const deps = {
    db, log: () => {},
    openStt: (h) => { stt = h; return { send() {}, close() {} }; },
    lineAudio: async (k) => Buffer.alloc(k === 'intro' ? 9600 : 3200),
    textAudio: async () => Buffer.alloc(3200),
    brain: async (a) => { calls.push(a.userText); return brain(a); },
  };
  const s = new CallSession(ws, deps, { openingDelayMs: 0, silenceMs: 10_000, markGraceMs: 10_000, token: 'tok', ...opts });
  const exo = (m) => ws.emit('message', JSON.stringify(m));
  const start = async (token = 'tok') => {
    const row = await db.createCall({ phone: '09876543210', call_sid: `CA${Math.random()}` });
    exo({ event: 'start', stream_sid: 'SS1', start: { call_sid: row.call_sid, custom_parameters: { token } } });
    await sleep(10);
    return row;
  };
  const marks = () => ws.sent.filter((m) => m.event === 'mark').map((m) => m.mark.name);
  const ackLastMark = async () => { exo({ event: 'mark', mark: { name: marks().at(-1) } }); await sleep(5); };
  const say = async (text) => { stt.onResult({ text, isFinal: true, speechFinal: true }); await sleep(10); };
  return { ws, s, exo, start, marks, ackLastMark, say, calls, interim: (text) => stt.onResult({ text, isFinal: false, speechFinal: false }) };
}

const reply = (parts, extra = {}) => ({
  turn: { parts, fields: { location: null }, outcome: null, end_call: false, ...extra },
  usage: { input_tokens: 10, output_tokens: 5 },
  userMessage: { role: 'user', content: 'x' },
});

test('opening plays on start; parent reply drives a Claude turn', async () => {
  const h = harness({ brain: async () => reply([{ line: 'ask_location' }]) });
  await h.start();
  assert.equal(h.ws.sent[0].event, 'media');
  assert.equal(h.ws.sent[0].stream_sid, 'SS1');
  assert.deepEqual(h.marks(), ['p1']);
  await h.ackLastMark();
  await h.say('yes sure go ahead');
  assert.deepEqual(h.calls, ['yes sure go ahead']);
  assert.deepEqual(h.marks(), ['p1', 'p2']);
  assert.match(h.s.transcript.at(-1).text, /which area of Visakhapatnam/);
  h.ws.close();
});

test('bad stream token closes the socket without playing anything', async () => {
  const h = harness({ brain: async () => reply([]) });
  await h.start('wrong');
  assert.equal(h.ws.readyState, 3);
  assert.equal(h.ws.sent.length, 0);
});

test('barge-in: parent talking over IRA sends clear; one-word backchannel does not', async () => {
  const h = harness({ brain: async () => reply([{ line: 'intro' }]) });
  await h.start();
  h.interim('okay');
  assert.ok(!h.ws.sent.some((m) => m.event === 'clear'));
  h.interim('sorry wait a second');
  assert.deepEqual(h.ws.sent.at(-1), { event: 'clear', stream_sid: 'SS1' });
  assert.equal(h.s.speaking, false);
  h.ws.close();
});

test('parent speaks again while Claude is thinking: stale reply dropped, merged text answered once', async () => {
  let n = 0;
  const h = harness({
    brain: async ({ signal }) => {
      if (++n === 1) { await sleep(50); assert.ok(signal.aborted); return reply([{ text: 'STALE' }]); }
      return reply([{ line: 'ask_age' }]);
    },
  });
  await h.start();
  await h.ackLastMark();
  await h.say('I stay in MVP colony');
  await h.say('and my daughter is seven');
  await sleep(80);
  assert.deepEqual(h.calls, ['I stay in MVP colony', 'I stay in MVP colony and my daughter is seven']);
  assert.ok(!h.s.transcript.some((t) => t.text === 'STALE'));
  assert.equal(h.marks().length, 2);
  h.ws.close();
});

test('Claude failure: error line plays, outcome error_callback, call hangs up after it', async () => {
  const h = harness({ brain: async () => { throw new Error('boom'); } });
  const row = await h.start();
  await h.ackLastMark();
  await h.say('hello yes');
  assert.match(h.s.transcript.at(-1).text, /academy team will call you back/);
  await h.ackLastMark();
  assert.equal(h.ws.readyState, 3);
  await sleep(10);
  const saved = await db.getCall(row.id);
  assert.equal(saved.outcome, 'error_callback');
  assert.equal(saved.status, 'completed');
  assert.match(saved.error, /boom/);
});

test('silence: one nudge, then polite end', async () => {
  const h = harness({ brain: async () => reply([]), opts: { silenceMs: 20 } });
  const row = await h.start();
  await h.ackLastMark();
  await sleep(40);
  assert.match(h.s.transcript.at(-1).text, /are you still there/);
  await h.ackLastMark();
  await sleep(40);
  assert.match(h.s.transcript.at(-1).text, /call you back later/);
  await h.ackLastMark();
  assert.equal(h.ws.readyState, 3);
  await sleep(10);
  assert.equal((await db.getCall(row.id)).outcome, 'no_response');
});

test('end_call with dnc saves outcome, fields and adds the number to do-not-call', async () => {
  const h = harness({ brain: async () => reply([{ line: 'dnc' }], { outcome: 'dnc', end_call: true, fields: { location: 'Gajuwaka' } }) });
  const row = await h.start();
  await h.ackLastMark();
  await h.say('please do not call me again');
  await h.ackLastMark();
  await sleep(10);
  const saved = await db.getCall(row.id);
  assert.equal(saved.outcome, 'dnc');
  assert.equal(saved.location, 'Gajuwaka');
  assert.equal(saved.transcript.length, 3);
  assert.equal(await db.isDnc('09876543210'), true);
});

test('missing mark from Exotel does not stall the call', async () => {
  const h = harness({ brain: async () => reply([]), opts: { markGraceMs: 10 } });
  await h.start();
  await sleep(260); // 200 ms of audio + 10 ms grace
  assert.equal(h.s.speaking, false);
  h.ws.close();
});

test('slow reply: a short "Okay." filler plays first, then the reply queues behind it', async () => {
  const h = harness({ brain: async () => { await sleep(80); return reply([{ line: 'ask_age' }]); }, opts: { fillerMs: 30 } });
  await h.start();
  await h.ackLastMark();
  await h.say('MVP Colony');
  await sleep(120);
  assert.deepEqual(h.marks(), ['p1', 'p2', 'p3']); // opening, filler, reply
  assert.ok(!h.s.transcript.some((t) => t.text === 'Okay.' || t.text === 'Alright.'));
  assert.match(h.s.transcript.at(-1).text, /age/i);
  h.ws.close();
});

test('fast reply: no filler', async () => {
  const h = harness({ brain: async () => reply([{ line: 'ask_age' }]), opts: { fillerMs: 30 } });
  await h.start();
  await h.ackLastMark();
  await h.say('MVP Colony');
  await sleep(60);
  assert.deepEqual(h.marks(), ['p1', 'p2']);
  h.ws.close();
});
