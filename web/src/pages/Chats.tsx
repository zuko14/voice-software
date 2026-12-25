import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useState } from 'react';
import { z } from 'zod';
import { CallPage, ChatDetail, ChatPage, ChatRow, ItemList } from '@contracts/api.ts';
import { Ok } from '@contracts/common.ts';
import { UiError, call, meQuery } from '../api.ts';
import { getTenantId, getViewing } from '../auth.ts';
import { f } from '../i18n/followups-en.ts';
import { Button, Empty, Field, QueryState, Status } from '../ui/controls.tsx';
import { useCreditsSummary } from '../ui/CreditsBar.tsx';
import { Phone, When } from '../ui/format.tsx';

type ChatItem = z.infer<typeof ChatRow>;

const TemplateItem = z.object({
  id: z.string(),
  channel: z.enum(['whatsapp', 'sms']),
  name: z.string(),
  language: z.string(),
  body: z.string(),
  enabled: z.boolean(),
});

function chatTone(s: ChatItem['status']): 'ok' | 'person' | 'bad' {
  if (s === 'agent') return 'ok';
  if (s === 'human') return 'person';
  return 'bad';
}

export function ChatsPage() {
  const qc = useQueryClient();
  const viewing = Boolean(getViewing());
  const me = useQuery(meQuery).data;
  const credits = useCreditsSummary();
  const tenantId = getTenantId();
  const mem = me?.memberships.find((m) => m.tenant_id === tenantId) ?? me?.memberships[0];
  const features = credits.data?.limits.features ?? mem?.features ?? [];
  const hasChatFeature = features.includes('whatsapp_chat');
  const hasWaTemplates = features.includes('whatsapp');
  const canWrite = !viewing && hasChatFeature;

  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [replyText, setReplyText] = useState('');
  const [sendKey, setSendKey] = useState(() => crypto.randomUUID());
  const [err, setErr] = useState('');

  const listQ = useInfiniteQuery({
    queryKey: ['chats'],
    initialPageParam: '',
    queryFn: ({ pageParam }) => {
      const qs = new URLSearchParams({ limit: '50', ...(pageParam && { cursor: pageParam }) }).toString();
      return call('GET', `/api/v1/chats?${qs}`, ChatPage);
    },
    getNextPageParam: (last) => last.next_cursor ?? undefined,
  });

  const detailQ = useQuery({
    queryKey: ['chat', selectedId],
    enabled: Boolean(selectedId),
    queryFn: () => call('GET', `/api/v1/chats/${selectedId!}`, ChatDetail),
  });

  const leadId = detailQ.data?.chat.lead.id;
  const callsQ = useQuery({
    queryKey: ['calls', 'for-chat', leadId],
    enabled: Boolean(leadId),
    queryFn: () => call('GET', `/api/v1/calls?lead_id=${leadId!}&limit=5`, CallPage),
  });

  const templatesQ = useQuery({
    queryKey: ['message-templates', 'for-chats'],
    enabled: Boolean(selectedId) && hasWaTemplates,
    queryFn: async () => {
      const res = await call('GET', '/api/v1/message-templates', ItemList);
      return z.array(TemplateItem).parse(res.items).filter((x) => x.channel === 'whatsapp' && x.enabled);
    },
  });

  const patchStatus = useMutation({
    mutationFn: ({ id, status }: { id: string; status: 'agent' | 'human' | 'closed' }) =>
      call('PATCH', `/api/v1/chats/${id}`, Ok, { status }),
    onSuccess: (_res, vars) => {
      setErr('');
      void qc.invalidateQueries({ queryKey: ['chats'] });
      void qc.invalidateQueries({ queryKey: ['chat', vars.id] });
    },
    onError: (e) => setErr(e instanceof UiError ? e.message : 'Could not update conversation.'),
  });

  const sendMsg = useMutation({
    mutationFn: ({ id, text, idempotencyKey }: { id: string; text: string; idempotencyKey: string }) =>
      call('POST', `/api/v1/chats/${id}/messages`, Ok, { text }, { idempotencyKey }),
    onSuccess: (_res, vars) => {
      setErr('');
      setReplyText('');
      setSendKey(crypto.randomUUID());
      void qc.invalidateQueries({ queryKey: ['chats'] });
      void qc.invalidateQueries({ queryKey: ['chat', vars.id] });
    },
    onError: (e) => setErr(e instanceof UiError ? e.message : 'Could not send message.'),
  });

  const chats = listQ.data?.pages.flatMap((p) => p.items) ?? [];
  const humanCount = chats.filter((x) => x.status === 'human').length;

  return (
    <div className="stack">
      <div className="stack" style={{ gap: 4 }}>
        <h1>{f.chats.title}</h1>
        {listQ.isSuccess && (
          <p className="quiet" style={{ margin: 0 }}>{f.chats.summary(chats.length, humanCount)}</p>
        )}
      </div>

      {err && <p role="alert" className="notice" style={{ margin: 0 }}>{err}</p>}

      <div className="chats-layout">
        <section className={`pane stack ${selectedId ? 'chats-hide-mobile' : ''}`} style={{ padding: 'var(--pad)' }}>
          <QueryState
            q={listQ}
            isEmpty={(d) => (d.pages[0]?.items.length ?? 0) === 0}
            empty={<Empty>{f.chats.empty}</Empty>}
          >
            {(d) => {
              const items = d.pages.flatMap((p) => p.items);
              return (
                <>
                  <ul className="list">
                    {items.map((ch) => (
                      <li key={ch.id} className={selectedId === ch.id ? 'chat-item-active' : undefined}>
                        <button
                          type="button"
                          className="linkish"
                          style={{
                            display: 'grid',
                            gap: 4,
                            width: '100%',
                            textDecoration: 'none',
                            padding: 0,
                          }}
                          aria-pressed={selectedId === ch.id}
                          onClick={() => { setSelectedId(ch.id); setErr(''); }}
                        >
                          <div className="row" style={{ justifyContent: 'space-between', width: '100%' }}>
                            <strong>{ch.lead.name || ch.lead.phone_e164}</strong>
                            <Status tone={chatTone(ch.status)}>
                              {f.chats.statuses[ch.status] ?? ch.status}
                            </Status>
                          </div>
                          <span className="small quiet"><Phone e164={ch.lead.phone_e164} /></span>
                          {ch.last_text && <span className="small">{ch.last_text}</span>}
                          <span className="small quiet"><When at={ch.last_at} /></span>
                        </button>
                      </li>
                    ))}
                  </ul>
                  {listQ.hasNextPage && (
                    <div>
                      <Button type="button" busy={listQ.isFetchingNextPage} onClick={() => void listQ.fetchNextPage()}>
                        {f.chats.loadMore}
                      </Button>
                    </div>
                  )}
                </>
              );
            }}
          </QueryState>
        </section>

        <section aria-label={f.chats.conversationRegion} className={`pane stack ${!selectedId ? 'chats-hide-mobile' : ''}`} style={{ padding: 'var(--pad)' }}>
          {!selectedId ? (
            <p className="quiet" style={{ margin: 0 }}>{f.chats.pickOne}</p>
          ) : (
            <QueryState q={detailQ}>
              {(detail) => {
                const { chat, messages } = detail;
                const windowOpen = chat.status !== 'closed' && new Date(chat.can_reply_until).getTime() > Date.now();
                const recentCalls = callsQ.data?.items ?? [];
                const waTemplates = templatesQ.data ?? [];

                return (
                  <div className="stack">
                    <div className="chats-mobile-only">
                      <Button type="button" onClick={() => setSelectedId(null)}>{f.chats.backToList}</Button>
                    </div>

                    <div className="row" style={{ justifyContent: 'space-between' }}>
                      <div>
                        <h2 style={{ margin: 0 }}>{chat.lead.name || chat.lead.phone_e164}</h2>
                        <p className="small quiet" style={{ margin: '4px 0 0' }}>
                          <Phone e164={chat.lead.phone_e164} />
                        </p>
                      </div>
                      <Status tone={chatTone(chat.status)}>
                        {f.chats.statuses[chat.status] ?? chat.status}
                      </Status>
                    </div>

                    {canWrite && (
                      <div className="row">
                        {chat.status === 'agent' && (
                          <Button
                            type="button"
                            kind="primary"
                            busy={patchStatus.isPending}
                            onClick={() => patchStatus.mutate({ id: chat.id, status: 'human' })}
                          >
                            {f.chats.takeOver}
                          </Button>
                        )}
                        {chat.status === 'human' && (
                          <Button
                            type="button"
                            busy={patchStatus.isPending}
                            onClick={() => patchStatus.mutate({ id: chat.id, status: 'agent' })}
                          >
                            {f.chats.giveBack}
                          </Button>
                        )}
                        {chat.status === 'closed' && (
                          <Button
                            type="button"
                            busy={patchStatus.isPending}
                            onClick={() => patchStatus.mutate({ id: chat.id, status: 'agent' })}
                          >
                            {f.chats.reopenChat}
                          </Button>
                        )}
                        {chat.status === 'human' && (
                          <Button
                            type="button"
                            busy={patchStatus.isPending}
                            onClick={() => patchStatus.mutate({ id: chat.id, status: 'closed' })}
                          >
                            {f.chats.closeChat}
                          </Button>
                        )}
                      </div>
                    )}

                    <div className="stack" style={{ gap: 8 }}>
                      <strong className="small">{f.chats.recentCallsTitle}</strong>
                      {callsQ.isPending ? (
                        <p className="small quiet" style={{ margin: 0 }}>{f.chats.loadingCalls}</p>
                      ) : callsQ.isError ? (
                        <p className="small notice" style={{ margin: 0 }}>{f.chats.callsError}</p>
                      ) : recentCalls.length === 0 ? (
                        <p className="small quiet" style={{ margin: 0 }}>{f.chats.noCalls}</p>
                      ) : (
                        <ul className="list">
                          {recentCalls.map((callRow) => (
                            <li key={callRow.id}>
                              <div className="row" style={{ justifyContent: 'space-between' }}>
                                <span className="small">
                                  <strong>{callRow.direction}</strong> · {callRow.outcome ?? callRow.status}
                                </span>
                                <Link className="small" to="/app/calls/$id" params={{ id: callRow.id }}>
                                  <When at={callRow.created_at} />
                                </Link>
                              </div>
                              {callRow.summary && <p className="small quiet" style={{ margin: 0 }}>{callRow.summary}</p>}
                            </li>
                          ))}
                        </ul>
                      )}
                    </div>

                    {chat.status !== 'closed' && (
                      windowOpen ? (
                        <p className="small quiet" style={{ margin: 0 }}>
                          {f.chats.windowOpen} <When at={chat.can_reply_until} />.
                        </p>
                      ) : (
                        <div className="stack" style={{ gap: 8 }}>
                          <p role="status" className="small" style={{ margin: 0, color: 'var(--ember-text)' }}>
                            {f.chats.windowClosed}
                          </p>
                          <strong className="small">{f.chats.templatesTitle}</strong>
                          {!hasWaTemplates ? (
                            <p className="small quiet" style={{ margin: 0 }}>{f.chats.noTemplates}</p>
                          ) : templatesQ.isPending ? (
                            <p className="small quiet" style={{ margin: 0 }}>{f.chats.loadingTemplates}</p>
                          ) : templatesQ.isError ? (
                            <p className="small notice" style={{ margin: 0 }}>{f.chats.templatesError}</p>
                          ) : waTemplates.length === 0 ? (
                            <p className="small quiet" style={{ margin: 0 }}>{f.chats.noTemplates}</p>
                          ) : (
                            <ul className="list">
                              {waTemplates.map((tpl) => (
                                <li key={tpl.id}>
                                  <strong className="small">{tpl.name}</strong>
                                  <span className="small quiet">{tpl.body}</span>
                                </li>
                              ))}
                            </ul>
                          )}
                        </div>
                      )
                    )}

                    <ul className="chat">
                      {messages.map((m) => (
                        <li key={m.id} className={`bubble ${m.role === 'customer' ? '' : 'me'}`}>
                          <div className="small quiet" style={{ marginBottom: 4 }}>
                            {f.chats.roles[m.role] ?? m.role} · <When at={m.at} />
                          </div>
                          <div>{m.text}</div>
                        </li>
                      ))}
                    </ul>

                    {canWrite && windowOpen && (
                      <form
                        className="row"
                        style={{ alignItems: 'end' }}
                        onSubmit={(e) => {
                          e.preventDefault();
                          const trimmed = replyText.trim();
                          if (!trimmed) return;
                          sendMsg.mutate({ id: chat.id, text: trimmed, idempotencyKey: sendKey });
                        }}
                      >
                        <div style={{ flex: '1 1 220px' }}>
                          <Field
                            label={f.chats.replyLabel}
                            placeholder={f.chats.replyPlaceholder}
                            maxLength={1000}
                            value={replyText}
                            onChange={(e) => {
                              setReplyText(e.target.value);
                              setSendKey(crypto.randomUUID());
                            }}
                          />
                        </div>
                        <Button type="submit" kind="primary" busy={sendMsg.isPending}>{f.chats.send}</Button>
                      </form>
                    )}
                  </div>
                );
              }}
            </QueryState>
          )}
        </section>
      </div>
    </div>
  );
}
