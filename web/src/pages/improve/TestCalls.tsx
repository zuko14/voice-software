import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { z } from 'zod';
import { AgentList, CallPage, GoldenFromCall, GoldenSave, ItemList } from '@contracts/api.ts';
import { Created, Id, IsoTime, Ok, type Lang } from '@contracts/common.ts';
import { call } from '../../api.ts';
import { improveText } from '../../i18n/improve-en.ts';
import { Button, Check, Empty, Field, QueryState, SelectField, Status } from '../../ui/controls.tsx';
import { Table } from '../../ui/Table.tsx';
import { langName } from '../agent/Lines.tsx';
import { ErrorLine } from '../owner/common.tsx';

type AgentRow = z.infer<typeof AgentList>['items'][number];

const GoldenItem = GoldenSave.extend({
  id: Id,
  agent_id: Id,
  source_call_id: Id.nullable(),
  created_at: IsoTime,
});
type GoldenItem = z.infer<typeof GoldenItem>;

export function TestCalls({ agents, readOnly }: { agents: AgentRow[]; readOnly: boolean }) {
  const qc = useQueryClient();
  const [agentId, setAgentId] = useState(agents[0]?.id ?? '');
  const selectedAgent = agents.find((a) => a.id === agentId) ?? agents[0];

  useEffect(() => {
    if (!selectedAgent && agents[0]) setAgentId(agents[0].id);
  }, [agents, selectedAgent]);

  const activeAgentId = selectedAgent?.id ?? '';

  const goldenQ = useQuery({
    queryKey: ['golden', activeAgentId],
    enabled: Boolean(activeAgentId),
    queryFn: async () => {
      const res = await call('GET', `/api/v1/agents/${activeAgentId}/golden`, ItemList);
      return res.items.map((x) => GoldenItem.parse(x));
    },
  });

  const recentCallsQ = useQuery({
    queryKey: ['calls', 'for-golden', activeAgentId],
    enabled: Boolean(activeAgentId) && !readOnly,
    queryFn: () => call('GET', `/api/v1/calls?agent_id=${activeAgentId}&limit=20`, CallPage),
    staleTime: 30_000,
  });

  // Save from a real call state
  const [pickCallId, setPickCallId] = useState('');
  const [fromCallName, setFromCallName] = useState('');
  const [fromCallErr, setFromCallErr] = useState('');

  const fromCallMut = useMutation({
    mutationFn: (body: z.infer<typeof GoldenFromCall>) =>
      call('POST', `/api/v1/agents/${activeAgentId}/golden/from-call`, Created, body),
    onSuccess: () => {
      setPickCallId('');
      setFromCallName('');
      setFromCallErr('');
      void qc.invalidateQueries({ queryKey: ['golden', activeAgentId] });
    },
  });

  // New test call form state
  const [showNew, setShowNew] = useState(false);
  const [name, setName] = useState('');
  const [lang, setLang] = useState<Lang>(selectedAgent?.languages[0] ?? 'en-IN');
  const [mission, setMission] = useState(selectedAgent?.missions[0]?.id ?? '');
  const [mode, setMode] = useState<'scripted' | 'persona'>('scripted');
  const [utterancesText, setUtterancesText] = useState('');
  const [personaText, setPersonaText] = useState('');
  const [outcomeKey, setOutcomeKey] = useState('visit_booked');
  const [neverSays, setNeverSays] = useState('');
  const [critical, setCritical] = useState(false);
  const [formErr, setFormErr] = useState('');

  useEffect(() => {
    if (!selectedAgent) return;
    setLang((prev) => (selectedAgent.languages.includes(prev) ? prev : selectedAgent.languages[0] ?? 'en-IN'));
    setMission((prev) => (selectedAgent.missions.some((m) => m.id === prev) ? prev : selectedAgent.missions[0]?.id ?? ''));
  }, [selectedAgent]);

  const createMut = useMutation({
    mutationFn: (body: z.infer<typeof GoldenSave>) =>
      call('POST', `/api/v1/agents/${activeAgentId}/golden`, Created, body),
    onSuccess: () => {
      setShowNew(false);
      setName('');
      setUtterancesText('');
      setPersonaText('');
      setNeverSays('');
      setCritical(false);
      setFormErr('');
      void qc.invalidateQueries({ queryKey: ['golden', activeAgentId] });
    },
  });

  const toggleMut = useMutation({
    mutationFn: (item: GoldenItem) =>
      call('PATCH', `/api/v1/golden/${item.id}`, Ok, {
        name: item.name,
        mode: item.mode,
        language: item.language,
        script: item.script,
        expectations: item.expectations,
        critical: item.critical,
        enabled: !item.enabled,
      }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['golden', activeAgentId] });
    },
  });

  const deleteMut = useMutation({
    mutationFn: (id: string) => call('DELETE', `/api/v1/golden/${id}`, Ok),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['golden', activeAgentId] });
    },
  });

  if (!selectedAgent) {
    return <Empty>{improveText.testCalls.empty}</Empty>;
  }

  const missionLabel = (key: string) => selectedAgent.missions.find((m) => m.id === key)?.label ?? key;

  return (
    <div className="stack">
      <div className="row" style={{ justifyContent: 'space-between', alignItems: 'flex-end' }}>
        {agents.length > 1 ? (
          <SelectField
            label={improveText.testCalls.agent}
            value={activeAgentId}
            onChange={(e) => setAgentId(e.target.value)}
          >
            {agents.map((a) => (
              <option key={a.id} value={a.id}>{a.name}</option>
            ))}
          </SelectField>
        ) : (
          <p style={{ margin: 0 }}><strong>{selectedAgent.name}</strong></p>
        )}
        {!readOnly && (
          <Button type="button" onClick={() => setShowNew((v) => !v)}>
            {showNew ? improveText.testCalls.closeForm : improveText.testCalls.addButton}
          </Button>
        )}
      </div>

      {!readOnly && showNew && (
        <form
          className="pane stack"
          style={{ padding: 'var(--pad)' }}
          onSubmit={(e) => {
            e.preventDefault();
            const n = name.trim();
            if (!n) { setFormErr(improveText.testCalls.needName); return; }
            const utterances = utterancesText.split('\n').map((s) => s.trim()).filter(Boolean);
            if (mode === 'scripted' && utterances.length === 0) { setFormErr(improveText.testCalls.needLines); return; }
            if (mode === 'persona' && !personaText.trim()) { setFormErr(improveText.testCalls.needPersona); return; }
            setFormErr('');
            const expectations: z.infer<typeof GoldenSave>['expectations'] = [
              { type: 'outcome', one_of: [outcomeKey.trim() || 'callback'] },
            ];
            if (neverSays.trim()) {
              expectations.push({ type: 'never_says', pattern: neverSays.trim() });
            }
            createMut.mutate({
              name: n,
              mode,
              language: lang,
              script: {
                lead: {},
                mission,
                direction: 'outbound',
                now: new Date().toISOString(),
                utterances: mode === 'scripted' ? utterances : [],
                ...(mode === 'persona' ? { persona: personaText.trim() } : {}),
                max_turns: 16,
              },
              expectations,
              critical,
              enabled: true,
            });
          }}
        >
          <h2>{improveText.testCalls.newTitle}</h2>
          <div className="grid">
            <Field label={improveText.testCalls.name} value={name} onChange={(e) => setName(e.target.value)} />
            <SelectField label={improveText.testCalls.language} value={lang} onChange={(e) => setLang(e.target.value as Lang)}>
              {selectedAgent.languages.map((l) => (
                <option key={l} value={l}>{langName(l)}</option>
              ))}
            </SelectField>
            <SelectField label={improveText.testCalls.job} value={mission} onChange={(e) => setMission(e.target.value)}>
              {selectedAgent.missions.map((m) => (
                <option key={m.id} value={m.id}>{m.label}</option>
              ))}
            </SelectField>
            <SelectField label={improveText.testCalls.mode} value={mode} onChange={(e) => setMode(e.target.value as 'scripted' | 'persona')}>
              <option value="scripted">{improveText.testCalls.kinds.scripted}</option>
              <option value="persona">{improveText.testCalls.kinds.persona}</option>
            </SelectField>
          </div>
          {mode === 'scripted' ? (
            <div className="field">
              <label htmlFor="golden-lines">{improveText.testCalls.utterancesLabel}</label>
              <textarea id="golden-lines" value={utterancesText} onChange={(e) => setUtterancesText(e.target.value)} />
            </div>
          ) : (
            <div className="field">
              <label htmlFor="golden-persona">{improveText.testCalls.personaLabel}</label>
              <textarea id="golden-persona" value={personaText} onChange={(e) => setPersonaText(e.target.value)} />
            </div>
          )}
          <div className="grid">
            <Field label={improveText.testCalls.outcomeLabel} value={outcomeKey} onChange={(e) => setOutcomeKey(e.target.value)} />
            <Field label={improveText.testCalls.neverSaysLabel} value={neverSays} onChange={(e) => setNeverSays(e.target.value)} />
          </div>
          <Check
            type="checkbox"
            label={improveText.testCalls.importantLabel}
            checked={critical}
            onChange={(e) => setCritical(e.target.checked)}
          />
          {formErr && <p role="alert" className="notice small" style={{ margin: 0 }}>{formErr}</p>}
          <ErrorLine error={createMut.error} />
          <div className="row">
            <Button type="submit" kind="primary" busy={createMut.isPending}>{improveText.testCalls.create}</Button>
          </div>
        </form>
      )}

      <QueryState
        q={goldenQ}
        isEmpty={(items) => items.length === 0}
        empty={<p className="quiet" style={{ margin: 0 }}>{improveText.testCalls.empty}</p>}
      >
        {(items) => {
          const enabledCount = items.filter((i) => i.enabled).length;
          return (
            <div className="stack">
              <Status tone={enabledCount < 20 ? 'wait' : 'ok'}>
                {enabledCount < 20
                  ? improveText.testCalls.coverageLow(enabledCount)
                  : improveText.testCalls.coverageOk(enabledCount)}
              </Status>
              <Table
                caption={improveText.testCalls.caption}
                rows={items}
                rowKey={(x) => x.id}
                columns={[
                  { key: 'name', header: improveText.testCalls.name, cell: (x) => x.name },
                  { key: 'lang', header: improveText.testCalls.language, cell: (x) => langName(x.language) },
                  { key: 'job', header: improveText.testCalls.job, cell: (x) => missionLabel(x.script.mission) },
                  { key: 'kind', header: improveText.testCalls.kind, cell: (x) => improveText.testCalls.kinds[x.mode] },
                  { key: 'important', header: improveText.testCalls.important, cell: (x) => (x.critical ? 'Yes' : 'No') },
                  {
                    key: 'state',
                    header: improveText.testCalls.state,
                    cell: (x) => (
                      <Status tone={x.enabled ? 'ok' : 'wait'}>
                        {x.enabled ? improveText.testCalls.active : improveText.testCalls.paused}
                      </Status>
                    ),
                  },
                  ...(readOnly
                    ? []
                    : [
                        {
                          key: 'actions',
                          header: improveText.testCalls.actions,
                          cell: (x: GoldenItem) => (
                            <div className="row">
                              <Button
                                type="button"
                                busy={toggleMut.isPending}
                                onClick={() => toggleMut.mutate(x)}
                              >
                                {x.enabled ? improveText.testCalls.disable : improveText.testCalls.enable}
                              </Button>
                              <Button
                                type="button"
                                kind="danger"
                                busy={deleteMut.isPending}
                                onClick={() => deleteMut.mutate(x.id)}
                              >
                                {improveText.testCalls.remove}
                              </Button>
                            </div>
                          ),
                        },
                      ]),
                ]}
              />
            </div>
          );
        }}
      </QueryState>

      {!readOnly && (
        <form
          className="pane stack"
          style={{ padding: 'var(--pad)' }}
          onSubmit={(e) => {
            e.preventDefault();
            if (!pickCallId) { setFromCallErr(improveText.testCalls.chooseCall); return; }
            if (!fromCallName.trim()) { setFromCallErr(improveText.testCalls.needName); return; }
            setFromCallErr('');
            fromCallMut.mutate({ call_id: pickCallId, name: fromCallName.trim() });
          }}
        >
          <h2>{improveText.testCalls.fromCallTitle}</h2>
          <p className="quiet small" style={{ margin: 0 }}>{improveText.testCalls.fromCallHelp}</p>
          <div className="grid">
            <SelectField
              label={improveText.testCalls.recentCall}
              value={pickCallId}
              onChange={(e) => { setPickCallId(e.target.value); if (fromCallErr) setFromCallErr(''); }}
            >
              <option value="">{improveText.testCalls.chooseCall}</option>
              {(recentCallsQ.data?.items ?? []).map((c) => (
                <option key={c.id} value={c.id}>
                  {(c.lead_name || c.customer_phone)} · {c.outcome ?? c.status}
                </option>
              ))}
            </SelectField>
            <Field
              label={improveText.testCalls.testName}
              value={fromCallName}
              onChange={(e) => { setFromCallName(e.target.value); if (fromCallErr) setFromCallErr(''); }}
            />
          </div>
          {fromCallErr && <p role="alert" className="notice small" style={{ margin: 0 }}>{fromCallErr}</p>}
          <ErrorLine error={fromCallMut.error} />
          <div>
            <Button type="submit" kind="primary" busy={fromCallMut.isPending}>
              {improveText.testCalls.saveFromCall}
            </Button>
          </div>
        </form>
      )}
    </div>
  );
}
