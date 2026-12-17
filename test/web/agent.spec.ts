import { randomUUID } from 'node:crypto';
import { test, expect, type Page } from '@playwright/test';
import { AgentSpec } from '../../src/contracts/agent-spec.ts';
import { AgentCreate, AgentDetail, AgentList, AgentPatch, DraftHelp, DraftHelpReply, DraftSave, PreviewTurn, PreviewTurnReply, PublishResult, RollbackBody, TemplateList, VersionList, WebCallCreate, WebCallTicket } from '../../src/contracts/api.ts';
import { Created, Ok } from '../../src/contracts/common.ts';
import { fillTemplate, getTemplate, templates } from '../../src/agents/templates/index.ts';
import { validateSpec } from '../../src/agents/validate.ts';
import { specHash } from '../../src/agents/versions.ts';
import { boot, json, signIn, world } from './world.ts';

// The agent studio against a faked API. Specs, problems and hashes come from the real server modules; every body is checked against its contract; made-up people only.
type Spec = AgentSpec;
type Version = { id: string; version: number; status: 'draft' | 'published' | 'rolled_back'; source: string; spec: Spec; spec_hash: string; published_at: string | null; published_by_name: string | null; reason: string | null };
type FakeAgent = { id: string; name: string; direction: string; versions: Version[]; liveId: string | null };
type Fake = { agents: FakeAgent[]; facts: number; log: { method: string; path: string; body: unknown; key: string | null }[]; bad: string[]; saves: number; saveAt: number[]; created: unknown };

const NOW = '2026-12-13T09:00:00+05:30';
const LIMITS = { languages: ['en-IN', 'te-IN', 'hi-IN'] as const, max_call_seconds: 300 };
const TELUGU_FOR = 'ఈ పని కోసం తెలుగు పాఠం';

const ver = (n: number, spec: Spec, status: Version['status'] = 'draft', source = 'template'): Version => ({ id: randomUUID(), version: n, status, source, spec, spec_hash: specHash(spec), published_at: null, published_by_name: null, reason: null });
function newSpec(languages: Spec['languages'] = ['en-IN', 'te-IN', 'hi-IN']): Spec { return AgentSpec.parse(fillTemplate(getTemplate('education')!, { name: 'Sea View Clinic', languages }).spec); }
const fake = (o: Partial<Fake> = {}): Fake => ({ agents: [], facts: 6, log: [], bad: [], saves: 0, saveAt: [], created: null, ...o });
function seed(f: Fake, name = 'Front desk'): FakeAgent {
  const a: FakeAgent = { id: randomUUID(), name, direction: 'both', versions: [ver(1, newSpec())], liveId: null };
  f.agents.push(a);
  return a;
}
const draftOf = (a: FakeAgent) => a.versions.find((v) => v.status === 'draft');
const liveOf = (a: FakeAgent) => a.versions.find((v) => v.id === a.liveId);
/** Someone else saves the draft: the next save from the browser meets a different hash. */
function elsewhere(a: FakeAgent, change: (s: Spec) => void) {
  const d = draftOf(a) ?? ver(Math.max(...a.versions.map((v) => v.version)) + 1, structuredClone(liveOf(a)!.spec), 'draft', 'human');
  if (!a.versions.includes(d)) a.versions.push(d);
  change(d.spec); d.spec_hash = specHash(d.spec);
}

const row = (a: FakeAgent) => { const s = (draftOf(a) ?? liveOf(a))!.spec; return { id: a.id, name: a.name, direction: a.direction, status: a.liveId ? 'live' : 'draft', live_version: liveOf(a)?.version ?? null, languages: s.languages,
  missions: s.missions.map(({ id, label, direction, purpose }) => ({ id, label, direction, purpose })), calls_7d: 0, win_rate_7d: null, quality_7d: null, updated_at: NOW }; };
const detail = (a: FakeAgent) => { const d = draftOf(a), l = liveOf(a), shown = (d ?? l)!;
  return AgentDetail.parse({ agent: row(a), draft: d ? { version_id: d.id, spec: d.spec, spec_hash: d.spec_hash } : null, live: l ? { version_id: l.id, version: l.version, spec: l.spec, spec_hash: l.spec_hash } : null, problems: validateSpec(shown.spec, { languages: [...LIMITS.languages], max_call_seconds: LIMITS.max_call_seconds }) }); };

// What "describe a job in one sentence" brings back: a job with its own opening line, written in English and Hindi only. Telugu is what is missing.
const JOB = DraftHelpReply.parse({
  mission: { id: 'remind_parents', label: 'Remind parents', direction: 'outbound', purpose: 'service', objective: 'Remind parents three days before the fee is due', opening: 'remind_parents_opening',
    flow: [{ id: 'remind_say', goal: 'Say who is calling and remind them about the fee', collects: [], say: ['remind_parents_opening'], tools: [], when: [], answer_kind: 'free', max_asks: 2 }], outcomes: ['already_paid', 'promise_made'], default_inbound: false },
  new_fields: [], texts: { 'lines.remind_parents_opening.text.en-IN': 'Hello, this is a reminder from Sea View Clinic about the fee.', 'lines.remind_parents_opening.text.hi-IN': 'नमस्ते, यह Sea View Clinic की ओर से फीस की याद दिलाने के लिए है।' }, questions: [] });

async function install(page: Page, f: Fake) {
  await page.route(/\/api\/v1\/(agents|templates)/, async (r) => {
    const req = r.request(), method = req.method(), path = new URL(req.url()).pathname.replace('/api/v1', '');
    const body: unknown = req.postData() ? req.postDataJSON() : undefined;
    f.log.push({ method, path, body, key: req.headers()['idempotency-key'] ?? null });
    const err = (status: number, code: string, message: string, details?: unknown) => json(r, { error: { code, message, request_id: 'req-1', ...(details ? { details } : {}) } }, status);
    const need = <S extends { safeParse(x: unknown): { success: true; data: unknown } | { success: false; error: { message: string } } }>(s: S) => { const x = s.safeParse(body); if (!x.success) { f.bad.push(`${method} ${path}: ${x.error.message}`); return null; } return x.data as never; };
    const m = (re: RegExp) => re.exec(path);
    const agent = (id: string | undefined) => f.agents.find((a) => a.id === id);

    if (method === 'GET' && path === '/templates') return json(r, TemplateList.parse({ items: templates.map(({ key, industry, name, description, direction }) => ({ key, industry, name, description, direction })) }));
    if (method === 'GET' && path === '/agents') return json(r, AgentList.parse({ items: f.agents.map(row) }));
    if (method === 'POST' && path === '/agents') {
      const b = need(AgentCreate) as ReturnType<typeof AgentCreate.parse> | null; if (!b) return err(422, 'validation_failed', 'bad');
      if (!req.headers()['idempotency-key']) f.bad.push('POST /agents: no idempotency key');
      f.created = b;
      const a: FakeAgent = { id: randomUUID(), name: b.name, direction: b.direction, versions: [ver(1, newSpec())], liveId: null };
      f.agents.push(a);
      return json(r, Created.parse({ id: a.id }));
    }
    const one = m(/^\/agents\/([^/]+)$/), sub = m(/^\/agents\/([^/]+)\/([a-z-]+)$/);
    if (one && method === 'GET') { const a = agent(one[1]); return a ? json(r, detail(a)) : err(404, 'not_found', 'Not found'); }
    if (one && method === 'PATCH') { const a = agent(one[1]); const b = need(AgentPatch) as { name?: string } | null; if (!a || !b) return err(422, 'validation_failed', 'bad'); if (b.name) a.name = b.name; return json(r, Ok.parse({ ok: true })); }
    const a = agent(sub?.[1]);
    if (!sub || !a) return err(404, 'not_found', `unfaked ${method} ${path}`);
    const what = sub[2];

    if (what === 'versions' && method === 'GET') return json(r, VersionList.parse({ items: [...a.versions].sort((x, y) => y.version - x.version) }));
    if (what === 'draft' && method === 'PATCH') {
      const b = need(DraftSave) as ReturnType<typeof DraftSave.parse> | null; if (!b) return err(422, 'validation_failed', 'bad');
      f.saveAt.push(Date.now());
      const current = draftOf(a) ?? liveOf(a)!;
      if (current.spec_hash !== b.base_hash) return err(409, 'conflict', 'This agent was changed somewhere else. Reload to see the latest', { current_hash: current.spec_hash });
      f.saves++;
      const d = draftOf(a) ?? ver(Math.max(...a.versions.map((v) => v.version)) + 1, b.spec, 'draft', 'human');
      if (!a.versions.includes(d)) a.versions.push(d);
      d.spec = b.spec; d.spec_hash = specHash(b.spec);
      return json(r, detail(a));
    }
    if (what === 'draft-help' && method === 'POST') {
      const b = need(DraftHelp) as ReturnType<typeof DraftHelp.parse> | null; if (!b) return err(422, 'validation_failed', 'bad');
      if (b.kind === 'job') return json(r, JOB);
      return json(r, DraftHelpReply.parse({ mission: null, new_fields: [], texts: Object.fromEntries(Object.keys(b.texts).map((k) => [k, TELUGU_FOR])), questions: [] }));
    }
    if (what === 'publish' && method === 'POST') {
      const d = draftOf(a); const shown = d ?? liveOf(a);
      if (!shown) return err(422, 'validation_failed', 'There is nothing to publish');
      const problems = validateSpec(shown.spec, { languages: [...LIMITS.languages], max_call_seconds: LIMITS.max_call_seconds });
      if (problems.length) return err(422, 'validation_failed', 'This agent is not ready to publish', { problems });
      if (f.facts === 0) return err(422, 'validation_failed', 'Approve at least one fact before publishing', { problems: [{ path: 'knowledge', message: 'no approved fact' }] });
      if (d) { const was = liveOf(a); if (was) was.status = 'published'; d.status = 'published'; d.published_at = NOW; d.published_by_name = 'Asha Rao'; a.liveId = d.id; }
      const v = liveOf(a)!;
      return json(r, PublishResult.parse({ version_id: v.id, version: v.version, prewarm_lines: 30 }));
    }
    if (what === 'rollback' && method === 'POST') {
      const b = need(RollbackBody) as ReturnType<typeof RollbackBody.parse> | null; if (!b) return err(422, 'validation_failed', 'bad');
      const target = a.versions.find((v) => v.id === b.version_id && v.status !== 'draft');
      if (!target || target.id === a.liveId) return err(409, 'conflict', 'That version is already live');
      liveOf(a)!.status = 'rolled_back'; target.status = 'published'; target.reason = b.reason; a.liveId = target.id;
      return json(r, PublishResult.parse({ version_id: target.id, version: target.version, prewarm_lines: 30 }));
    }
    if (what === 'preview-turn' && method === 'POST') {
      const b = need(PreviewTurn) as ReturnType<typeof PreviewTurn.parse> | null; if (!b) return err(422, 'validation_failed', 'bad');
      const v = a.versions.find((x) => x.id === b.version_id);
      const mission = v?.spec.missions.find((x) => x.id === b.mission);
      if (!mission) return err(404, 'not_found', 'Not found');
      const asked = /how much/i.test(b.utterance);
      return json(r, PreviewTurnReply.parse({ say: `Answer about ${mission.label} in ${b.language}`, node_id: mission.flow[0]!.id, fields: b.fields,
        outcome: null, end_call: false, facts: asked ? [{ chunk_id: randomUUID(), topic: 'fees', class: 'conditional' }] : [], guardrail_hits: asked ? ['locked_fact'] : [] }));
    }
    if (what === 'web-call' && method === 'POST') {
      const b = need(WebCallCreate) as ReturnType<typeof WebCallCreate.parse> | null; if (!b) return err(422, 'validation_failed', 'bad');
      const v = a.versions.find((x) => x.id === b.version_id);
      const mission = v?.spec.missions.find((x) => x.id === b.mission);
      if (!mission) return err(404, 'not_found', 'Not found');
      if (!v!.spec.languages.includes(b.language)) return err(422, 'validation_failed', 'This agent does not speak that language');
      return json(r, WebCallTicket.parse({ url: 'wss://voice.example.test/media/web-tok-1', expires_at: NOW }));
    }
    return err(404, 'not_found', `unfaked ${method} ${path}`);
  });
}

async function open(page: Page, f: Fake, path: string) {
  await boot(page, world());
  await install(page, f);
  await page.goto('/login');
  await signIn(page);
  await expect(page.getByRole('heading', { name: 'Home', level: 1 })).toBeVisible();
  await page.goto(path);
}
const studio = async (page: Page, f: Fake, a: FakeAgent = seed(f)) => { await open(page, f, `/app/agents/${a.id}`); await expect(page.getByRole('heading', { level: 1, name: a.name })).toBeVisible(); return a; };
const tab = (page: Page, name: string) => page.getByRole('tab', { name, exact: true });
const saved = (page: Page) => page.getByRole('status').filter({ hasText: /^(Saved|Saving|Unsaved)/ });
const draftCalls = (f: Fake) => f.log.filter((l) => l.method === 'PATCH' && /\/draft$/.test(l.path));

// ---------- first run ----------
test('first run: pick an industry and languages, describe the business, and land in the studio with the draft ready', async ({ page }) => {
  const f = fake();
  await open(page, f, '/app/welcome');
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
  await page.getByLabel('Industry').selectOption({ label: 'Dance, music and coaching academies' });
  await page.getByRole('checkbox', { name: 'Hindi' }).uncheck();
  await page.getByLabel('What should the agent know and do?').fill('We run a dance academy in Vizag. Call parents who asked about classes and invite them to visit.');
  await page.getByRole('button', { name: 'Create my agent' }).click();
  await expect(page).toHaveURL(new RegExp(`/app/agents/${f.agents[0]!.id}$`));
  expect(f.created).toMatchObject({ template_key: 'education', direction: 'both', prompt: expect.stringContaining('dance academy') });
  await expect(page.getByRole('heading', { level: 1, name: 'Front desk' })).toBeVisible();
  await expect.poll(() => draftOf(f.agents[0]!)!.spec.languages).toEqual(['en-IN', 'te-IN']);   // the languages chosen on the first screen
  expect(f.bad).toEqual([]);
});

test('the list of agents says what to do first when empty, then shows each agent', async ({ page }) => {
  const f = fake();
  await open(page, f, '/app/agents');
  await expect(page.getByText('You have no agents yet.')).toBeVisible();
  await page.getByRole('link', { name: 'Create your first agent' }).click();
  await expect(page).toHaveURL(/\/app\/welcome$/);
  seed(f, 'Front desk');
  await page.goto('/app/agents');
  await expect(page.getByRole('link', { name: 'Front desk' })).toBeVisible();
  await expect(page.getByRole('cell', { name: 'Draft' })).toBeVisible();
});

// ---------- jobs, lines, publishing ----------
test('add a job in one sentence: the missing Telugu line is flagged, publishing waits, and fixing the line lets it through', async ({ page }) => {
  const f = fake();
  const a = await studio(page, f);
  await expect(page.getByRole('button', { name: 'Publish' })).toBeEnabled();
  await tab(page, 'Jobs').click();
  await page.getByLabel('Describe the job in one sentence').fill('Remind parents three days before the fee is due');
  await page.getByRole('button', { name: 'Add job' }).click();
  await expect(page.getByRole('heading', { name: 'Remind parents' })).toBeVisible();

  const things = page.getByRole('region', { name: 'Things to fix' });
  await expect(things).toContainText('Telugu');
  await expect(page.getByRole('button', { name: 'Publish' })).toBeDisabled();
  await things.getByRole('button').first().click();                                       // each problem leads to its field
  const field = page.getByLabel('Opening of Remind parents in Telugu');
  await expect(tab(page, 'Lines')).toHaveAttribute('aria-selected', 'true');
  await expect(field).toBeFocused();
  await expect(page.getByText('Missing').first()).toBeVisible();

  await field.fill('నమస్తే, ఇది Sea View Clinic నుండి ఫీజు గుర్తు చేయడానికి.');
  await expect(things).toHaveCount(0);                                                   // nothing is left to fix
  await expect.poll(() => draftOf(a)!.spec.lines.remind_parents_opening?.text['te-IN']).toContain('నమస్తే');
  expect(draftOf(a)!.spec.lines.remind_parents_opening?.who).toBe('engine');             // an opening is played by the engine
  expect(draftOf(a)!.spec.missions.map((m) => m.id)).toContain('remind_parents');
  await expect(page.getByRole('button', { name: 'Publish' })).toBeEnabled();
  expect(f.bad).toEqual([]);
});

test('"Draft Telugu" shows its draft for approval and writes nothing until it is used', async ({ page }) => {
  const f = fake();
  const a = await studio(page, f);
  await tab(page, 'Jobs').click();
  await page.getByLabel('Describe the job in one sentence').fill('Remind parents three days before the fee is due');
  await page.getByRole('button', { name: 'Add job' }).click();
  await tab(page, 'Lines').click();
  await page.getByRole('button', { name: 'Draft Telugu' }).click();
  await expect(page.getByText(TELUGU_FOR)).toBeVisible();
  expect(draftOf(a)!.spec.lines.remind_parents_opening?.text['te-IN']).toBeUndefined();
  await page.getByRole('button', { name: 'Use these' }).click();
  await expect(page.getByLabel('Opening of Remind parents in Telugu')).toHaveValue(TELUGU_FOR);
  await expect.poll(() => draftOf(a)!.spec.lines.remind_parents_opening?.text['te-IN']).toBe(TELUGU_FOR);
  expect(f.log.find((l) => l.path.endsWith('/draft-help') && (l.body as { kind: string }).kind === 'translate')?.body).toMatchObject({ from: 'en-IN', to: 'te-IN' });
});

test('publish: the button says Published, an agent without an approved fact is told where to go, and the draft is no longer ahead', async ({ page }) => {
  const f = fake({ facts: 0 });
  const a = await studio(page, f);
  await page.getByRole('button', { name: 'Publish' }).click();
  await expect(page.getByRole('alert')).toContainText('Approve at least one fact');
  await expect(page.getByRole('link', { name: 'Open the Business Brain' })).toHaveAttribute('href', `/app/agents/${a.id}/knowledge`);
  await expect(page.getByRole('link', { name: 'What the agent knows' })).toHaveAttribute('href', `/app/agents/${a.id}/knowledge`);
  f.facts = 3;
  await page.getByRole('button', { name: 'Publish' }).click();
  await expect(page.getByRole('status').filter({ hasText: 'Published version 1' })).toBeVisible();
  expect(a.liveId).toBe(a.versions[0]!.id);
  await tab(page, 'Versions').click();
  await expect(page.getByRole('row', { name: /1.*Live.*Asha Rao/ })).toBeVisible();
});

// ---------- versions ----------
test('roll back: a reason is needed, the older version goes live again, and the history says why', async ({ page }) => {
  const f = fake();
  const a = await studio(page, f);
  await page.getByRole('button', { name: 'Publish' }).click();
  await expect(page.getByRole('status').filter({ hasText: 'Published version 1' })).toBeVisible();
  await tab(page, 'Who it is').click();
  await page.getByLabel('Name it uses on calls').fill('Kiran');
  await expect.poll(() => draftOf(a)?.spec.persona.name).toBe('Kiran');
  await page.getByRole('button', { name: 'Publish' }).click();
  await expect.poll(() => liveOf(a)?.version).toBe(2);

  await tab(page, 'Versions').click();
  await expect(page.getByRole('row', { name: /2.*Live/ })).toBeVisible();
  await page.getByRole('button', { name: 'Roll back to version 1' }).click();
  const why = page.getByLabel('Why are you rolling back?');
  await page.getByRole('button', { name: 'Roll back', exact: true }).click();
  await expect(page.getByText('Write a reason of at least 5 characters.')).toBeVisible();
  await why.fill('Parents found it too slow');
  await page.getByRole('button', { name: 'Roll back', exact: true }).click();
  await expect.poll(() => liveOf(a)?.version).toBe(1);
  await expect(page.getByRole('row', { name: /1.*Live/ })).toBeVisible();
  await expect(page.getByRole('row', { name: /1.*Live/ })).toContainText('Parents found it too slow');
  await expect(page.getByRole('row', { name: /2.*Earlier/ })).toContainText('Who it is');          // what changed since the one before
});

// ---------- saving ----------
test('the draft saves by itself 800 ms after the last change, once for a burst of typing', async ({ page }) => {
  const f = fake();
  const a = await studio(page, f);
  await tab(page, 'Who it is').click();
  const name = page.getByLabel('Name it uses on calls');
  await name.fill('');
  await name.pressSequentially('Meera', { delay: 60 });
  const typedAt = Date.now();
  expect(f.saves).toBe(0);
  await expect(saved(page)).toHaveText('Saved');
  expect(f.saves).toBe(1);
  expect(f.saveAt[0]! - typedAt).toBeGreaterThanOrEqual(600);
  expect(draftOf(a)!.spec.persona.name).toBe('Meera');
  expect(f.bad).toEqual([]);
});

test('the name in the list is changed on its own, apart from the name on calls', async ({ page }) => {
  const f = fake();
  const a = await studio(page, f);
  await tab(page, 'Who it is').click();
  await page.getByLabel('Name in your list').fill('Reception');
  await page.getByLabel('Name in your list').blur();
  await expect.poll(() => a.name).toBe('Reception');
  await expect(page.getByRole('heading', { level: 1, name: 'Reception' })).toBeVisible();
});

test('a save conflict: "use mine" saves my text over theirs, and nothing I typed is lost', async ({ page }) => {
  const f = fake();
  const a = await studio(page, f);
  await tab(page, 'Who it is').click();
  elsewhere(a, (s) => { s.persona.name = 'Theirs'; });
  await page.getByLabel('Name it uses on calls').fill('Mine');
  const dialog = page.getByRole('dialog', { name: 'This agent was changed somewhere else' });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole('button', { name: 'Use theirs' })).toBeVisible();
  await expect(page.getByLabel('Name it uses on calls')).toHaveValue('Mine');            // still there while the choice is open
  await dialog.getByRole('button', { name: 'Use mine' }).click();
  await expect.poll(() => draftOf(a)!.spec.persona.name).toBe('Mine');
  await expect(dialog).toHaveCount(0);
  await expect(saved(page)).toHaveText('Saved');
});

test('a save conflict: "use theirs" shows what the other person saved', async ({ page }) => {
  const f = fake();
  const a = await studio(page, f);
  await tab(page, 'Who it is').click();
  elsewhere(a, (s) => { s.persona.name = 'Theirs'; });
  await page.getByLabel('Name it uses on calls').fill('Mine');
  await page.getByRole('dialog').getByRole('button', { name: 'Use theirs' }).click();
  await expect(page.getByLabel('Name it uses on calls')).toHaveValue('Theirs');
  expect(draftOf(a)!.spec.persona.name).toBe('Theirs');
});

test('leaving with a change that is not saved yet saves it first', async ({ page }) => {
  const f = fake();
  const a = await studio(page, f);
  await tab(page, 'Who it is').click();
  await page.getByLabel('Name it uses on calls').fill('Quick');
  await page.getByRole('link', { name: 'Agents', exact: true }).click();                  // before the 800 ms are over
  await expect(page).toHaveURL(/\/app\/agents$/);
  await expect.poll(() => draftOf(a)?.spec.persona.name).toBe('Quick');
});

// ---------- conversation ----------
test('steps are reordered with the keyboard and the new order is saved', async ({ page }) => {
  const f = fake();
  const a = await studio(page, f);
  await tab(page, 'Conversation').click();
  await page.getByLabel('Job to edit').selectOption({ label: 'Invite to visit' });
  const steps = page.getByRole('listitem').filter({ has: page.getByRole('button', { name: /Move step down/ }) });
  const goals = page.getByLabel(/^Goal of step/);
  await expect(goals.first()).toHaveValue('Ask which area they live in');
  await steps.first().focus();
  await page.keyboard.press('Alt+ArrowDown');
  await expect(goals.first()).toHaveValue(/^Introduce the academy/);
  await expect(goals.nth(1)).toHaveValue('Ask which area they live in');
  await expect(steps.nth(1)).toBeFocused();                                              // the step you moved keeps the focus
  await expect.poll(() => draftOf(a)!.spec.missions[0]!.flow.map((n) => n.id).slice(0, 2)).toEqual(['intro', 'ask_location']);
  await page.keyboard.press('Alt+ArrowUp');
  await expect.poll(() => draftOf(a)!.spec.missions[0]!.flow[0]!.id).toBe('ask_location');
});

// ---------- test panel ----------
test('the test panel chats, shows the step, the facts used and what the guardrail stopped, and switches between jobs', async ({ page }) => {
  const f = fake();
  const a = await studio(page, f);
  await tab(page, 'Jobs').click();
  await page.getByLabel('Describe the job in one sentence').fill('Remind parents three days before the fee is due');
  await page.getByRole('button', { name: 'Add job' }).click();
  await expect(page.getByRole('heading', { name: 'Remind parents' })).toBeVisible();

  const panel = page.getByRole('complementary', { name: 'Test your agent' });
  await expect(panel.getByRole('log')).toContainText('Hello!');                          // the agent opens with its first sentence
  await panel.getByLabel('Say something').fill('How much is the fee?');
  await panel.getByRole('button', { name: 'Send' }).click();
  await expect(panel.getByRole('log')).toContainText('Answer about Invite to visit in en-IN');
  await expect(panel).toContainText('Ask which area they live in');                      // the step it is in
  await expect(panel).toContainText('fees');                                             // the fact it used
  await expect(panel).toContainText('Only if asked');
  await expect(panel).toContainText('Stopped');                                          // and the guardrail
  const first = f.log.filter((l) => l.path.endsWith('/preview-turn')).at(-1)!.body as { mission: string; version_id: string; history: unknown[] };
  expect(first.mission).toBe('invite_visit');
  expect(first.version_id).toBe(draftOf(a)!.id);                                        // the draft is what is tested, saved first
  expect(draftOf(a)!.spec.missions.map((m) => m.id)).toContain('remind_parents');

  await panel.getByLabel('Job', { exact: true }).selectOption({ label: 'Remind parents' });
  await expect(panel.getByRole('log')).not.toContainText('Answer about Invite to visit');   // a new job starts a new chat
  await panel.getByLabel('Say something').fill('Hello');
  await panel.getByRole('button', { name: 'Send' }).click();
  await expect(panel.getByRole('log')).toContainText('Answer about Remind parents in en-IN');
  const second = f.log.filter((l) => l.path.endsWith('/preview-turn')).at(-1)!.body as { mission: string; history: { role: string }[] };
  expect(second.mission).toBe('remind_parents');
  expect(second.history[0]!.role).toBe('agent');
  expect(f.bad).toEqual([]);
});

// ---------- words and sound ----------
test('no tab shows JSON or a technical word, and no voice preview play button exists yet', async ({ page }) => {
  const f = fake();
  await studio(page, f);
  for (const name of ['Who it is', 'Jobs', 'Conversation', 'Lines', 'Rules', 'Versions']) {
    await tab(page, name).click();
    await expect(tab(page, name)).toHaveAttribute('aria-selected', 'true');
    const text = await page.locator('main').innerText();
    expect(text, name).not.toMatch(/\b(json|schema|spec|hash|uuid|mission|node|payload|tts|stt|llm|endpoint|api|null|undefined)\b/i);
    expect(text, name).not.toMatch(/[{}]/);
  }
  await expect(page.getByRole('button', { name: /play|listen|hear/i })).toHaveCount(0);
  await expect(page.getByRole('button', { name: /talk to your agent/i })).toBeVisible();
  await expect(page.getByLabel('Name it uses on calls')).toHaveCount(0);                // (only on its own tab)
});

test('talk to your agent explains a denied microphone and runs live Plivo-protocol voice test calls via AudioWorklet', async ({ page }) => {
  const f = fake();
  await studio(page, f);
  const panel = page.getByRole('complementary', { name: 'Test your agent' });

  // 1. Denied microphone shows a plain-language explanation without requesting a ticket
  await page.evaluate(() => {
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: {
        getUserMedia: () => Promise.reject(Object.assign(new Error('denied'), { name: 'NotAllowedError' })),
      },
    });
  });
  await panel.getByRole('button', { name: 'Talk to your agent' }).click();
  await expect(panel.getByRole('alert')).toContainText(/microphone access was denied/i);
  expect(f.log.some((l) => l.path.endsWith('/web-call'))).toBe(false);

  // 2. Allowed microphone connects AudioWorklet + WebSocket, speaks Plivo protocol, and shows live transcript, step and facts
  const wsSeen: Array<{ event: string; [k: string]: unknown }> = [];
  await page.routeWebSocket('wss://voice.example.test/media/web-tok-1', (ws) => {
    ws.onMessage((raw) => {
      const msg = JSON.parse(String(raw)) as { event: string; [k: string]: unknown };
      wsSeen.push(msg);
      if (msg.event === 'start') {
        const pcm = new Int16Array(160).fill(100);
        const bytes = new Uint8Array(pcm.buffer);
        let bin = '';
        for (const b of bytes) bin += String.fromCharCode(b);
        ws.send(JSON.stringify({ event: 'playAudio', media: { contentType: 'audio/x-l16', sampleRate: 8000, payload: btoa(bin) } }));
        ws.send(JSON.stringify({ event: 'checkpoint', streamId: 's', name: 'ck-1' }));
        ws.send(JSON.stringify({ event: 'clearAudio', streamId: 's' }));
        ws.send(JSON.stringify({ event: 'turn', seq: 1, role: 'customer', text: 'What are the timings?', language: 'en-IN', node_id: 'ask_location', interrupted: false, guardrail_hits: [], facts: [] }));
        ws.send(JSON.stringify({ event: 'turn', seq: 2, role: 'agent', text: 'Classes run from 9 AM to 6 PM.', language: 'en-IN', node_id: 'ask_location', interrupted: false, guardrail_hits: [], facts: [{ chunk_id: 'c1', topic: 'timings', class: 'verified' }] }));
      }
    });
  });

  await page.evaluate(() => {
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: {
        getUserMedia: async () => {
          const ctx = new AudioContext();
          return ctx.createMediaStreamDestination().stream;
        },
      },
    });
  });

  await panel.getByRole('button', { name: 'Talk to your agent' }).click();
  await expect(panel.getByRole('button', { name: 'End call' })).toBeVisible();
  await expect(panel.getByRole('log')).toContainText('What are the timings?');
  await expect(panel.getByRole('log')).toContainText('Classes run from 9 AM to 6 PM.');
  await expect(panel).toContainText('Ask which area they live in');
  await expect(panel).toContainText('timings (Can say)');
  await expect.poll(() => wsSeen.map((m) => m.event)).toEqual(expect.arrayContaining(['start', 'clearedAudio']));

  await panel.getByRole('button', { name: 'End call' }).click();
  await expect(panel.getByRole('button', { name: 'Talk to your agent' })).toBeVisible();
  await expect.poll(() => wsSeen.map((m) => m.event)).toContain('stop');
  expect(f.bad).toEqual([]);
});

test('the studio and the list fit a 360 px phone without sideways scrolling', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 740 });
  const f = fake();
  const a = await studio(page, f);
  for (const name of ['Who it is', 'Jobs', 'Conversation', 'Lines', 'Rules', 'Versions']) {
    await tab(page, name).click();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), name).toBe(true);
  }
  await page.goto('/app/agents');
  await expect(page.getByRole('link', { name: a.name })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), 'list').toBe(true);
});
