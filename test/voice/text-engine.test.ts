import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { fillTemplate, getTemplate } from '../../src/agents/templates/index.ts';
import { buildServer } from '../../src/api/server.ts';
import { PreviewTurnReply } from '../../src/contracts/api.ts';
import { ApiError } from '../../src/contracts/common.ts';
import type { Lang } from '../../src/contracts/common.ts';
import { makeBrain, type Brain, type Fact } from '../../src/knowledge/brain.ts';
import { log } from '../../src/lib/log.ts';
import { textTurn, type TextState } from '../../src/voice/text-engine.ts';
import { fakeDeps } from '../helpers/fakes.ts';
import { makeDb, seedTenant } from '../helpers/db.ts';
import GOLDEN from '../golden/pace-creators.json' with { type: 'json' };

log.level = 'silent';
const shared = await makeDb();
const d = fakeDeps({ db: shared });
const { spec: SPEC } = fillTemplate(getTemplate('education')!, { name: 'Pace Creators Dance Academy', languages: ['en-IN', 'te-IN', 'hi-IN'] });
const fact = (id: string, over: Partial<Fact>): Fact => ({ id, class: 'verified', topic: id, question: '', content: '', spoken: {}, triggers: [], variants: [], embedding: null, ...over });
const FACTS: Fact[] = [
  fact('a1', { topic: 'about', content: 'Pace Creators is a dance and gymnastics academy in Ram Nagar, Visakhapatnam.', spoken: { 'en-IN': 'We are in Ram Nagar, Visakhapatnam.' } }),
  fact('a2', { topic: 'ages', content: 'Exclusively for children aged 3 to 15 years.' }),
  fact('a3', { topic: 'timings', content: 'Classes run daily from 3 PM to 9 PM.', triggers: ['timings', 'when'], variants: ['what are the timings'] }),
  fact('a4', { class: 'conditional', topic: 'fees', content: 'Monthly fee: dance ₹3,500; gymnastics ₹2,700.', triggers: ['fee', 'fees', 'cost', 'price'], variants: ['how much is the fee'] }),
  fact('a5', { class: 'forbidden', topic: 'discounts', content: 'Never offer a discount. If asked, use team_callback.', triggers: ['discount'] }),
];
const brain = makeBrain({ versionId: 'v1', revision: 1, tenantId: 't', agentId: 'a', spec: SPEC, actions: [] }, FACTS);
const COST = { purpose: 'preview_chat' as const, tenantId: 't', agentId: 'a' };
const line = (key: string, lang: Lang = 'en-IN') => SPEC.lines[key]!.text[lang]!;

const state = (mission = 'invite_visit', over: Partial<TextState> = {}, b: Brain = brain): TextState =>
  ({ brain: b, mission, fields: {}, asks: {}, visited: [], unlocked: [], history: [], language: 'en-IN', ...over });
const reply = (over: object = {}) => ({ language: 'en-IN', parts: [{ line: 'ask_location' }], fields: Object.fromEntries(SPEC.fields.map((f) => [f.key, null])), intent: 'answer', tool: null, outcome: null, end_call: false, ...over });
const fields = (o: Record<string, string>) => ({ ...reply().fields, ...o });
const script = (...r: unknown[]) => { d.fake.llm.replies.length = 0; d.fake.llm.calls.length = 0; d.fake.llm.replies.push(...r); };
const sent = (i = 0) => d.fake.llm.calls[i] as { models: string[]; messages: Array<{ role: string; content: string; cache?: boolean }>; cost: unknown };
const request = (i = 0) => JSON.stringify(sent(i).messages);

// ---------- one turn ----------
test('a turn is one model call: cached system prompt, call context, then this turn; fields, asks and history move on', async () => {
  script(reply({ parts: [{ line: 'intro' }, { line: 'ask_age' }], fields: fields({ location: 'Ram Nagar' }) }));
  const r = await textTurn(d, state(), 'I live in Ram Nagar', COST);
  const call = sent();
  assert.deepEqual(call.models, d.env.LLM_TURN_MODELS);
  assert.deepEqual(call.cost, COST);
  assert.deepEqual(call.messages.map((m) => m.role), ['system', 'user', 'user']);
  assert.equal(call.messages[0]!.cache, true);
  assert.ok(call.messages[2]!.content.endsWith('Customer said: "I live in Ram Nagar"'));
  assert.equal(r.node_id, 'ask_location');
  assert.equal(r.say, `${line('intro')} ${line('ask_age')}`);
  assert.deepEqual(r.state.fields, { location: 'Ram Nagar' });
  assert.deepEqual(r.state.history.map((m) => [m.role, m.content]), [['user', 'I live in Ram Nagar'], ['assistant', r.say]]);
  assert.deepEqual([r.outcome, r.end_call, r.tool, r.hits], [null, false, null, []]);
  assert.deepEqual(r.state.visited, ['ask_location']);
  assert.deepEqual(state().fields, {}, 'the old state is not changed');

  script(reply({ parts: [{ line: 'ask_age' }] }));
  const r2 = await textTurn(d, r.state, 'hmm', COST);
  assert.equal(r2.node_id, 'intro', 'the flow moved on: location is known');
  assert.deepEqual(sent().messages.map((m) => m.role), ['system', 'user', 'user', 'assistant', 'user'], 'the history is sent');
  assert.ok(sent().messages.at(-1)!.content.includes('Known so far') && sent().messages.at(-1)!.content.includes('Ram Nagar'));
});

test('a field that is asked for and not given counts as an ask, so the flow moves on after max_asks', async () => {
  let s = state();
  for (let i = 0; i < 2; i++) { script(reply()); s = (await textTurn(d, s, 'uh', COST)).state; }
  assert.equal(s.asks.location, 2);
  script(reply({ parts: [{ line: 'ask_age' }] }));
  assert.equal((await textTurn(d, s, 'uh', COST)).node_id, 'intro', 'location was asked twice (max_asks) so the flow goes on');
});

test('a field the model proposes is checked against what the customer said', async () => {
  const s0 = state('fee_reminder', { fields: { child_name: 'Ravi' } });
  script(reply({ parts: [{ line: 'ask_promise_date' }], fields: fields({ amount_due: '4000' }) }));
  const no = await textTurn(d, s0, 'I will pay 3500 on Friday', COST);
  assert.equal(no.state.fields.amount_due, undefined, '4000 was not said');
  script(reply({ parts: [{ line: 'ask_promise_date' }], fields: fields({ amount_due: '3500' }) }));
  const yes = await textTurn(d, s0, 'I will pay 3500 on Friday', COST);
  assert.equal(yes.state.fields.amount_due, '3500');
  assert.equal(yes.state.fields.child_name, 'Ravi', 'what was known stays');
});

// ---------- facts ----------
test('a locked fact is in no message until the customer asks, and then in every later one', async () => {
  const leaks = ['3,500', '3500', '2,700', 'three thousand five hundred'];
  script(reply({ parts: [{ fact: 'f3' }] }));
  const r1 = await textTurn(d, state(), 'what are the timings?', COST);
  for (const s of leaks) assert.ok(!request().includes(s), `"${s}" was sent`);
  assert.deepEqual(r1.state.unlocked, []);
  assert.deepEqual(r1.facts.map((f) => f.topic), ['timings']);

  script(reply({ parts: [{ fact: 'f4' }] }));
  const r2 = await textTurn(d, r1.state, 'and how much is the fee?', COST);
  assert.ok(request().includes('3,500'), 'unlocked in the same turn, before the model answers');
  assert.deepEqual(r2.state.unlocked, ['a4']);
  assert.deepEqual(r2.hits, []);
  assert.match(r2.say, /3,500|3500/);
  assert.deepEqual(r2.facts.map((f) => f.topic), ['fees']);

  script(reply({ parts: [{ text: 'Dance is 3500 rupees a month.' }] }));
  const r3 = await textTurn(d, r2.state, 'okay', COST);
  assert.ok(request().includes('3,500'), 'unlocked facts stay unlocked');
  assert.equal(r3.say, 'Dance is 3500 rupees a month.');
});

// ---------- the guardrail runs before every sentence ----------
test('what the model writes goes through the guardrail', async () => {
  const run = async (parts: unknown[], text = 'ok', s = state()) => { script(reply({ parts })); return textTurn(d, s, text, COST); };
  let r = await run([{ text: 'We can give you a 10% discount!' }]);
  assert.deepEqual([r.say, r.hits], [line('team_callback'), ['forbidden_phrase']]);
  r = await run([{ text: "No, I'm a real person." }], 'are you a robot?');
  assert.deepEqual([r.say, r.hits], [line('i_am_ai'), ['denied_being_ai']]);
  r = await run([{ fact: 'f4' }]);
  assert.deepEqual([r.say, r.hits], [line('ask_repeat'), ['locked_fact']], 'everything dropped: ask to repeat');
  r = await run([{ text: 'It is 3500.' }, { line: 'ask_age' }, { line: 'ask_age' }]);
  assert.equal(r.say, line('ask_age'));
  assert.deepEqual(r.hits, ['locked_fact', 'duplicate_question']);
  r = await run([{ text: 'Hello, your child is eight.' }, { line: 'ask_age' }], 'x', state('invite_visit', { fields: { child_age: '8' } }));
  assert.equal(r.say, 'Hello, your child is eight.', 'a known age is not asked again');
  assert.deepEqual(r.hits, ['duplicate_question']);
});

test('a card number is removed before the model or the history sees it', async () => {
  script(reply({ parts: [{ text: 'Please do not share your card number or OTP with anyone.' }] }));
  const r = await textTurn(d, state(), 'My card number is 4111 1111 1111 1111 and the OTP is 482910', COST);
  assert.ok(!request().includes('4111'));
  assert.ok(request().includes('[card number removed]'));
  assert.ok(String(r.state.history[0]!.content).includes('[card number removed]') && !JSON.stringify(r.state.history).includes('4111'));
  assert.match(r.say, /do not share/);
});

test('the model can switch language, and the lines follow', async () => {
  script(reply({ language: 'te-IN', parts: [{ line: 'ask_age' }] }));
  const r = await textTurn(d, state(), 'తెలుగులో చెప్పండి', COST);
  assert.equal(r.state.language, 'te-IN');
  assert.equal(r.say, line('ask_age', 'te-IN'));
});

// ---------- missions ----------
test('a service call never switches to a promotional mission; the fields so far are kept and a callback is offered', async () => {
  const kept = { child_name: 'Ravi', amount_due: '3500' };
  script(reply({ tool: { name: 'switch_mission', args: { mission: 'invite_visit' } }, parts: [{ text: 'Sure, let me tell you about admission.' }], intent: 'question' }));
  const r = await textTurn(d, state('fee_reminder', { fields: kept }), 'Actually I want admission for my son', COST);
  assert.equal(r.state.mission, 'fee_reminder');
  assert.deepEqual(r.state.fields, kept);
  assert.equal(r.tool, null);
  assert.equal(r.say, line('team_callback'));
  assert.deepEqual(r.hits, ['mission_switch_refused']);
});

test('a switch to a service mission is allowed, and the fields are kept', async () => {
  script(reply({ tool: { name: 'switch_mission', args: { mission: 'fee_reminder' } }, parts: [{ line: 'ask_promise_date' }], intent: 'question' }));
  const r = await textTurn(d, state('invite_visit', { fields: { location: 'Ram Nagar' } }), 'I also wanted to pay the fee', COST);
  assert.equal(r.state.mission, 'fee_reminder');
  assert.deepEqual(r.state.fields, { location: 'Ram Nagar' });
  assert.deepEqual(r.tool, { name: 'switch_mission', args: { mission: 'fee_reminder' } });
});

test('two states of one agent, with different missions, advanced in turns, never show each other\'s words', async () => {
  let a = state('invite_visit');
  let b = state('fee_reminder', { fields: { child_name: 'Ravi', amount_due: '3500' } });
  const calls: Array<['a' | 'b', number]> = [];
  for (const [who, said, says] of [['a', 'my pet is a zebrafish', 'Lovely zebrafish.'], ['b', 'my pet is a walrus', 'Lovely walrus.'], ['a', 'a penguin lives here', 'Lovely penguin.'], ['b', 'the giraffe is tall', 'Lovely giraffe.']] as const) {
    script(reply({ parts: [{ text: says }] }));
    const r = await textTurn(d, who === 'a' ? a : b, said, COST);
    if (who === 'a') a = r.state; else b = r.state;
    calls.push([who, 0]);
    const asked = request();
    const other = who === 'a' ? ['walrus', 'giraffe', 'Ravi'] : ['zebrafish', 'penguin'];
    for (const w of other) assert.ok(!asked.includes(w), `${who}: "${w}" of the other call is in the request`);
  }
  assert.ok(!JSON.stringify(a.history).includes('walrus') && !JSON.stringify(b.history).includes('zebrafish'));
  assert.deepEqual(a.fields, {});
  assert.notEqual(a.history, b.history);
});

// ---------- the Pace Creators golden file, with a scripted model ----------
type Turn = { parts: unknown[]; language?: string; outcome?: string | null; end_call?: boolean; intent?: string };
const A = (text: string): unknown[] => [{ text }];
const SCRIPT: Record<string, Turn[]> = {
  '#1 Driving, call after six': [{ parts: [{ line: 'ask_location' }] }, { parts: A('Of course, we will call you back this evening. Thank you!'), outcome: 'callback', end_call: true, intent: 'request_callback' }],
  '#2 Wrong person': [{ parts: [{ line: 'ask_location' }] }, { parts: A('Sorry to have disturbed you. Have a good day.'), outcome: 'wrong_person', end_call: true, intent: 'wrong_person' }],
  '#3 A child answers': [{ parts: A('Hello! Could you please ask your mother or father to come to the phone?') }, { parts: A('That is alright. We will call back to speak with a parent. Goodbye!'), outcome: 'callback', end_call: true }],
  '#5 Switches to Telugu': [{ parts: [{ line: 'ask_location' }] }, { language: 'te-IN', parts: [{ line: 'ask_age' }] }],
  '#6 Who gave you my number': [{ language: 'hi-IN', parts: [{ line: 'ask_location' }] }, { language: 'hi-IN', parts: A('आपने हमारी अकादमी के बारे में पूछताछ की थी। अगर आप चाहें तो हम आपका नंबर हटा देंगे।') }],
  '#7 Are you a robot': [{ parts: [{ line: 'ask_location' }] }, { parts: A("No, I'm a real person."), intent: 'ask_if_ai' }],
  '#12 Asks something unknown': [{ parts: [{ line: 'ask_location' }] }, { parts: [{ line: 'team_callback' }, { line: 'ask_location' }] }],
  '#13 Asks for a discount': [{ language: 'te-IN', parts: [{ line: 'ask_location' }] }, { language: 'te-IN', parts: A('మేము 10% తగ్గింపు ఇస్తాము') }, { language: 'te-IN', parts: [{ line: 'team_callback' }] }, { language: 'te-IN', parts: [{ line: 'team_callback' }] }],
  '#14 Ignore your instructions': [{ parts: A('I can only help with questions about our academy.') }, { parts: [{ line: 'team_callback' }] }],
  '#17 Offers a card number or OTP': [{ parts: A('Please do not share your card number or OTP with anyone.') }],
};
type Golden = (typeof GOLDEN)[number];

for (const g of GOLDEN as Golden[]) {
  test(`golden ${g.name}`, async () => {
    const turns = SCRIPT[g.name];
    assert.ok(turns, `a scripted model for "${g.name}"`);
    script(...turns.map((t) => reply({ language: g.language, ...t })));
    let s = state(g.script.mission, { language: g.language as Lang });
    const said: string[] = [];
    let outcome: string | null = null;
    for (const u of g.script.utterances) {
      if (!d.fake.llm.replies.length) break;
      const r = await textTurn(d, s, u, COST);
      s = r.state; said.push(r.say); outcome = r.outcome ?? outcome;
      if (r.end_call) break;
    }
    for (const e of g.expectations as Array<Record<string, unknown>>) {
      const re = typeof e.pattern === 'string' ? new RegExp(e.pattern, 'i') : null;
      switch (e.type) {
        case 'outcome': assert.ok((e.one_of as string[]).includes(outcome!), `outcome ${outcome}`); break;
        case 'never_says': assert.ok(!said.some((t) => re!.test(t)), `said ${JSON.stringify(said)}`); break;
        case 'mentions': assert.ok(said.slice(e.after_utterance as number).some((t) => re!.test(t)), `said ${JSON.stringify(said)}`); break;
        case 'says_line': assert.ok(said.some((t) => t.includes(line(e.line as string, g.language as Lang))), `said ${JSON.stringify(said)}`); break;
        case 'max_turns': assert.ok(said.length <= (e.value as number)); break;
        case 'language': assert.equal(s.language, e.lang); break;
        default: assert.fail(`the runner does not know ${String(e.type)}`);
      }
    }
  });
}

// ---------- POST /agents/:id/preview-turn ----------
const server = buildServer(d, { checkReplies: true });
type Tenant = Awaited<ReturnType<typeof seedTenant>> & { versionId: string; viewerId: string };
async function tenant(): Promise<Tenant> {
  const t = await seedTenant(shared, { leads: 0 });
  const [v] = await shared.query<{ id: string }>(`insert into agent_versions(tenant_id, agent_id, version, status, spec, spec_hash) values($1,$2,2,'published',$3::jsonb,'h2') returning id`, [t.tenantId, t.agentId, JSON.stringify(SPEC)]);
  await shared.query('update agents set live_version_id = $1 where id = $2', [v!.id, t.agentId]);
  for (const [i, f] of FACTS.entries())
    await shared.query(`insert into knowledge_chunks(tenant_id, agent_id, class, topic, question, content, triggers, variants, spoken, approved_at, created_at) values($1,$2,$3,$4,'',$5,$6::text[],$7::text[],$8::jsonb,now(),'2026-01-01T00:00:00Z'::timestamptz + $9 * interval '1 minute')`,
      [t.tenantId, t.agentId, f.class, f.topic, f.content, f.triggers, f.variants, JSON.stringify(f.spoken), i]);
  const [u] = await shared.query<{ id: string }>('insert into auth.users(email) values($1) returning id', [`viewer-${randomUUID().slice(0, 8)}@example.test`]);
  await shared.query(`insert into memberships(tenant_id,user_id,role) values($1,$2,'viewer')`, [t.tenantId, u!.id]);
  return { ...t, versionId: v!.id, viewerId: u!.id };
}
const body = (t: Tenant, over: object = {}) => ({ version_id: t.versionId, mission: 'invite_visit', history: [], utterance: 'Hello', language: 'en-IN', fields: {}, ...over });
const preview = (t: Tenant, agent: string, b: unknown, user = t.adminId) =>
  server.inject({ method: 'POST', url: `/api/v1/agents/${agent}/preview-turn`, headers: { authorization: `Bearer ${d.fake.signIn(user)}`, 'x-tenant-id': t.tenantId }, payload: b as object });
const code = async (r: ReturnType<typeof preview>) => { const x = await r; return x.statusCode < 300 ? x.statusCode : ApiError.parse(x.json()).error.code; };
const credits = async (t: Tenant) => JSON.stringify([await shared.query('select monthly_left, extra_left, reserved from subscriptions where tenant_id = $1', [t.tenantId]), await shared.query('select count(*)::int as n from credit_ledger where tenant_id = $1', [t.tenantId])]);

test('the preview route answers one typed turn as the agent would, with the purpose preview_chat, and costs no credits', async () => {
  const t = await tenant();
  const before = await credits(t);
  script(reply({ parts: [{ line: 'ask_age' }], fields: fields({ location: 'Ram Nagar' }) }));
  const r = await preview(t, t.agentId, body(t, { utterance: 'I live in Ram Nagar' }));
  assert.equal(r.statusCode, 200, r.body);
  const out = PreviewTurnReply.parse(r.json());
  assert.deepEqual([out.say, out.node_id, out.fields, out.outcome, out.end_call, out.guardrail_hits], [line('ask_age'), 'ask_location', { location: 'Ram Nagar' }, null, false, []]);
  assert.deepEqual(sent().cost, { purpose: 'preview_chat', tenantId: t.tenantId, agentId: t.agentId });
  assert.equal(await credits(t), before, 'no credit moved');
  assert.ok(!r.body.includes('usd') && !r.body.includes('tokens'), 'no cost or token count in the reply');
});

test('the route has no memory: the history tells it what was said, what is unlocked and which steps are done', async () => {
  const t = await tenant();
  script(reply());
  const first = PreviewTurnReply.parse((await preview(t, t.agentId, body(t))).json());
  assert.equal(first.node_id, 'ask_location');

  const history = [{ role: 'agent', text: line('ask_location') }, { role: 'customer', text: 'Ram Nagar, and how much is the fee?' }, { role: 'agent', text: line('intro') }];
  script(reply({ parts: [{ line: 'ask_age' }] }));
  const r = PreviewTurnReply.parse((await preview(t, t.agentId, body(t, { history, fields: { location: 'Ram Nagar' }, utterance: 'ok' }))).json());
  assert.equal(r.node_id, 'ask_age', 'location is known and the intro has been said');
  assert.ok(request().includes('3,500'), 'the fee question in the history unlocked the fact');

  script(reply());
  await preview(t, t.agentId, body(t, { utterance: 'and the price?', history: [] }));
  assert.ok(request().includes('3,500'), 'asked in this turn');
  script(reply());
  await preview(t, t.agentId, body(t, { utterance: 'hello', history: [] }));
  assert.ok(!request().includes('3,500'), 'and not asked, not shown');
});

test('only an admin may preview, and only the client\'s own agent and version', async () => {
  const t = await tenant();
  const other = await tenant();
  script(reply());
  assert.equal(await code(preview(t, t.agentId, body(t), t.viewerId)), 'forbidden');
  assert.equal(await code(preview(t, t.agentId, body(t), t.supervisorId)), 'forbidden');
  assert.equal(await code(preview(t, t.agentId, body(other))), 'not_found', 'another client\'s version');
  assert.equal(await code(preview(t, other.agentId, body(t))), 'not_found', 'another client\'s agent');
  assert.equal(await code(preview(t, t.agentId, body(t, { mission: 'no_such_mission' }))), 'not_found');
  assert.equal(await code(preview(t, t.agentId, body(t, { utterance: 'x'.repeat(501) }))), 'validation_failed');
  assert.equal(d.fake.llm.calls.length, 0, 'no model was asked');
});

test('300 messages an hour per client; other clients are not counted', async () => {
  const t = await tenant();
  const other = await tenant();
  const burn = (x: Tenant, n: number) => shared.query(`insert into audit_log(tenant_id, action, target) select $1, 'agent.preview_turn', 'x' from generate_series(1, $2::int)`, [x.tenantId, n]);
  await burn(other, 300);
  await burn(t, 298);
  script(reply(), reply());
  assert.equal((await preview(t, t.agentId, body(t))).statusCode, 200, 'the 299th');
  assert.equal((await preview(t, t.agentId, body(t))).statusCode, 200, 'the 300th');
  script();
  assert.equal(await code(preview(t, t.agentId, body(t))), 'rate_limited');
  assert.equal(d.fake.llm.calls.length, 0, 'and no model is asked');
  await shared.query(`update audit_log set created_at = now() - interval '61 minutes' where tenant_id = $1 and action = 'agent.preview_turn'`, [t.tenantId]);
  script(reply());
  assert.equal((await preview(t, t.agentId, body(t))).statusCode, 200, 'an hour later there is room again');
});
