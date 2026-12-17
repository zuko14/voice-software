import { useMutation } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import type { z } from 'zod';
import { PreviewTurnReply, WebCallTicket } from '@contracts/api.ts';
import type { Lang } from '@contracts/common.ts';
import { call, UiError } from '../../api.ts';
import { w } from '../../i18n/studio-en.ts';
import { Button, SelectField } from '../../ui/controls.tsx';
import { LangField, LangText } from '../../ui/LangText.tsx';
import { ErrorLine } from '../owner/common.tsx';
import type { Studio } from './Agent.tsx';
import { langName } from './Lines.tsx';

type Msg = { role: 'agent' | 'customer'; text: string };
type Reply = z.infer<typeof PreviewTurnReply>;

/** The agent's first sentence as a caller would hear it. A {field} that is not known yet is left out. */
const spoken = (text: string, fields: Record<string, string>) => text.replace(/\{([a-z0-9_]+)\}/g, (_, k: string) => fields[k] ?? '').replace(/\s+/g, ' ').trim();

/** Type or talk to the agent as a customer would, as many times as you like. It is a test: no credits, no call. */
export function TestPanel({ s }: { s: Studio }) {
  const { spec } = s;
  const [jobId, setJobId] = useState(spec.missions[0]?.id ?? '');
  const [lang, setLang] = useState<Lang>(spec.languages[0]!);
  const job = spec.missions.find((m) => m.id === jobId) ?? spec.missions[0];
  const language = spec.languages.includes(lang) ? lang : spec.languages[0]!;
  const opening = job ? spec.lines[job.opening]?.text[language] : undefined;
  const fresh = (): Msg[] => (opening ? [{ role: 'agent', text: spoken(opening, {}) }] : []);
  const [history, setHistory] = useState<Msg[]>(fresh);
  const [fields, setFields] = useState<Record<string, string>>({});
  const [last, setLast] = useState<Reply | null>(null);
  const [text, setText] = useState('');
  const [voiceState, setVoiceState] = useState<'idle' | 'connecting' | 'live'>('idle');
  const [voiceError, setVoiceError] = useState<string | null>(null);
  const voiceRef = useRef<{ stop: () => void } | null>(null);

  const stopVoice = () => {
    voiceRef.current?.stop();
    voiceRef.current = null;
    setVoiceState('idle');
  };

  const again = () => {
    stopVoice();
    setVoiceError(null);
    setHistory(fresh());
    setFields({});
    setLast(null);
  };
  useEffect(again, [job?.id, language]); // a new job or language is a new conversation
  useEffect(() => () => { voiceRef.current?.stop(); }, []);

  const send = useMutation({
    mutationFn: async (utterance: string) => {
      await s.flush(); // test what is on the screen, not what was saved a moment ago
      return call('POST', `/api/v1/agents/${s.id}/preview-turn`, PreviewTurnReply, { version_id: s.version(), mission: job!.id, history: history.slice(-60), utterance, language, fields });
    },
    onSuccess: (r, utterance) => { setHistory((h) => [...h, { role: 'customer', text: utterance }, { role: 'agent', text: r.say }]); setFields(r.fields); setLast(r); setText(''); },
  });

  const startVoice = async () => {
    if (!job || voiceState !== 'idle') return;
    setVoiceError(null);
    setVoiceState('connecting');
    try {
      const { requestMic, connectPhoneAudio } = await import('../../lib/phone-audio.ts');
      const stream = await requestMic();
      let ticket: z.infer<typeof WebCallTicket>;
      try {
        await s.flush();
        ticket = await call('POST', `/api/v1/agents/${s.id}/web-call`, WebCallTicket, { version_id: s.version(), mission: job.id, language });
      } catch (err) {
        for (const tr of stream.getTracks()) tr.stop();
        throw err;
      }
      setHistory([]);
      setFields({});
      setLast(null);
      voiceRef.current = await connectPhoneAudio({
        stream,
        ticketUrl: ticket.url,
        onError: (msg) => setVoiceError(msg),
        onEvent: (ev) => {
          if (ev.event === 'open') {
            setVoiceState('live');
          } else if (ev.event === 'turn') {
            setHistory((h) => [...h, { role: ev.role, text: ev.text }]);
            if (ev.role === 'agent') {
              setLast({
                say: ev.text,
                node_id: ev.node_id ?? '',
                fields: {},
                outcome: null,
                end_call: false,
                facts: ev.facts,
                guardrail_hits: ev.guardrail_hits,
              });
            }
          } else if (ev.event === 'state' && ev.node_id) {
            setLast((prev) => prev
              ? { ...prev, node_id: ev.node_id! }
              : { say: '', node_id: ev.node_id!, fields: {}, outcome: null, end_call: false, facts: [], guardrail_hits: [] });
          } else if (ev.event === 'ended' || ev.event === 'close') {
            voiceRef.current = null;
            setVoiceState('idle');
          }
        },
      });
    } catch (err) {
      voiceRef.current = null;
      setVoiceState('idle');
      setVoiceError(err instanceof UiError ? err.message : err instanceof Error ? err.message : w.test.hitOther);
    }
  };

  if (!job) return null;
  const step = last && job.flow.find((n) => n.id === last.node_id);
  const inVoice = voiceState !== 'idle';

  return (
    <aside className="pane" aria-label={w.test.title}>
      <h2>{w.test.title}</h2>
      <div className="grid" style={{ gridTemplateColumns: '1fr 1fr' }}>
        <SelectField label={w.test.job} value={job.id} disabled={inVoice} onChange={(e) => setJobId(e.target.value)}>{spec.missions.map((m) => <option key={m.id} value={m.id}>{m.label}</option>)}</SelectField>
        <SelectField label={w.test.language} value={language} disabled={inVoice} onChange={(e) => setLang(e.target.value as Lang)}>{spec.languages.map((l) => <option key={l} value={l}>{langName(l)}</option>)}</SelectField>
      </div>
      <div className="row">
        {!inVoice ? (
          <Button type="button" kind="primary" onClick={() => void startVoice()}>{w.test.talk}</Button>
        ) : (
          <Button type="button" onClick={stopVoice}>{w.test.stopTalk}</Button>
        )}
        {inVoice && <span className="small quiet" role="status">{voiceState === 'connecting' ? w.test.connecting : w.test.talking}</span>}
      </div>
      {voiceError && <p role="alert" className="notice" style={{ margin: 0 }}>{voiceError}</p>}
      <ul className="chat" role="log">
        {history.map((h, i) => <li key={i} className={`bubble ${h.role === 'customer' ? 'me' : ''}`}><span className="small quiet">{h.role === 'agent' ? w.test.agent : w.test.you}</span><br /><LangText lang={language}>{h.text}</LangText></li>)}
      </ul>
      <form className="stack" onSubmit={(e) => { e.preventDefault(); if (text.trim() && !send.isPending && !inVoice) send.mutate(text.trim()); }}>
        <LangField lang={language} label={w.test.say} placeholder={w.test.empty} value={text} maxLength={500} disabled={inVoice} onChange={(e) => setText(e.target.value)} />
        <ErrorLine error={send.error} />
        <div className="row"><Button type="submit" kind="primary" busy={send.isPending} disabled={!text.trim() || inVoice}>{w.test.send}</Button><Button type="button" onClick={again}>{w.test.again}</Button></div>
      </form>
      {last && (
        <div className="stack small">
          {step && <p style={{ margin: 0 }}><strong>{w.test.step}:</strong> {step.goal}</p>}
          <div>
            <strong>{w.test.facts}:</strong>{' '}
            {last.facts.length ? last.facts.map((f) => `${f.topic} (${w.test.classes[f.class] ?? f.class})`).join(', ') : w.test.none}
          </div>
          {last.guardrail_hits.length > 0 && <div role="status"><strong>{w.test.stopped}:</strong> {last.guardrail_hits.map((h) => w.test.hits[h] ?? w.test.hitOther).join(' ')}</div>}
        </div>
      )}
    </aside>
  );
}
