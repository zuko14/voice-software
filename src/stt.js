import WebSocket from 'ws';

// Boosts recognition of words this call will hear (nova-3 keyterm prompting).
const KEYTERMS = ['Pace Creators', 'gymnastics', 'dance', 'Ram Nagar', 'Visakhapatnam', 'Vizag', 'MVP Colony',
  'Seethammadhara', 'Dwaraka Nagar', 'Gajuwaka', 'Madhurawada', 'Maddilapalem', 'Akkayyapalem', 'Siripuram', 'Pendurthi'];

export function sttUrl() {
  const q = new URLSearchParams({
    model: process.env.DEEPGRAM_STT_MODEL || 'nova-3', language: 'en', encoding: 'linear16', sample_rate: '8000',
    channels: '1', interim_results: 'true', endpointing: '300', utterance_end_ms: '1200', vad_events: 'true',
    smart_format: 'true', punctuate: 'true',
  });
  for (const k of KEYTERMS) q.append('keyterm', k);
  return `wss://api.deepgram.com/v1/listen?${q}`;
}

// handlers: onResult({text, isFinal, speechFinal}), onUtteranceEnd(), onSpeechStarted(), onClose(expected), onError(err)
export function openStt(h) {
  const ws = new WebSocket(sttUrl(), { headers: { Authorization: `Token ${process.env.DEEPGRAM_API_KEY}` } });
  const pending = [];
  let closing = false;
  const keepAlive = setInterval(() => ws.readyState === WebSocket.OPEN && ws.send('{"type":"KeepAlive"}'), 4000);

  ws.on('open', () => { for (const b of pending.splice(0)) ws.send(b); });
  ws.on('message', (raw) => {
    let m; try { m = JSON.parse(raw); } catch { return; }
    if (m.type === 'Results') {
      const text = m.channel?.alternatives?.[0]?.transcript?.trim() ?? '';
      h.onResult?.({ text, isFinal: Boolean(m.is_final), speechFinal: Boolean(m.speech_final) });
    } else if (m.type === 'UtteranceEnd') h.onUtteranceEnd?.();
    else if (m.type === 'SpeechStarted') h.onSpeechStarted?.();
  });
  ws.on('error', (e) => h.onError?.(e));
  ws.on('close', () => { clearInterval(keepAlive); h.onClose?.(closing); });

  return {
    send(buf) {
      if (ws.readyState === WebSocket.OPEN) ws.send(buf);
      else if (ws.readyState === WebSocket.CONNECTING && pending.length < 100) pending.push(buf);
    },
    close() {
      closing = true;
      clearInterval(keepAlive);
      if (ws.readyState === WebSocket.OPEN) ws.send('{"type":"CloseStream"}');
      setTimeout(() => ws.terminate(), 1000).unref();
    },
  };
}
