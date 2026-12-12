import { chunkPcm, pcmMs } from './audio.js';
import { LINES, greetingKey, istParts } from './script.js';
import { FIELD_KEYS, partsToText } from './brain.js';

const words = (s) => s.split(/\s+/).filter(Boolean).length;

// One live phone call: Exotel socket <-> Deepgram STT <-> Claude <-> Deepgram TTS, plus persistence.
export class CallSession {
  constructor(ws, deps, opts = {}) {
    this.ws = ws;
    this.d = deps; // { brain, lineAudio, textAudio, openStt, db, log }
    this.o = { silenceMs: 8000, maxCallMs: 5 * 60_000, openingDelayMs: 400, markGraceMs: 1500, fillerMs: 700, token: null, urlToken: null, ...opts };
    this.history = [];
    this.fields = Object.fromEntries(FIELD_KEYS.map((k) => [k, null]));
    this.transcript = [];
    this.finals = [];
    this.speaking = false;
    this.ending = false;
    this.finished = false;
    this.turnSeq = 0;
    this.playSeq = 0;
    this.silenceStrikes = 0;
    this.parentSpoke = false;
    this.tokens = { in: 0, out: 0 };
    this.timers = {};
    this.sttRestarts = 0;
    ws.on('message', (raw) => this.onExotel(raw).catch((e) => this.fail(e)));
    ws.on('close', () => this.finish('socket closed'));
    ws.on('error', (e) => this.log('exotel ws error', e.message));
  }

  log(...a) { (this.d.log ?? console.log)(`[call ${this.callSid ?? '?'}]`, ...a); }

  send(obj) { if (this.ws.readyState === 1) this.ws.send(JSON.stringify(obj)); }

  async onExotel(raw) {
    let m; try { m = JSON.parse(raw); } catch { return; }
    switch (m.event) {
      case 'start': return this.onStart(m);
      case 'media': if (m.media?.payload && this.stt) this.stt.send(Buffer.from(m.media.payload, 'base64')); return;
      case 'mark': return this.onMark(m.mark?.name);
      case 'stop': return this.hangup();
    }
  }

  async onStart(m) {
    const s = m.start ?? {};
    this.streamSid = m.stream_sid ?? s.stream_sid;
    this.callSid = s.call_sid;
    const given = this.o.urlToken ?? s.custom_parameters?.token ?? s.custom_parameters?.Token;
    if (this.o.token && given !== this.o.token) { this.log('bad stream token, closing'); this.finished = true; return this.ws.close(); }

    const { db } = this.d;
    this.call = (this.callSid && (await db.findCallBySid(this.callSid))) ?? (await db.createCall({ phone: s.from ?? 'unknown', call_sid: this.callSid ?? null }));
    this.startedAt = Date.now();
    db.updateCall(this.call.id, { status: 'in_progress', started_at: new Date().toISOString() }).catch((e) => this.log('db', e.message));

    this.openStt();
    this.timers.max = setTimeout(() => this.endWith(['closing'], this.outcome ?? 'callback'), this.o.maxCallMs);

    const opening = greetingKey();
    this.history.push(
      { role: 'user', content: `[Call connected. Now: ${istParts().text} IST. IRA has just spoken the opening greeting.]` },
      { role: 'assistant', content: JSON.stringify({ parts: [{ line: opening }], fields: this.fields, outcome: null, end_call: false }) },
    );
    await new Promise((r) => setTimeout(r, this.o.openingDelayMs));
    await this.play([await this.d.lineAudio(opening)], LINES[opening]);
  }

  openStt() {
    this.stt = this.d.openStt({
      onResult: (r) => this.onStt(r),
      onUtteranceEnd: () => this.commit(),
      onError: (e) => this.log('stt error', e.message),
      onClose: (expected) => {
        if (expected || this.finished) return;
        if (++this.sttRestarts > 3) return this.fail(new Error('stt closed repeatedly'));
        this.log('stt dropped, reconnecting');
        this.openStt();
      },
    });
  }

  onStt({ text, isFinal, speechFinal }) {
    if (this.finished || !text) { if (speechFinal) this.commit(); return; }
    this.parentSpoke = true;
    this.silenceStrikes = 0;
    clearTimeout(this.timers.silence);
    // Barge-in: real words (not "hmm"/"okay") while IRA talks -> stop talking and listen.
    if (this.speaking && !this.ending && words(text) >= 2) this.interrupt();
    if (isFinal) this.finals.push(text);
    if (speechFinal) this.commit();
  }

  interrupt() {
    this.log('barge-in');
    this.send({ event: 'clear', stream_sid: this.streamSid });
    this.speaking = false;
    clearTimeout(this.timers.markGrace);
    if (this.held) { this.finals.unshift(this.held); this.held = null; }
    const last = this.transcript.at(-1);
    if (this.logged && last?.role === 'ira') last.interrupted = true;
  }

  commit() {
    if (!this.finals.length || this.ending || this.finished) return;
    const text = this.finals.join(' ');
    this.finals = [];
    if (this.speaking) {
      // "okay"/"hmm" mid-sentence is a backchannel, not a turn. But a quick "yes" as the question ends must not be lost.
      if (this.playEndsAt - Date.now() < 1500) this.held = this.held ? `${this.held} ${text}` : text;
      return;
    }
    this.transcript.push({ role: 'parent', text, at: new Date().toISOString() });
    if (this.inflight) { // parent kept talking while we were thinking: answer everything together
      this.inflight.abort();
      this.respond(`${this.inflightText} ${text}`);
    } else this.respond(text);
  }

  async respond(userText) {
    const seq = ++this.turnSeq;
    const ac = new AbortController();
    this.inflight = ac;
    this.inflightText = userText;
    // Thinking takes long: a quick "Okay." so the parent knows someone is on the line.
    const filler = setTimeout(() => this.playFiller(seq), this.o.fillerMs);
    try {
      const t0 = Date.now();
      const { turn, usage, userMessage } = await this.d.brain({ history: this.history, userText, fields: this.fields, signal: ac.signal }).finally(() => clearTimeout(filler));
      if (seq !== this.turnSeq || this.finished) return;
      this.tokens.in += usage?.input_tokens ?? 0; // OpenRouter prompt_tokens already include cached tokens
      this.tokens.out += usage?.output_tokens ?? 0;
      this.history.push(userMessage, { role: 'assistant', content: JSON.stringify(turn) });
      for (const k of FIELD_KEYS) if (turn.fields?.[k]) this.fields[k] = turn.fields[k];
      if (turn.outcome) this.outcome = turn.outcome;

      const audio = await Promise.all(turn.parts.map((p) => (p.line ? this.d.lineAudio(p.line) : this.d.textAudio(p.text, { signal: ac.signal }))));
      if (seq !== this.turnSeq || this.finished) return;
      this.inflight = null;
      this.log(`turn ${Date.now() - t0}ms via ${usage?.model ?? '?'}`, JSON.stringify(turn.parts));
      if (turn.end_call) this.ending = true;
      await this.play(audio, partsToText(turn.parts, LINES));
      this.persist();
    } catch (e) {
      if (ac.signal.aborted || seq !== this.turnSeq) return;
      this.inflight = null;
      this.fail(e);
    }
  }

  async playFiller(seq) {
    if (seq !== this.turnSeq || this.speaking || this.ending || this.finished || Date.now() - (this.fillerAt ?? 0) < 4000) return;
    this.fillerAt = Date.now();
    const key = (this.fillerN = (this.fillerN ?? 0) + 1) % 2 ? 'ack' : 'ack_2';
    const audio = await this.d.lineAudio(key).catch(() => null);
    if (audio && seq === this.turnSeq && !this.speaking) this.play([audio], null); // not logged in the transcript
  }

  // text=null: filler, not saved to the transcript. Audio sent while still speaking queues behind it on Exotel.
  async play(buffers, text) {
    if (this.finished) return;
    const id = `p${++this.playSeq}`;
    let bytes = 0;
    for (const buf of buffers) for (const c of chunkPcm(buf)) {
      bytes += c.length;
      this.send({ event: 'media', stream_sid: this.streamSid, media: { payload: c.toString('base64') } });
    }
    this.send({ event: 'mark', stream_sid: this.streamSid, mark: { name: id } });
    const now = Date.now();
    this.playEndsAt = Math.max(now, this.speaking ? this.playEndsAt : 0) + pcmMs(bytes);
    this.speaking = true;
    this.currentMark = id;
    this.logged = text != null;
    if (this.logged) this.transcript.push({ role: 'ira', text, at: new Date().toISOString() });
    // If Exotel never echoes the mark, don't leave the call stuck.
    clearTimeout(this.timers.markGrace);
    this.timers.markGrace = setTimeout(() => this.onMark(id), this.playEndsAt - now + this.o.markGraceMs);
  }

  onMark(name) {
    if (name !== this.currentMark || this.finished) return;
    this.currentMark = null;
    this.speaking = false;
    clearTimeout(this.timers.markGrace);
    if (this.ending) return this.hangup();
    if (this.held) { this.finals.push(this.held); this.held = null; return this.commit(); }
    clearTimeout(this.timers.silence);
    this.timers.silence = setTimeout(() => this.onSilence(), this.o.silenceMs);
  }

  async onSilence() {
    if (this.speaking || this.inflight || this.ending || this.finished) return;
    if (this.silenceStrikes++ === 0) return this.play([await this.d.lineAudio('still_there')], LINES.still_there);
    return this.endWith(['silence_end'], this.outcome ?? 'no_response');
  }

  async endWith(lineKeys, outcome) {
    if (this.ending || this.finished) return;
    this.ending = true;
    this.outcome = outcome;
    this.inflight?.abort();
    this.turnSeq++;
    if (this.speaking) this.interrupt();
    try {
      await this.play(await Promise.all(lineKeys.map((k) => this.d.lineAudio(k))), lineKeys.map((k) => LINES[k]).join(' '));
    } catch (e) { this.log('could not play end line', e.message); this.hangup(); }
  }

  fail(err) {
    this.log('FAILSAFE', err?.stack ?? err);
    this.error = String(err?.message ?? err).slice(0, 500);
    if (!this.ending && !this.finished) return this.endWith(['error'], this.outcome ?? 'error_callback');
    if (!this.finished) this.hangup();
  }

  // Closing the stream lets the Exotel flow move on to its Hangup applet.
  hangup() {
    if (this.ws.readyState <= 1) this.ws.close();
    return this.finish('hangup');
  }

  persist(final = {}) {
    if (!this.call) return Promise.resolve();
    return this.d.db.updateCall(this.call.id, {
      ...this.fields, outcome: this.outcome ?? null, transcript: this.transcript,
      llm_input_tokens: this.tokens.in, llm_output_tokens: this.tokens.out, error: this.error ?? null, ...final,
    }).catch((e) => this.log('db persist failed', e.message));
  }

  async finish(reason) {
    if (this.finished) return;
    this.finished = true;
    this.inflight?.abort();
    for (const t of Object.values(this.timers)) clearTimeout(t);
    this.stt?.close();
    if (!this.call) return;
    if (!this.outcome) this.outcome = this.parentSpoke ? 'incomplete' : 'no_response';
    this.log('finished:', reason, this.outcome);
    await this.persist({
      status: 'completed', ended_at: new Date().toISOString(),
      duration_sec: this.startedAt ? Math.round((Date.now() - this.startedAt) / 1000) : null,
    });
    if (this.outcome === 'dnc') await this.d.db.addDnc(this.call.phone, this.call.id).catch((e) => this.log('dnc save failed', e.message));
  }
}
