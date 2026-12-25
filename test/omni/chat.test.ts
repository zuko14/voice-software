import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { before, test } from 'node:test';
import { fillTemplate, getTemplate } from '../../src/agents/templates/index.ts';
import type { Db } from '../../src/db/client.ts';
import { handleCallEnded } from '../../src/dialer/retry.ts';
import { encrypt } from '../../src/lib/crypto.ts';
import { onWhatsAppMessage, replyToChat } from '../../src/omni/chat.ts';
import { sendMessageJob } from '../../src/omni/messages.ts';
import { makeDb, seedTenant } from '../helpers/db.ts';
import { fakeDeps } from '../helpers/fakes.ts';

let db: Db;

before(async () => {
  db = await makeDb();
});

const { spec: BASE_SPEC } = fillTemplate(getTemplate('education')!, {
  name: 'Bright Steps Academy',
  languages: ['en-IN', 'te-IN'],
});

const turnReply = (over: object = {}) => ({
  language: 'en-IN',
  parts: [{ text: 'Hello! How can I help you today?' }],
  fields: Object.fromEntries(BASE_SPEC.fields.map((f) => [f.key, null])),
  intent: 'answer',
  tool: null,
  outcome: null,
  end_call: false,
  ...over,
});

async function setupChatTenant(opts: {
  whatsappChatFeature?: boolean;
  creditsPerChatReply?: number;
  withCalendar?: boolean;
} = {}) {
  const s = await seedTenant(db, { leads: 2 });
  const features = ['campaigns', 'inbound', 'ocr', 'whatsapp', 'sms', 'webhooks', 'api_ingest', 'automations'];
  if (opts.whatsappChatFeature !== false) features.push('whatsapp_chat');
  await db.query(`update tenant_limits set features = $2 where tenant_id = $1`, [s.tenantId, features]);

  if (opts.creditsPerChatReply !== undefined) {
    await db.query(`update subscriptions set credits_per_chat_reply = $2 where tenant_id = $1`, [
      s.tenantId,
      opts.creditsPerChatReply,
    ]);
  }

  let spec = structuredClone(BASE_SPEC);
  spec = {
    ...spec,
    missions: spec.missions.map((m) => (m.id === 'invite_visit' ? { ...m, direction: 'both' as const } : m)),
  };
  let calendarId: string | null = null;
  if (opts.withCalendar) {
    const [cal] = await db.query<{ id: string }>(
      `insert into calendars (tenant_id, name, timezone, slot_minutes, capacity, weekly_hours)
       values ($1, 'Main Studio', 'Asia/Kolkata', 60, 2, $2::jsonb)
       returning id`,
      [
        s.tenantId,
        JSON.stringify({
          '1': [['09:00', '18:00']],
          '2': [['09:00', '18:00']],
          '3': [['09:00', '18:00']],
          '4': [['09:00', '18:00']],
          '5': [['09:00', '18:00']],
          '6': [['09:00', '18:00']],
          '7': [['09:00', '18:00']],
        }),
      ],
    );
    calendarId = cal!.id;
    spec = {
      ...spec,
      calendars: [{ key: 'main', calendar_id: calendarId, label: 'Main Studio' }],
      missions: spec.missions.map((m) => ({
        ...m,
        flow: m.flow.map((n) => ({
          ...n,
          tools: [...new Set([...n.tools, 'find_slots', 'book_slot', 'cancel_booking'])] as typeof n.tools,
        })),
      })),
    };
  }

  const [ver] = await db.query<{ id: string }>(
    `insert into agent_versions (tenant_id, agent_id, version, status, spec, spec_hash)
     values ($1, $2, 2, 'published', $3::jsonb, $4)
     returning id`,
    [s.tenantId, s.agentId, JSON.stringify(spec), `h-${randomUUID()}`],
  );
  await db.query(`update agents set live_version_id = $1 where id = $2`, [ver!.id, s.agentId]);
  await db.query(`update phone_numbers set inbound_agent_id = $1 where id = $2`, [s.agentId, s.numberId]);

  await db.query(
    `insert into knowledge_chunks (tenant_id, agent_id, class, topic, question, content, triggers, variants, spoken, approved_at, created_at)
     values
       ($1, $2, 'verified', 'timings', 'What are the timings?', 'Classes run from 4 PM to 8 PM.', '{"timings","hours"}', '{"class timings"}', '{"en-IN":"Classes run from 4 PM to 8 PM."}'::jsonb, now(), '2026-01-01T00:00:00Z'),
       ($1, $2, 'conditional', 'fees', 'How much is the fee?', 'Monthly fee is ₹3,500.', '{"fee","fees","cost","price"}', '{"how much is the fee"}', '{"en-IN":"The monthly fee is 3,500 rupees."}'::jsonb, now(), '2026-01-01T00:01:00Z'),
       ($1, $2, 'forbidden', 'discounts', '', 'Never offer a discount.', '{"discount"}', '{}', '{}'::jsonb, now(), '2026-01-01T00:02:00Z')`,
    [s.tenantId, s.agentId],
  );

  const deps = fakeDeps({ db });
  deps.fake.clock.set(new Date('2026-12-14T10:00:00Z'));
  await db.query(
    `insert into secrets (tenant_id, kind, ciphertext, hint)
     values ($1, 'whatsapp_cloud', $2, '5555')`,
    [
      s.tenantId,
      encrypt(
        JSON.stringify({ phone_number_id: '555555', access_token: 'wa-token-secret', app_secret: 'wa-app-secret' }),
        deps.env.ENCRYPTION_KEY,
      ),
    ],
  );

  return { ...s, versionId: ver!.id, spec, calendarId, deps };
}

test('dedupes repeated Meta deliveries, batches 5 quick messages into one answer, and uses previous call context & mission', async () => {
  const t = await setupChatTenant();
  const [lead] = await db.query<{ id: string; phone_e164: string }>(`select id, phone_e164 from leads where id = $1`, [
    t.leadIds[0],
  ]);

  // Lead had an outbound call 1 day ago on invite_visit (direction: both) with a summary
  await db.query(
    `insert into calls (tenant_id, direction, lead_id, agent_id, agent_version_id, phone_number_id, telephony_account_id, mission, customer_phone, status, outcome, summary, created_at)
     values ($1, 'outbound', $2, $3, $4, $5, $6, 'invite_visit', $7, 'completed', 'callback', 'You spoke with Ira at 4 pm about the Saturday class.', $8)`,
    [
      t.tenantId,
      lead!.id,
      t.agentId,
      t.agentVersionId,
      t.numberId,
      t.accountId,
      lead!.phone_e164,
      new Date('2026-12-13T10:30:00Z'),
    ],
  );

  const baseAt = new Date('2026-12-14T10:00:00Z');
  // Same providerMessageId delivered 3 times -> 1 message
  for (let i = 0; i < 3; i++) {
    await onWhatsAppMessage(t.deps, {
      tenantId: t.tenantId,
      from: lead!.phone_e164,
      text: 'Hi',
      providerMessageId: 'wamid.dup.1',
      at: baseAt,
    });
  }
  // 4 more quick messages within 2 seconds
  const quick = ['I saw your call', 'Can my 7 year old join?', 'What are the timings?', 'Let me know please'];
  for (let i = 0; i < quick.length; i++) {
    await onWhatsAppMessage(t.deps, {
      tenantId: t.tenantId,
      from: lead!.phone_e164,
      text: quick[i]!,
      providerMessageId: `wamid.quick.${i}`,
      at: new Date(baseAt.getTime() + (i + 1) * 400),
    });
  }

  const chats = await db.query<{ id: string; mission: string }>(`select id, mission from chats where tenant_id = $1`, [
    t.tenantId,
  ]);
  assert.equal(chats.length, 1);
  assert.equal(chats[0]!.mission, 'invite_visit');

  const msgs = await db.query<{ text: string; role: string }>(
    `select role, text from chat_messages where chat_id = $1 order by id asc`,
    [chats[0]!.id],
  );
  assert.equal(msgs.length, 5);

  const jobs = await db.query<{ kind: string; dedupe_key: string; run_at: Date }>(
    `select kind, dedupe_key, run_at from job_queue where tenant_id = $1 and kind = 'chat.reply' and status = 'queued'`,
    [t.tenantId],
  );
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0]!.dedupe_key, chats[0]!.id);
  assert.equal(jobs[0]!.run_at.getTime(), baseAt.getTime() + 3000);

  let sentBody: Record<string, unknown> | null = null;
  let sendCount = 0;
  t.deps.fake.llm.replies.push(
    turnReply({ parts: [{ fact: 'f1' }, { text: 'You are welcome to visit!' }] }),
  );

  await replyToChat(t.deps, chats[0]!.id, {
    fetchFn: async (_input, init) => {
      sendCount++;
      sentBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      return new Response(JSON.stringify({ messages: [{ id: 'wamid.out.1' }] }), { status: 200 });
    },
  });

  assert.equal(sendCount, 1);
  assert.equal(t.deps.fake.llm.calls.length, 1);
  const firstCall = t.deps.fake.llm.calls[0] as { cost: { purpose: string }; messages: unknown[] };
  assert.equal(firstCall.cost.purpose, 'whatsapp_reply');
  const reqDump = JSON.stringify(firstCall.messages);
  assert.ok(reqDump.includes('You spoke with Ira at 4 pm about the Saturday class.'));
  assert.ok(reqDump.includes('Can my 7 year old join?'));
  assert.ok(reqDump.includes('What are the timings?'));
  assert.ok(!reqDump.includes('3,500'), 'locked fee must not leak before asked');
  assert.equal(
    (sentBody as { text?: { body?: string } } | null)?.text?.body,
    'Classes run from 4 PM to 8 PM. You are welcome to visit!',
  );
});

test('locked fees stay locked until asked, forbidden phrases are guarded, and credits_per_chat_reply is enforced', async () => {
  const t = await setupChatTenant({ creditsPerChatReply: 2 });
  const [lead] = await db.query<{ id: string; phone_e164: string }>(`select id, phone_e164 from leads where id = $1`, [
    t.leadIds[0],
  ]);

  await onWhatsAppMessage(t.deps, {
    tenantId: t.tenantId,
    from: lead!.phone_e164,
    text: 'Can you give me a discount?',
    providerMessageId: 'wamid.guard.1',
    at: t.deps.now(),
  });
  const [chat] = await db.query<{ id: string }>(`select id from chats where tenant_id = $1`, [t.tenantId]);

  // LLM attempts a forbidden discount & locked fact without unlock -> guardrail replaces with team_callback / drops
  t.deps.fake.llm.replies.push(
    turnReply({ parts: [{ text: 'We can give you a 10% discount!' }] }),
  );

  const [balBefore] = await db.query<{ left: number }>(`select monthly_left as left from subscriptions where tenant_id = $1`, [
    t.tenantId,
  ]);
  const sentTexts: string[] = [];
  const mockFetch: typeof fetch = async (_u, init) => {
    const b = JSON.parse(String(init?.body ?? '{}')) as { text?: { body?: string } };
    if (b.text?.body) sentTexts.push(b.text.body);
    return new Response(JSON.stringify({ messages: [{ id: `wamid.out.${sentTexts.length}` }] }), { status: 200 });
  };

  await replyToChat(t.deps, chat!.id, { fetchFn: mockFetch });
  assert.equal(sentTexts.length, 1);
  assert.equal(sentTexts[0], t.spec.lines.team_callback!.text['en-IN']);

  const [balAfter] = await db.query<{ left: number }>(`select monthly_left as left from subscriptions where tenant_id = $1`, [
    t.tenantId,
  ]);
  assert.equal(balBefore!.left - balAfter!.left, 2);

  // Now ask about fees -> conditional fact unlocks
  t.deps.fake.llm.calls.length = 0;
  await onWhatsAppMessage(t.deps, {
    tenantId: t.tenantId,
    from: lead!.phone_e164,
    text: 'How much is the fee?',
    providerMessageId: 'wamid.guard.2',
    at: new Date(t.deps.now().getTime() + 5000),
  });
  t.deps.fake.llm.replies.push(turnReply({ parts: [{ fact: 'f2' }] }));
  await replyToChat(t.deps, chat!.id, { fetchFn: mockFetch });
  const feeCall = t.deps.fake.llm.calls[0] as { messages: unknown[] };
  assert.ok(JSON.stringify(feeCall.messages).includes('3,500'));
  assert.match(sentTexts[1]!, /3,500/);

  // Zero credits -> refuses to send
  await db.query(`update subscriptions set monthly_left = 0, extra_left = 0 where tenant_id = $1`, [t.tenantId]);
  t.deps.fake.llm.calls.length = 0;
  await onWhatsAppMessage(t.deps, {
    tenantId: t.tenantId,
    from: lead!.phone_e164,
    text: 'Hello?',
    providerMessageId: 'wamid.guard.3',
    at: new Date(t.deps.now().getTime() + 10000),
  });
  await replyToChat(t.deps, chat!.id, { fetchFn: mockFetch });
  assert.equal(sentTexts.length, 2);
  assert.equal(t.deps.fake.llm.calls.length, 0);
});

test('STOP blocks both WhatsApp and calls, human status silences agent, and >24h free text is refused', async () => {
  const t = await setupChatTenant();
  const [lead0] = await db.query<{ id: string; phone_e164: string }>(`select id, phone_e164 from leads where id = $1`, [
    t.leadIds[0],
  ]);
  const [lead1] = await db.query<{ id: string; phone_e164: string }>(`select id, phone_e164 from leads where id = $1`, [
    t.leadIds[1],
  ]);

  // Seed an active campaign_lead for lead0
  const [camp] = await db.query<{ id: string }>(
    `insert into campaigns (tenant_id, name, mission, purpose, agent_id, phone_number_id, status)
     values ($1, 'WA Stop Test', 'invite_visit', 'promotional', $2, $3, 'running') returning id`,
    [t.tenantId, t.agentId, t.numberId],
  );
  await db.query(
    `insert into campaign_leads (tenant_id, campaign_id, lead_id, state) values ($1, $2, $3, 'pending')`,
    [t.tenantId, camp!.id, lead0!.id],
  );

  // 1) "STOP" adds to dnc_registry and blocks calls
  await onWhatsAppMessage(t.deps, {
    tenantId: t.tenantId,
    from: lead0!.phone_e164,
    text: 'STOP',
    providerMessageId: 'wamid.stop.1',
    at: t.deps.now(),
  });

  const dncRows = await db.query<{ phone_e164: string }>(
    `select phone_e164 from dnc_registry where tenant_id = $1 and phone_e164 = $2`,
    [t.tenantId, lead0!.phone_e164],
  );
  assert.equal(dncRows.length, 1);

  const [cl] = await db.query<{ state: string; block_reason: string }>(
    `select state, block_reason from campaign_leads where campaign_id = $1 and lead_id = $2`,
    [camp!.id, lead0!.id],
  );
  assert.equal(cl?.state, 'blocked');
  assert.equal(cl?.block_reason, 'dnc');

  const [blockCheck] = await db.query<{ r: string | null }>(
    `select app.dial_block_reason($1, $2, $3, 'promotional', $4) as r`,
    [t.tenantId, lead0!.id, t.numberId, t.deps.now()],
  );
  assert.equal(blockCheck?.r, 'dnc');

  const [stopChat] = await db.query<{ id: string; status: string }>(`select id, status from chats where tenant_id = $1 and lead_id = $2`, [
    t.tenantId,
    lead0!.id,
  ]);
  await replyToChat(t.deps, stopChat!.id, {
    fetchFn: async () => new Response(JSON.stringify({ messages: [{ id: 'wamid.stop.ack' }] }), { status: 200 }),
  });
  const [closedStopChat] = await db.query<{ status: string }>(`select status from chats where id = $1`, [stopChat!.id]);
  assert.equal(closedStopChat?.status, 'closed');

  // 2) While a person has the chat (status = 'human'), queued job writes nothing
  await onWhatsAppMessage(t.deps, {
    tenantId: t.tenantId,
    from: lead1!.phone_e164,
    text: 'Hello there',
    providerMessageId: 'wamid.human.1',
    at: t.deps.now(),
  });
  const [humanChat] = await db.query<{ id: string }>(`select id from chats where tenant_id = $1 and lead_id = $2`, [
    t.tenantId,
    lead1!.id,
  ]);
  await db.query(`update chats set status = 'human' where id = $1`, [humanChat!.id]);

  let sentWhileHuman = 0;
  t.deps.fake.llm.calls.length = 0;
  t.deps.fake.llm.replies.push(turnReply());
  await replyToChat(t.deps, humanChat!.id, {
    fetchFn: async () => {
      sentWhileHuman++;
      return new Response(JSON.stringify({ messages: [{ id: 'wamid.nope' }] }), { status: 200 });
    },
  });
  assert.equal(sentWhileHuman, 0);
  assert.equal(t.deps.fake.llm.calls.length, 0);

  // 3) Give back to agent, but move clock > 24h after last_customer_at -> free text refused
  await db.query(`update chats set status = 'agent' where id = $1`, [humanChat!.id]);
  t.deps.fake.clock.set(new Date(t.deps.now().getTime() + 24 * 3_600_000 + 60_000));
  await replyToChat(t.deps, humanChat!.id, {
    fetchFn: async () => {
      sentWhileHuman++;
      return new Response(JSON.stringify({ messages: [{ id: 'wamid.nope2' }] }), { status: 200 });
    },
  });
  assert.equal(sentWhileHuman, 0);
});

test('booking in chat uses the same calendar tools and cannot take a seat twice, and media gets honest reply', async () => {
  const t = await setupChatTenant({ withCalendar: true });
  const [lead0] = await db.query<{ id: string; phone_e164: string }>(`select id, phone_e164 from leads where id = $1`, [
    t.leadIds[0],
  ]);
  const [lead1] = await db.query<{ id: string; phone_e164: string }>(`select id, phone_e164 from leads where id = $1`, [
    t.leadIds[1],
  ]);

  // Turn 1: find_slots then book_slot (hold)
  await onWhatsAppMessage(t.deps, {
    tenantId: t.tenantId,
    from: lead0!.phone_e164,
    text: 'I want to book a slot for tomorrow at 10 AM for 1 person',
    providerMessageId: 'wamid.book.1',
    at: t.deps.now(),
  });
  const [chat] = await db.query<{ id: string }>(`select id from chats where tenant_id = $1 and lead_id = $2`, [
    t.tenantId,
    lead0!.id,
  ]);

  const sentMsgs: string[] = [];
  const mockFetch: typeof fetch = async (_u, init) => {
    const b = JSON.parse(String(init?.body ?? '{}')) as { text?: { body?: string } };
    if (b.text?.body) sentMsgs.push(b.text.body);
    return new Response(JSON.stringify({ messages: [{ id: `wamid.book.out.${sentMsgs.length}` }] }), { status: 200 });
  };

  t.deps.fake.llm.replies.push(
    turnReply({
      parts: [{ text: 'Let me check tomorrow morning.' }],
      tool: { name: 'find_slots', args: { calendar: 'main', day: '2026-12-15', part: 'morning', party: '1' } },
    }),
    turnReply({
      parts: [{ text: '10:00 AM is available. Should I confirm it for 1 person?' }],
      tool: { name: 'book_slot', args: { calendar: 'main', starts_at: '2026-12-15T10:00:00+05:30', party: '1' } },
    }),
    turnReply({ parts: [{ text: 'I am holding 10:00 AM tomorrow for 1 person. Please confirm yes.' }] }),
  );
  await replyToChat(t.deps, chat!.id, { fetchFn: mockFetch });

  const heldRows = await db.query<{ id: string; status: string }>(
    `select id, status from appointments where tenant_id = $1 and lead_id = $2`,
    [t.tenantId, lead0!.id],
  );
  assert.equal(heldRows.length, 1);
  assert.equal(heldRows[0]!.status, 'held');

  // Turn 2: customer confirms "yes" -> confirmed once
  await onWhatsAppMessage(t.deps, {
    tenantId: t.tenantId,
    from: lead0!.phone_e164,
    text: 'Yes please confirm',
    providerMessageId: 'wamid.book.2',
    at: new Date(t.deps.now().getTime() + 10_000),
  });
  t.deps.fake.llm.replies.push(
    turnReply({
      parts: [{ text: 'Confirming now.' }],
      tool: { name: 'book_slot', args: { calendar: 'main', starts_at: '2026-12-15T10:00:00+05:30', party: '1' } },
    }),
    turnReply({ parts: [{ text: 'Your booking for tomorrow at 10:00 AM is confirmed!' }] }),
  );
  await replyToChat(t.deps, chat!.id, { fetchFn: mockFetch });

  // Turn 3: model tries to book the exact same slot again -> still only 1 appointment, does not take 2nd seat
  await onWhatsAppMessage(t.deps, {
    tenantId: t.tenantId,
    from: lead0!.phone_e164,
    text: 'Thanks, see you tomorrow!',
    providerMessageId: 'wamid.book.3',
    at: new Date(t.deps.now().getTime() + 20_000),
  });
  t.deps.fake.llm.replies.push(
    turnReply({
      parts: [{ text: 'Checking.' }],
      tool: { name: 'book_slot', args: { calendar: 'main', starts_at: '2026-12-15T10:00:00+05:30', party: '1' } },
    }),
    turnReply({ parts: [{ text: 'You are all set for 10:00 AM tomorrow!' }] }),
  );
  await replyToChat(t.deps, chat!.id, { fetchFn: mockFetch });

  const finalAppts = await db.query<{ status: string }>(
    `select status from appointments where tenant_id = $1 and lead_id = $2 and status = 'confirmed'`,
    [t.tenantId, lead0!.id],
  );
  assert.equal(finalAppts.length, 1);

  // Media message (text: null) gets honest reply with 0 LLM calls
  t.deps.fake.llm.calls.length = 0;
  await onWhatsAppMessage(t.deps, {
    tenantId: t.tenantId,
    from: lead1!.phone_e164,
    text: null,
    providerMessageId: 'wamid.media.1',
    at: t.deps.now(),
  });
  const [mediaChat] = await db.query<{ id: string }>(`select id from chats where tenant_id = $1 and lead_id = $2`, [
    t.tenantId,
    lead1!.id,
  ]);
  await replyToChat(t.deps, mediaChat!.id, { fetchFn: mockFetch });
  assert.equal(t.deps.fake.llm.calls.length, 0);
  assert.match(sentMsgs.at(-1)!, /text only|read text/i);
  assert.match(sentMsgs.at(-1)!, /call/i);
});

test('missed-call WhatsApp template opens chat only for allowed leads and waits for customer reply before free text', async () => {
  const t = await setupChatTenant();
  const [lead0] = await db.query<{ id: string; phone_e164: string }>(`select id, phone_e164 from leads where id = $1`, [
    t.leadIds[0],
  ]);
  const [tpl] = await db.query<{ id: string }>(
    `insert into message_templates (tenant_id, channel, name, language, body, variables)
     values ($1, 'whatsapp', 'missed_call_wa', 'en', 'Hi {{1}}, we tried calling you. Reply here or call us back.', '{name}')
     returning id`,
    [t.tenantId],
  );
  const [camp] = await db.query<{ id: string }>(
    `insert into campaigns (tenant_id, name, mission, purpose, agent_id, phone_number_id, status, missed_call_template_id)
     values ($1, 'Missed Call Camp', 'invite_visit', 'promotional', $2, $3, 'running', $4)
     returning id`,
    [t.tenantId, t.agentId, t.numberId, tpl!.id],
  );
  const [cl] = await db.query<{ id: string }>(
    `insert into campaign_leads (tenant_id, campaign_id, lead_id, state, attempts)
     values ($1, $2, $3, 'in_call', 1) returning id`,
    [t.tenantId, camp!.id, lead0!.id],
  );
  const [call] = await db.query<{ id: string }>(
    `insert into calls (tenant_id, direction, campaign_id, campaign_lead_id, lead_id, agent_id, agent_version_id, phone_number_id, telephony_account_id, mission, customer_phone, status, ended_at)
     values ($1, 'outbound', $2, $3, $4, $5, $6, $7, $8, 'invite_visit', $9, 'no_answer', $10)
     returning id`,
    [t.tenantId, camp!.id, cl!.id, lead0!.id, t.agentId, t.versionId, t.numberId, t.accountId, lead0!.phone_e164, t.deps.now()],
  );
  await db.query(`update campaign_leads set last_call_id = $2 where id = $1`, [cl!.id, call!.id]);

  await handleCallEnded(t.deps, call!.id, { customerTurns: 0, saidGoodbye: false });

  const [msg] = await db.query<{ id: string }>(
    `select id from messages where tenant_id = $1 and idempotency_key = $2`,
    [t.tenantId, `missed:${camp!.id}:${lead0!.id}`],
  );
  assert.ok(msg);

  await sendMessageJob(t.deps, t.tenantId, msg!.id, {
    fetchFn: async () => new Response(JSON.stringify({ messages: [{ id: 'wamid.missed.1' }] }), { status: 200 }),
  });

  const [chat] = await db.query<{ id: string; last_customer_at: Date }>(
    `select id, last_customer_at from chats where tenant_id = $1 and lead_id = $2`,
    [t.tenantId, lead0!.id],
  );
  assert.ok(chat);
  assert.ok(t.deps.now().getTime() - chat!.last_customer_at.getTime() > 24 * 3_600_000);
});

test('asking for a person in chat sets status=human, creates a hot_lead task, and silences the agent', async () => {
  const t = await setupChatTenant();
  const [lead] = await db.query<{ id: string; phone_e164: string }>(`select id, phone_e164 from leads where id = $1`, [
    t.leadIds[0],
  ]);

  await onWhatsAppMessage(t.deps, {
    tenantId: t.tenantId,
    from: lead!.phone_e164,
    text: 'I want to talk to a person please',
    providerMessageId: 'wamid.reqhuman.1',
    at: t.deps.now(),
  });
  const [chat] = await db.query<{ id: string }>(`select id from chats where tenant_id = $1 and lead_id = $2`, [
    t.tenantId,
    lead!.id,
  ]);

  let sent = 0;
  const mockFetch: typeof fetch = async () => {
    sent++;
    return new Response(JSON.stringify({ messages: [{ id: `wamid.rh.${sent}` }] }), { status: 200 });
  };

  await replyToChat(t.deps, chat!.id, { fetchFn: mockFetch });
  assert.equal(sent, 1);

  const [updated] = await db.query<{ status: string }>(`select status from chats where id = $1`, [chat!.id]);
  assert.equal(updated?.status, 'human');

  const tasks = await db.query<{ kind: string; urgent: boolean }>(
    `select kind, urgent from tasks where tenant_id = $1 and lead_id = $2`,
    [t.tenantId, lead!.id],
  );
  assert.equal(tasks.length, 1);
  assert.equal(tasks[0]?.kind, 'hot_lead');
  assert.equal(tasks[0]?.urgent, true);

  // Subsequent message while human owns the chat gets no agent reply
  await onWhatsAppMessage(t.deps, {
    tenantId: t.tenantId,
    from: lead!.phone_e164,
    text: 'Anyone there?',
    providerMessageId: 'wamid.reqhuman.2',
    at: new Date(t.deps.now().getTime() + 5000),
  });
  await replyToChat(t.deps, chat!.id, { fetchFn: mockFetch });
  assert.equal(sent, 1);
});

test('retryable WhatsApp error keeps credit charge without free-reply bug, avoids duplicate tasks, tool history stays clean, human replies are respected, and DND blocks missed-call template', async () => {
  const t = await setupChatTenant({ creditsPerChatReply: 3, withCalendar: true });
  const [lead0] = await db.query<{ id: string; phone_e164: string }>(`select id, phone_e164 from leads where id = $1`, [
    t.leadIds[0],
  ]);
  const [lead1] = await db.query<{ id: string; phone_e164: string }>(`select id, phone_e164 from leads where id = $1`, [
    t.leadIds[1],
  ]);

  // 1) Retryable failure on sendWhatsAppText followed by retry still charges credits once (not refunded & skipped)
  await onWhatsAppMessage(t.deps, {
    tenantId: t.tenantId,
    from: lead0!.phone_e164,
    text: 'Can you connect me to a human?',
    providerMessageId: 'wamid.retry.1',
    at: t.deps.now(),
  });
  const [chat0] = await db.query<{ id: string }>(`select id from chats where tenant_id = $1 and lead_id = $2`, [
    t.tenantId,
    lead0!.id,
  ]);
  const [balBefore] = await db.query<{ left: number }>(`select (monthly_left + extra_left) as left from subscriptions where tenant_id = $1`, [
    t.tenantId,
  ]);

  let attempts = 0;
  await assert.rejects(
    () =>
      replyToChat(t.deps, chat0!.id, {
        fetchFn: async () => {
          attempts++;
          return new Response(JSON.stringify({ error: { message: 'Temporary failure' } }), { status: 500 });
        },
      }),
    /Temporary failure/,
  );
  await replyToChat(t.deps, chat0!.id, {
    fetchFn: async () => {
      attempts++;
      return new Response(JSON.stringify({ messages: [{ id: 'wamid.retry.ok' }] }), { status: 200 });
    },
  });
  assert.equal(attempts, 2);

  const [balAfter] = await db.query<{ left: number }>(`select (monthly_left + extra_left) as left from subscriptions where tenant_id = $1`, [
    t.tenantId,
  ]);
  assert.equal(balBefore!.left - balAfter!.left, 3, 'credits must still be deducted once after retry succeeds');

  const tasks = await db.query<{ id: string }>(`select id from tasks where tenant_id = $1 and lead_id = $2`, [
    t.tenantId,
    lead0!.id,
  ]);
  assert.equal(tasks.length, 1, 'retry must not create duplicate hot_lead tasks');

  // 2) While human has chat, person replies & media arrives; when given back to agent, old customer msgs & media are not re-answered
  await db.query(
    `insert into chat_messages (tenant_id, chat_id, role, text, created_at)
     values ($1, $2, 'customer', 'Old question before person answered', $3),
            ($1, $2, 'customer', '[media]', $4),
            ($1, $2, 'person', 'I have handled your request, anything else?', $5)`,
    [
      t.tenantId,
      chat0!.id,
      new Date(t.deps.now().getTime() + 1000),
      new Date(t.deps.now().getTime() + 2000),
      new Date(t.deps.now().getTime() + 3000),
    ],
  );
  await db.query(`update chats set status = 'agent' where id = $1`, [chat0!.id]);

  // No customer message after person's reply -> agent sends nothing
  let sentAfterGiveBack = 0;
  await replyToChat(t.deps, chat0!.id, {
    fetchFn: async () => {
      sentAfterGiveBack++;
      return new Response(JSON.stringify({ messages: [{ id: 'wamid.nope' }] }), { status: 200 });
    },
  });
  assert.equal(sentAfterGiveBack, 0);

  // Now customer asks a new question -> agent sees person's reply in history, and does NOT emit stale media notice
  await onWhatsAppMessage(t.deps, {
    tenantId: t.tenantId,
    from: lead0!.phone_e164,
    text: 'I want to book tomorrow 10 AM for 1 person',
    providerMessageId: 'wamid.afterperson.1',
    at: new Date(t.deps.now().getTime() + 4000),
  });
  t.deps.fake.llm.calls.length = 0;
  t.deps.fake.llm.replies.push(
    turnReply({
      parts: [{ text: 'Checking tomorrow.' }],
      tool: { name: 'find_slots', args: { calendar: 'main', day: '2026-12-15', part: 'morning', party: '1' } },
    }),
    turnReply({
      parts: [{ text: 'Holding 10 AM tomorrow. Please confirm.' }],
      tool: { name: 'book_slot', args: { calendar: 'main', starts_at: '2026-12-15T10:00:00+05:30', party: '1' } },
    }),
    turnReply({ parts: [{ text: 'Held 10 AM tomorrow for 1 person.' }] }),
  );
  let lastReply = '';
  await replyToChat(t.deps, chat0!.id, {
    fetchFn: async (_u, init) => {
      lastReply = (JSON.parse(String(init?.body ?? '{}')) as { text?: { body?: string } }).text?.body ?? '';
      return new Response(JSON.stringify({ messages: [{ id: 'wamid.afterperson.out' }] }), { status: 200 });
    },
  });
  assert.doesNotMatch(lastReply, /text messages only/i);
  const llmDump = JSON.stringify(t.deps.fake.llm.calls[0]);
  assert.ok(llmDump.includes('I have handled your request, anything else?'));

  // Stored history has clean user/assistant turns without "[tool result]" user messages or duplicated utterance
  const [savedChat] = await db.query<{ state: { history?: Array<{ role: string; content: string }> } }>(
    `select state from chats where id = $1`,
    [chat0!.id],
  );
  const hist = savedChat?.state.history ?? [];
  assert.ok(!hist.some((m) => m.role === 'user' && m.content.includes('[tool result]')));
  assert.equal(hist.filter((m) => m.role === 'user' && m.content.includes('tomorrow 10 AM')).length, 1);

  // 3) "cancel" alone in a chat does not trigger permanent DNC
  await onWhatsAppMessage(t.deps, {
    tenantId: t.tenantId,
    from: lead0!.phone_e164,
    text: 'cancel',
    providerMessageId: 'wamid.cancel.1',
    at: new Date(t.deps.now().getTime() + 8000),
  });
  const dncForLead0 = await db.query(`select 1 from dnc_registry where tenant_id = $1 and phone_e164 = $2`, [
    t.tenantId,
    lead0!.phone_e164,
  ]);
  assert.equal(dncForLead0.length, 0);

  // 4) Missed-call WhatsApp template is NOT queued for a DND-blocked lead without explicit consent
  await db.query(`update leads set dnd_status = 'blocked', consent_basis = 'digital_inquiry' where id = $1`, [lead1!.id]);
  const [tpl] = await db.query<{ id: string }>(
    `insert into message_templates (tenant_id, channel, name, language, body, variables)
     values ($1, 'whatsapp', 'missed_dnd', 'en', 'Hi {{1}}', '{name}') returning id`,
    [t.tenantId],
  );
  const [camp] = await db.query<{ id: string }>(
    `insert into campaigns (tenant_id, name, mission, purpose, agent_id, phone_number_id, status, missed_call_template_id)
     values ($1, 'Missed DND', 'invite_visit', 'promotional', $2, $3, 'running', $4) returning id`,
    [t.tenantId, t.agentId, t.numberId, tpl!.id],
  );
  const [cl] = await db.query<{ id: string }>(
    `insert into campaign_leads (tenant_id, campaign_id, lead_id, state, attempts)
     values ($1, $2, $3, 'in_call', 1) returning id`,
    [t.tenantId, camp!.id, lead1!.id],
  );
  const [call] = await db.query<{ id: string }>(
    `insert into calls (tenant_id, direction, campaign_id, campaign_lead_id, lead_id, agent_id, agent_version_id, phone_number_id, telephony_account_id, mission, customer_phone, status, ended_at)
     values ($1, 'outbound', $2, $3, $4, $5, $6, $7, $8, 'invite_visit', $9, 'no_answer', $10) returning id`,
    [t.tenantId, camp!.id, cl!.id, lead1!.id, t.agentId, t.versionId, t.numberId, t.accountId, lead1!.phone_e164, t.deps.now()],
  );
  await db.query(`update campaign_leads set last_call_id = $2 where id = $1`, [cl!.id, call!.id]);
  await handleCallEnded(t.deps, call!.id, { customerTurns: 0, saidGoodbye: false });
  const missedForDnd = await db.query(`select id from messages where tenant_id = $1 and lead_id = $2`, [
    t.tenantId,
    lead1!.id,
  ]);
  assert.equal(missedForDnd.length, 0);
});

test('when WhatsApp is busy the answer already made is sent again: no second model call, no second booking; after the last try it is paid back', async () => {
  const t = await setupChatTenant({ creditsPerChatReply: 3 });
  const [lead] = await db.query<{ id: string; phone_e164: string }>(`select id, phone_e164 from leads where id = $1`, [t.leadIds[0]]);
  const ask = (text: string, id: string) => onWhatsAppMessage(t.deps, { tenantId: t.tenantId, from: lead!.phone_e164, text, providerMessageId: id, at: t.deps.now() });
  const left = async () => (await db.query<{ n: number }>(`select (monthly_left + extra_left)::int as n from subscriptions where tenant_id = $1`, [t.tenantId]))[0]!.n;
  const down = (async () => new Response(JSON.stringify({ error: { message: 'busy' } }), { status: 503 })) as unknown as typeof fetch;
  const before = await left();

  await ask('what are your timings', 'wamid.outbox.1');
  const [chat] = await db.query<{ id: string }>(`select id from chats where tenant_id = $1 and lead_id = $2`, [t.tenantId, lead!.id]);
  t.deps.fake.llm.replies.push(turnReply({ parts: [{ text: 'We are open every evening.' }] }), turnReply({ parts: [{ text: 'A DIFFERENT ANSWER' }] }));
  await assert.rejects(replyToChat(t.deps, chat!.id, { fetchFn: down }));
  const calls = t.deps.fake.llm.calls.length;
  const sent: string[] = [];
  await replyToChat(t.deps, chat!.id, { fetchFn: (async (_u: string, i: RequestInit) => { sent.push(JSON.parse(String(i.body)).text.body); return new Response(JSON.stringify({ messages: [{ id: 'wamid.outbox.ok' }] }), { status: 200 }); }) as unknown as typeof fetch });
  assert.deepEqual(sent, ['We are open every evening.']);
  assert.equal(t.deps.fake.llm.calls.length, calls, 'the model is not asked twice');
  assert.equal(before - (await left()), 3);

  await ask('and on sundays', 'wamid.outbox.2');
  await assert.rejects(replyToChat(t.deps, chat!.id, { fetchFn: down }));
  await replyToChat(t.deps, chat!.id, { fetchFn: down, lastTry: true });
  assert.equal(before - (await left()), 3, 'an answer nobody received is not paid for');
});
