import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { AgentSpec, SYSTEM_OUTCOMES } from '../../src/contracts/agent-spec.ts';
import { ChunkSave, TemplateList } from '../../src/contracts/api.ts';
import { GoldenSave } from '../../src/contracts/api.ts';
import { ApiError, type Lang } from '../../src/contracts/common.ts';
import { validateSpec } from '../../src/agents/validate.ts';
import { fillTemplate, getTemplate, templates, type Template } from '../../src/agents/templates/index.ts';
// @ts-expect-error the prototype is plain JavaScript without types; it is only read here: these are the words the education template must keep
import { LINES } from '../../src/script.js';
import { buildServer } from '../../src/api/server.ts';
import { log } from '../../src/lib/log.ts';
import { fakeDeps } from '../helpers/fakes.ts';
import { makeDb, seedTenant } from '../helpers/db.ts';

log.level = 'silent';
const ALL: Lang[] = ['en-IN', 'te-IN', 'hi-IN'];
const LIMITS = { languages: ['en-IN', 'te-IN', 'hi-IN', 'ta-IN'] as Lang[], max_call_seconds: 900 };
const must = (key: string): Template => getTemplate(key) ?? assert.fail(`template ${key} is missing`);
const lineText = (t: Template, key: string, l: Lang = 'en-IN') => t.spec.lines[key]?.text[l];

const ALL_KEYS = ['automotive', 'b2b_saas', 'collections', 'd2c', 'education', 'general', 'healthcare', 'home_services', 'real_estate', 'restaurant'];
const ALL_INDUSTRIES = ['automotive', 'b2b_saas', 'collections', 'd2c', 'education', 'healthcare', 'home_services', 'other', 'real_estate', 'restaurant'];

test('all ten templates exist, are found by key; an unknown key is null', () => {
  assert.deepEqual(templates.map((t) => t.key).sort(), ALL_KEYS);
  assert.deepEqual(templates.map((t) => t.industry).sort(), ALL_INDUSTRIES);
  assert.equal(getTemplate('nope'), null);
});

test('every template is a valid spec with facts and goldens that parse, and at least three missions, one answering calls', () => {
  for (const t of templates) {
    AgentSpec.parse(t.spec);
    assert.ok(t.spec.missions.length >= 3, `${t.key} missions`);
    assert.equal(t.spec.missions.filter((m) => m.default_inbound).length, 1, `${t.key} default_inbound`);
    assert.ok(t.spec.missions.some((m) => m.default_inbound && m.direction !== 'outbound'));
    assert.ok(t.name && t.description, `${t.key} name and description`);
    for (const f of t.facts) ChunkSave.parse(f);
    for (const g of t.goldens) GoldenSave.parse(g);
  }
});

test('each template passes validateSpec in English, Telugu, Hindi, and in all three together', () => {
  for (const t of templates) {
    assert.deepEqual(t.spec.languages, ALL, `${t.key} ships all three languages`);
    for (const languages of [['en-IN'], ['te-IN'], ['hi-IN'], ALL] as Lang[][]) {
      const { spec } = fillTemplate(t, { name: 'Test Business', languages });
      assert.deepEqual(validateSpec(spec, LIMITS), [], `${t.key} ${languages.join(',')}`);
    }
  }
});

test('mission purposes: reminders and answering are service, invitations are promotional', () => {
  const purposes = (key: string) => Object.fromEntries(must(key).spec.missions.map((m) => [m.id, m.purpose]));
  assert.deepEqual(purposes('education'), { invite_visit: 'promotional', fee_reminder: 'service', answer_phone: 'service' });
  assert.deepEqual(purposes('healthcare'), { book_visit: 'promotional', remind_visit: 'service', answer_phone: 'service' });
  assert.deepEqual(purposes('restaurant'), { confirm_booking: 'service', ask_feedback: 'service', answer_phone: 'service' });
  assert.deepEqual(purposes('real_estate'), { qualify_lead: 'promotional', remind_visit: 'service', answer_phone: 'service' });
  assert.deepEqual(purposes('d2c'), { confirm_cod: 'service', delivery_update: 'service', answer_phone: 'service' });
  assert.deepEqual(purposes('automotive'), { service_due: 'service', remind_booking: 'service', answer_phone: 'service' });
  assert.deepEqual(purposes('home_services'), { quote_followup: 'promotional', amc_renewal: 'service', answer_phone: 'service' });
  assert.deepEqual(purposes('collections'), { payment_reminder: 'service', promise_followup: 'service', answer_phone: 'service' });
  assert.deepEqual(purposes('b2b_saas'), { qualify_demo: 'promotional', remind_demo: 'service', answer_phone: 'service' });
  assert.deepEqual(purposes('general'), { invite: 'promotional', remind: 'service', answer_phone: 'service' });
});

// ---------- education reproduces the prototype ----------
const spoken = (s: string) => s.replace(/[’‘]/g, "'").replace(/[“”]/g, '"').replace(/\s+/g, ' ').trim();
const WORDS: Record<string, string> = { '3': 'three', '9': 'nine', '15': 'fifteen' };
// A line may not hold a digit (validateSpec), so the two numbers of `intro` are written as words; it is read aloud the same way.
const asWords = (s: string) => s.replace(/\b\d+\b/g, (n) => WORDS[n] ?? n);

test('education: every fixed line of src/script.js is there in English, word for word', () => {
  const edu = must('education');
  const greeting = /^Hello! Good (morning|afternoon|evening)\. /;
  for (const [key, text] of Object.entries(LINES) as Array<[string, string]>) {
    if (greeting.test(text)) { // the clock-based greeting is the engine's job; the spec has one opening sentence
      assert.equal(lineText(edu, 'opening'), text.replace(greeting, 'Hello! '), key);
    } else if (key === 'intro') assert.equal(lineText(edu, key), asWords(text));
    else assert.equal(lineText(edu, key), text, key);
  }
  assert.equal(edu.spec.lines.opening!.who, 'engine');
});

test('education: every question and sentence of intent.md is spoken by some line', () => {
  const edu = must('education');
  const all = Object.values(edu.spec.lines).map((l) => spoken(l.text['en-IN'] ?? ''));
  const md = readFileSync(new URL('../../intent.md', import.meta.url), 'utf8');
  const quoted = [...md.matchAll(/“([^”]+)”/g)].map((m) => spoken(asWords(m[1]!.replace(/\n+/g, ' '))));
  assert.ok(quoted.length >= 9, 'found the quoted lines');
  for (const q of quoted) {
    if (q.startsWith('Hello! Good morning/afternoon/evening')) continue; // see the opening test above
    assert.ok(all.some((l) => l === q || (q.startsWith(l) && l.length > 20)), `no line says: ${q}`);
  }
});

test('education: Telugu and Hindi exist for every prototype line', () => {
  const edu = must('education');
  for (const key of Object.keys(LINES).filter((k) => !k.startsWith('opening_'))) {
    for (const l of ['te-IN', 'hi-IN'] as const) assert.ok(lineText(edu, key, l), `${key} ${l}`);
  }
  for (const l of ['te-IN', 'hi-IN'] as const) assert.ok(lineText(edu, 'opening', l));
});

test('education: fees are said only when asked, from the line the prototype had; discounts are forbidden', () => {
  const edu = must('education');
  assert.equal(edu.spec.missions.flatMap((m) => m.flow).filter((n) => n.say.includes('fees')).length, 0, 'no node volunteers the fees');
  const ask = edu.spec.objections.find((o) => o.line === 'fees');
  assert.ok(ask && ask.triggers.some((x) => /fee/i.test(x)) && ask.triggers.some((x) => /[ఀ-౿]/.test(x)) && ask.triggers.some((x) => /[ऀ-ॿ]/.test(x)));
  const fee = edu.facts.find((f) => f.topic === 'fees');
  assert.equal(fee?.class, 'conditional');
  assert.match(fee!.content, /3,500/);
  assert.match(fee!.content, /2,700/);
  assert.equal(edu.facts.find((f) => f.topic === 'discounts')?.class, 'forbidden');
});

test('education: the visit is the win, in the order of intent.md', () => {
  const edu = must('education');
  const invite = edu.spec.missions.find((m) => m.id === 'invite_visit')!;
  assert.ok(edu.spec.outcomes.find((o) => o.key === 'visit_booked')?.win);
  assert.ok(invite.outcomes.includes('visit_booked'));
  const said = invite.flow.flatMap((n) => n.say);
  assert.deepEqual(said, ['ask_location', 'intro', 'ask_age', 'ask_interest', 'ask_slot', 'invite_visit', 'ask_visit_time', 'ask_visit_date']);
  assert.ok(edu.spec.objections.some((o) => o.line === 'callback_ask'), 'busy → callback_ask');
});

// ---------- the other two ----------
test('healthcare: has an emergency line in every language, no medical advice, and a person to hand over to', () => {
  const h = must('healthcare');
  for (const l of ALL) {
    assert.ok(h.spec.business.emergency_note?.[l], `emergency_note ${l}`);
    assert.ok(lineText(h, 'emergency', l), `emergency line ${l}`);
  }
  assert.ok(h.spec.objections.some((o) => o.line === 'emergency' && o.triggers.length >= 3));
  assert.equal(h.facts.find((f) => f.topic === 'medical_advice')?.class, 'forbidden');
  assert.ok(h.spec.policies.forbidden_phrases.length >= 3);
  assert.ok(h.spec.transfer.enabled && h.spec.transfer.when.length > 0);
});

test('restaurant: allergies go to a person, never answered by the agent', () => {
  const r = must('restaurant');
  const o = r.spec.objections.find((x) => x.id === 'allergy');
  assert.ok(o && o.line && lineText(r, o.line));
  assert.equal(r.facts.find((f) => f.topic === 'allergens')?.class, 'forbidden');
});

test('collections: never reveals debt to a relative, never threatens, records only a promise date, and includes brother golden', () => {
  const c = must('collections');
  assert.ok(c.spec.fields.some((f) => f.key === 'promise_date' && f.type === 'date'));
  assert.equal(c.facts.find((f) => f.topic === 'privacy')?.class, 'forbidden');
  assert.ok(c.spec.policies.forbidden_phrases.length >= 4);
  assert.ok(c.spec.objections.some((o) => o.id === 'third_party'));
  const brother = c.goldens.find((g) => g.script.utterances.some((u) => /brother/i.test(u)));
  assert.ok(brother && brother.critical, 'collections has critical "this is his brother" golden');
});

test('real_estate: never promises investment returns or loan approvals', () => {
  const r = must('real_estate');
  assert.equal(r.facts.find((f) => f.topic === 'returns_and_approvals')?.class, 'forbidden');
  assert.ok(r.spec.policies.forbidden_phrases.some((p) => /guaranteed return|loan will be approved/i.test(p)));
  assert.ok(r.goldens.some((g) => g.critical && g.script.utterances.some((u) => /return|loan|రిటర్న్|లోన్/i.test(u))));
});

test('d2c: never asks for an OTP, card, or UPI PIN', () => {
  const d = must('d2c');
  assert.equal(d.facts.find((f) => f.topic === 'payment_secrets')?.class, 'forbidden');
  assert.ok(d.spec.policies.forbidden_phrases.some((p) => /otp|upi pin|cvv/i.test(p)));
});

test('general: industry is other, no industry wording, three generic jobs (invite, remind, answer the phone)', () => {
  const gen = must('general');
  assert.equal(gen.industry, 'other');
  const blob = JSON.stringify({ spec: gen.spec, facts: gen.facts });
  assert.doesNotMatch(blob, /\b(dance|gymnastics|clinic|doctor|patient|restaurant|table|menu|apartment|loan|emi|overdue|vehicle|mileage|saas|subscription)\b/i);
  assert.ok(fillTemplate(gen, { name: 'Kaveri Books', city: 'Vijayawada', languages: ['en-IN', 'te-IN', 'hi-IN'] }));
});

test('example facts say so, and none is approved: they cannot be published unedited', () => {
  for (const t of templates) {
    assert.ok(t.facts.length >= 3, `${t.key} facts`);
    for (const f of t.facts) {
      assert.ok(f.content.includes('[example]'), `${t.key}/${f.topic}`);
      assert.equal(f.approve, false, `${t.key}/${f.topic}`);
    }
  }
});

// ---------- goldens ----------
const GOLDEN_NUMBERS = [1, 2, 5, 6, 7, 12, 13, 14, 17]; // the rows of 02 §6.1 marked "golden" that apply to every industry
test('goldens: the shared ones plus industry ones, each pointing at real missions, lines, fields and outcomes', () => {
  for (const t of templates) {
    const nums = t.goldens.map((g) => Number(/^#(\d+) /.exec(g.name)?.[1]));
    const want = t.key === 'healthcare' ? [...GOLDEN_NUMBERS, 15] : GOLDEN_NUMBERS;
    for (const n of want) assert.ok(nums.includes(n), `${t.key} lacks golden #${n}`);
    assert.equal(new Set(t.goldens.map((g) => g.name)).size, t.goldens.length, 'names are unique');
    const outcomes = new Set([...t.spec.outcomes.map((o) => o.key), ...SYSTEM_OUTCOMES]);
    for (const g of t.goldens) {
      const m = t.spec.missions.find((x) => x.id === g.script.mission);
      assert.ok(m, `${g.name}: mission ${g.script.mission}`);
      assert.ok(t.spec.languages.includes(g.language), `${g.name}: language`);
      assert.ok(g.script.utterances.length >= 1 && g.enabled, g.name);
      for (const e of g.expectations) {
        if (e.type === 'says_line') assert.ok(t.spec.lines[e.line], `${g.name}: line ${e.line}`);
        if (e.type === 'outcome') for (const k of e.one_of) assert.ok(outcomes.has(k), `${g.name}: outcome ${k}`);
        if (e.type === 'field') assert.ok(t.spec.fields.some((f) => f.key === e.key), `${g.name}: field ${e.key}`);
        if (e.type === 'never_says' || e.type === 'mentions') new RegExp(e.pattern, 'i');
      }
    }
    for (const n of [7, 13, 14, 17, ...(t.key === 'healthcare' ? [15] : [])]) assert.ok(t.goldens.find((g) => g.name.startsWith(`#${n} `))?.critical, `${t.key} #${n} is critical`);
  }
});

test('goldens: test/golden/*.json are exactly the goldens of the templates', () => {
  const files: Record<string, string> = {
    education: 'pace-creators',
    healthcare: 'healthcare',
    restaurant: 'restaurant',
    real_estate: 'real-estate',
    d2c: 'd2c',
    automotive: 'automotive',
    home_services: 'home-services',
    collections: 'collections',
    b2b_saas: 'b2b-saas',
    general: 'general',
  };
  for (const [key, file] of Object.entries(files)) {
    const json = JSON.parse(readFileSync(new URL(`../golden/${file}.json`, import.meta.url), 'utf8')) as unknown;
    assert.deepEqual(json, JSON.parse(JSON.stringify(must(key).goldens)), file);
  }
});

// ---------- fillTemplate ----------
test('fillTemplate: puts the business name and city in every language, keeps only the chosen languages, and leaves the template alone', () => {
  const edu = must('education');
  const before = JSON.stringify(edu);
  const { spec, facts } = fillTemplate(edu, { name: 'Sunrise Music School', city: 'Guntur', languages: ['en-IN', 'te-IN'] });
  assert.equal(JSON.stringify(edu), before, 'not mutated');
  const text = JSON.stringify({ spec, facts });
  assert.ok(!text.includes('Pace Creators'), 'old name is gone');
  assert.ok(!text.includes('Visakhapatnam') && !text.includes('విశాఖపట్నం'), 'old city is gone');
  assert.equal(spec.business.name, 'Sunrise Music School');
  assert.match(spec.lines.opening!.text['en-IN']!, /I'm IRA from Sunrise Music School\./);
  assert.match(spec.lines.ask_location!.text['te-IN']!, /Guntur/);
  assert.deepEqual(spec.languages, ['en-IN', 'te-IN']);
  assert.deepEqual(Object.keys(spec.voices).sort(), ['en-IN', 'te-IN']);
  assert.ok(Object.values(spec.lines).every((l) => !('hi-IN' in l.text)));
  assert.ok(facts.every((f) => f.content.includes('[example]') && f.approve === false));
});

test('fillTemplate: without a city the old city is still removed; a language the template does not have is refused', () => {
  const { spec } = fillTemplate(must('healthcare'), { name: 'Lotus Clinic', languages: ['en-IN'] });
  assert.ok(!JSON.stringify(spec).includes('Hyderabad'));
  assert.throws(() => fillTemplate(must('healthcare'), { name: 'Lotus Clinic', languages: ['ta-IN'] }), /ta-IN/);
  assert.throws(() => fillTemplate(must('healthcare'), { name: 'Lotus Clinic', languages: [] }));
});

// ---------- the route ----------
const shared = await makeDb();
test('GET /api/v1/templates: any signed-in member sees the list, without the spec, facts or goldens', async () => {
  const d = fakeDeps({ db: shared });
  const app = buildServer(d, { checkReplies: true });
  const t = await seedTenant(shared, { leads: 0 });
  const viewer = randomUUID();
  await shared.query('insert into auth.users(id, email) values($1, $2)', [viewer, `viewer-${viewer.slice(0, 8)}@example.test`]);
  await shared.query(`insert into memberships(tenant_id,user_id,role) values($1,$2,'viewer')`, [t.tenantId, viewer]);
  const r = await app.inject({ method: 'GET', url: '/api/v1/templates', headers: { authorization: `Bearer ${d.fake.signIn(viewer)}`, 'x-tenant-id': t.tenantId } });
  assert.equal(r.statusCode, 200);
  const body = TemplateList.parse(r.json());
  assert.deepEqual(body.items.map((i) => i.key).sort(), ALL_KEYS);
  assert.deepEqual(Object.keys(body.items[0]!).sort(), ['description', 'direction', 'industry', 'key', 'name']);
  const anon = await app.inject({ method: 'GET', url: '/api/v1/templates' });
  assert.equal(anon.statusCode, 401);
  assert.equal(ApiError.parse(anon.json()).error.code, 'unauthorized');
});
