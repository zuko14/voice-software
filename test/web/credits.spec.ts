import { test, expect, type Page } from '@playwright/test';
import type { z } from 'zod';
import { CreditAsk, CreditHistory, CreditsSummary, CreditUsage, RequestRow } from '../../src/contracts/billing.ts';
import { Ok } from '../../src/contracts/common.ts';
import { ENOUGH, realtime } from './live.ts';
import { boot, club, json, signIn, T1, world } from './world.ts';

// The client's credits bar, bands, request dialog and page, against a faked API and a faked Realtime socket. Made-up people only.
// A state is checked by what it says, by fitting a 360 px screen, and by a screenshot attached to the report. The pictures are not compared pixel by pixel:
// a baseline is made on one operating system and fails on another, and CI does not run the browser specs.
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
type Summary = z.infer<typeof CreditsSummary>;
type Role = 'admin' | 'supervisor' | 'telecaller' | 'viewer';

const LOW: Summary = { ...ENOUGH, monthly_left: 182, extra_left: 0, available: 182, alert: 'low', est_calls_left: 60, est_minutes_left: 90, days_left: 1 };
const ZERO: Summary = { ...ENOUGH, monthly_left: 0, extra_left: 0, available: 0, alert: 'zero', est_calls_left: 0, est_minutes_left: 0, days_left: 0 };
const ASKED_ROW: z.infer<typeof RequestRow> = { id: id(1), credits: 2000, note: 'Before the festival', resume_campaigns: true, status: 'open', granted_credits: null, reply: '', requested_by_name: 'Meena Iyer', created_at: '2026-12-13T16:20:00+05:30', decided_at: null };
const ASKED: Summary = { ...ZERO, open_request: ASKED_ROW };
const GRANTED: Summary = { ...ENOUGH, monthly_left: 0, extra_left: 2000, available: 2000, est_calls_left: null, days_left: null };
const NOT_STARTED: Summary = { ...ENOUGH, plan_name: null, status: 'not_started', monthly_price_paise: null, monthly_credits: 0, monthly_left: 0, extra_left: 0, available: 0, used_this_month: 0, renews_on: null, alert: 'none', est_calls_left: null, est_minutes_left: 0, days_left: null, terms: null };
const PAST_DUE: Summary = { ...ENOUGH, status: 'past_due', monthly_left: 0, available: 500 };

const USAGE: Record<string, [string, number, number][]> = {   // by: [label, credits, calls]; every list adds up to 1,660
  agent: [['Riya, appointments', 1000, 300], ['Kiran, reminders', 660, 200]], campaign: [['Festival camp', 900, 250], ['Follow-ups', 760, 250]], mission: [['Book a visit', 1100, 350], ['Remind', 560, 150]],
  channel: [['Calls', 1500, 500], ['Photos', 100, 0], ['WhatsApp', 40, 0], ['SMS', 20, 0]], day: [['12 Dec', 400, 100], ['13 Dec', 760, 220], ['14 Dec', 500, 180]],
};
const HISTORY = [
  { id: 3, at: '2026-12-13T10:00:00+05:30', kind: 'call' as const, bucket: 'monthly' as const, credits: -3, note: '', call_id: id(900), what: 'Call with Ravi, 2 min 10 s' },
  { id: 2, at: '2026-12-12T10:00:00+05:30', kind: 'topup' as const, bucket: 'extra' as const, credits: 500, note: '', call_id: null, what: 'Extra credits' },
  { id: 1, at: '2026-12-01T00:00:00+05:30', kind: 'monthly_grant' as const, bucket: 'monthly' as const, credits: 4000, note: '', call_id: null, what: 'Monthly credits' },
];

type Fake = { s: Summary; log: { method: string; path: string; search: string; key: string | null; auth: boolean; tenant: string | null; body: unknown }[]; bad: string[] };
const fake = (s: Summary = ENOUGH): Fake => ({ s, log: [], bad: [] });
const calls = (f: Fake, method: string, re: RegExp) => f.log.filter((l) => l.method === method && re.test(l.path));

async function install(page: Page, f: Fake) {
  await page.route('**/api/v1/credits**', async (r) => {
    const req = r.request(), method = req.method(), url = new URL(req.url()), path = url.pathname.replace('/api/v1', ''), q = url.searchParams;
    const body: unknown = req.postData() ? req.postDataJSON() : undefined;
    f.log.push({ method, path, search: url.search, key: req.headers()['idempotency-key'] ?? null, auth: (req.headers().authorization ?? '').startsWith('Bearer '), tenant: req.headers()['x-tenant-id'] ?? null, body });
    const err = (status: number, code: string, message: string) => json(r, { error: { code, message, request_id: 'req-1' } }, status);
    if (method === 'GET' && path === '/credits') return json(r, CreditsSummary.parse(f.s));
    if (method === 'GET' && path === '/credits/usage') {
      const rows = USAGE[q.get('by') ?? ''] ?? [];
      return json(r, CreditUsage.parse({ total: rows.reduce((a, x) => a + x[1], 0), items: rows.map(([label, credits, calls], i) => ({ key: `k${i}`, label, credits, calls, minutes: credits / 2 })) }));
    }
    if (method === 'GET' && path === '/credits/history') {
      const kind = q.get('kind');
      return json(r, CreditHistory.parse({ items: HISTORY.filter((x) => !kind || x.kind === kind), next_cursor: null }));
    }
    if (method === 'GET' && path === '/credits/history.csv') return r.fulfill({ status: 200, contentType: 'text/csv', headers: { 'content-disposition': 'attachment; filename="credits.csv"' }, body: 'when,what,credits\n2026-12-13,Call with Ravi,-3\n' });
    if (method === 'POST' && path === '/credits/requests') {
      const b = CreditAsk.safeParse(body);
      if (!b.success) { f.bad.push(`POST requests: ${b.error.message}`); return err(422, 'validation_failed', 'bad'); }
      f.s = { ...f.s, open_request: { ...ASKED_ROW, credits: b.data.credits, note: b.data.note, resume_campaigns: b.data.resume_campaigns, created_at: '2026-12-13T16:20:00+05:30' } };
      return json(r, RequestRow.parse(f.s.open_request));
    }
    if (method === 'DELETE' && /^\/credits\/requests\//.test(path)) { f.s = { ...f.s, open_request: null }; return json(r, Ok.parse({ ok: true })); }
    return err(404, 'not_found', `unfaked ${method} ${path}`);
  });
}


async function clientIn(page: Page, f: Fake, role: Role = 'admin', path = '/app') {
  await boot(page, world({ memberships: [club(T1, 'Sea View Clinic', role)] }));
  await install(page, f);
  const rt = await realtime(page);
  await page.goto('/login');
  await signIn(page);
  await expect(page).toHaveURL(/\/app$/);
  if (path !== '/app') await page.goto(path);
  return rt;
}
const bar = (page: Page) => page.getByRole('region', { name: 'Your credits' });

// ---------- one screenshot test per state, both themes, a phone and a desktop ----------
const STATES: { name: string; s: Summary; text: string | RegExp; role: 'status' | 'alert'; button: boolean }[] = [
  { name: 'enough', s: ENOUGH, text: 'Growth', role: 'status', button: false },
  { name: 'low', s: LOW, text: '182 credits left. That is about 1 day at your speed.', role: 'status', button: true },
  { name: 'used up', s: ZERO, text: 'Credits are used up. Campaigns that need credits are paused. People who call you are still answered.', role: 'alert', button: true },
  { name: 'asked', s: ASKED, text: 'You asked for 2,000 credits at 4:20 pm. We are on it.', role: 'alert', button: false },
  { name: 'granted', s: GRANTED, text: '2,000 credits added. Paused campaigns are running again.', role: 'status', button: false },
  { name: 'plan not started', s: NOT_STARTED, text: 'Your plan has not started yet. You can set everything up and talk to your agent here.', role: 'status', button: false },
  { name: 'invoice open', s: PAST_DUE, text: 'Your December invoice is open, so new monthly credits are waiting. Extra credits still work.', role: 'status', button: false },
];
for (const st of STATES) {
  for (const theme of ['night', 'day'] as const) {
    for (const [screen, width, height] of [['desktop', 1280, 800], ['360 px', 360, 740]] as const) {
      test(`state "${st.name}" reads right and fits, ${theme}, ${screen}`, async ({ page }, info) => {
        await page.setViewportSize({ width, height });
        await page.emulateMedia({ colorScheme: theme === 'day' ? 'light' : 'dark' });
        const f = fake(st.name === 'granted' ? ASKED : st.s);
        const rt = await clientIn(page, f);
        await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
        if (st.name === 'granted') {                                     // the green band is the change from asked to added, shown for a while
          await expect.poll(() => rt.connected()).toBe(true);
          f.s = st.s;
          rt.push(`tenant:${T1}:live`, 'credits.updated', { type: 'credits.updated', alert: 'none' });
        }
        if (st.name === 'enough') {
          await expect(bar(page)).toContainText('Growth');
        } else {
          const band = page.getByRole(st.role).filter({ hasText: st.text });
          await expect(band).toBeVisible();
          await expect(band.getByRole('button', { name: /^Request (extra )?credits$/ })).toHaveCount(st.button ? 1 : 0);
          if (st.name === 'asked' || st.name === 'invoice open') await expect(band.getByRole('link', { name: 'WhatsApp' })).toBeVisible();
        }
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), 'no sideways scroll').toBe(true);
        await info.attach(`${st.name}-${theme}-${screen}.png`, { body: await page.screenshot(), contentType: 'image/png' });
      });
    }
  }
}

// ---------- the bar ----------
test('the bar says plan, what is left, extra, calls and renewal, with a meter that has words for a screen reader, and no ₹ outside prices', async ({ page }) => {
  await clientIn(page, fake());
  const b = bar(page);
  await expect(b).toContainText('Growth · 2,340 of 4,000 this month · 500 extra');
  await expect(b).toContainText('about 810 calls');
  await expect(b).toContainText('new credits on 1 Jan');
  await expect(b.getByRole('meter', { name: '2,340 of 4,000 monthly credits left, 500 extra credits' })).toBeAttached();
  await expect(b.getByRole('button', { name: 'Request credits' })).toBeVisible();
  expect(((await page.locator('body').innerText()).match(/₹/g) ?? []).length).toBe(0);
});

test('calls left stay hidden until the client has 20 settled calls; then minutes are said instead', async ({ page }) => {
  await clientIn(page, fake({ ...ENOUGH, est_calls_left: null, est_minutes_left: 1420 }));
  await expect(bar(page)).toContainText('about 1,420 minutes');
  await expect(bar(page)).not.toContainText('calls');
});

test('a viewer sees the bar but not the button, and is told who can ask; an admin and a supervisor can ask', async ({ page }) => {
  await clientIn(page, fake(LOW), 'viewer');
  await expect(bar(page)).toContainText('Growth');
  await expect(page.getByRole('button', { name: /Request (extra )?credits/ })).toHaveCount(0);
  await expect(page.getByText('Ask an admin or supervisor to request more credits.').first()).toBeVisible();
});
test('a supervisor can ask', async ({ page }) => {
  await clientIn(page, fake(LOW), 'supervisor');
  await expect(page.getByRole('button', { name: 'Request extra credits' })).toBeVisible();
});

// ---------- bands ----------
test('the used-up band cannot be closed and is on every /app page; the low band can be closed and comes back after a day', async ({ page }) => {
  const f = fake(ZERO);
  await clientIn(page, f);
  const zero = page.getByRole('alert').filter({ hasText: 'Credits are used up.' });
  await expect(zero).toBeVisible();
  await expect(zero.getByRole('button', { name: 'Close' })).toHaveCount(0);
  await page.getByRole('link', { name: 'Leads' }).click();
  await expect(page).toHaveURL(/\/app\/leads$/);
  await expect(zero).toBeVisible();
  await page.goto('/app/credits');
  await expect(zero).toBeVisible();

  f.s = LOW;
  await page.goto('/app');
  const low = page.getByRole('status').filter({ hasText: '182 credits left.' });
  await expect(low).toBeVisible();
  await low.getByRole('button', { name: 'Close' }).click();
  await expect(low).toHaveCount(0);
  await page.reload();
  await expect(bar(page)).toContainText('Growth');
  await expect(low).toHaveCount(0);                                                          // closed for a day
  await page.evaluate(() => { for (const k of Object.keys(localStorage)) if (k.startsWith('credits-low-closed')) localStorage.setItem(k, String(Date.now() - 25 * 3_600_000)); });
  await page.reload();
  await expect(low).toBeVisible();                                                           // and back
});

test('the contact buttons: WhatsApp opens wa.me with a written message and no customer phone number; empty details hide their button', async ({ page }) => {
  await clientIn(page, fake(ASKED));
  const band = page.getByRole('alert').filter({ hasText: 'You asked for 2,000 credits' });
  const href = await band.getByRole('link', { name: 'WhatsApp' }).getAttribute('href');
  expect(href).toMatch(/^https:\/\/wa\.me\/919876500000\?text=/);
  const text = decodeURIComponent(href!.split('text=')[1]!);
  expect(text.length).toBeGreaterThan(20);
  expect(text).toContain('Sea View Clinic');
  expect(text).not.toMatch(/\d{8,}/);                                                         // no phone number in it
  await expect(band.getByRole('link', { name: 'Phone' })).toHaveAttribute('href', 'tel:+919876500001');
  await expect(band.getByRole('link', { name: 'Email' })).toHaveAttribute('href', /^mailto:help@example\.test\?subject=/);

  const page2 = await page.context().newPage();
  const bare = fake({ ...ASKED, contact: { whatsapp: null, phone: null, email: 'help@example.test', payment_note: '' } });
  await boot(page2, world({ memberships: [club(T1, 'Sea View Clinic')] }));
  await install(page2, bare);
  await realtime(page2);
  await page2.goto('/login');
  await signIn(page2);
  const band2 = page2.getByRole('alert').filter({ hasText: 'You asked for 2,000 credits' });
  await expect(band2.getByRole('link', { name: 'Email' })).toBeVisible();
  await expect(band2.getByRole('link', { name: 'WhatsApp' })).toHaveCount(0);
  await expect(band2.getByRole('link', { name: 'Phone' })).toHaveCount(0);
});

// ---------- the request dialog ----------
test('Request extra credits: a pack with its price, sent once even when pressed twice, then the band says it was asked; opening it again edits it; it can be taken back', async ({ page }) => {
  const f = fake(LOW);
  await clientIn(page, f);
  await page.getByRole('button', { name: 'Request extra credits' }).click();
  const d = page.getByRole('dialog');
  await expect(d.getByLabel('500 credits · ₹1,500')).toBeVisible();
  await expect(d.getByLabel('10,000 credits · ₹25,000')).toBeVisible();
  expect(((await d.innerText()).match(/₹/g) ?? []).length).toBe(3);                          // the three pack prices, nothing else
  await expect(d.getByLabel('Start my paused campaigns again')).toBeChecked();
  await expect(d.getByText('Pay by UPI to the number above')).toBeVisible();
  await expect(d.getByRole('link', { name: 'WhatsApp' })).toBeVisible();
  await d.getByLabel('2,000 credits · ₹5,600').check();
  await d.getByLabel('Note').fill('Before the festival');
  await d.getByRole('button', { name: 'Send request' }).dblclick();
  await expect(page.getByRole('alert').filter({ hasText: 'You asked for 2,000 credits at 4:20 pm. We are on it.' }).or(page.getByRole('status').filter({ hasText: 'You asked for 2,000 credits at 4:20 pm.' }))).toBeVisible();
  expect(calls(f, 'POST', /requests$/)).toHaveLength(1);
  expect(calls(f, 'POST', /requests$/)[0]!.body).toEqual({ credits: 2000, note: 'Before the festival', resume_campaigns: true });

  await page.getByRole('button', { name: 'Change my request' }).first().click();
  await expect(d.getByLabel('2,000 credits · ₹5,600')).toBeChecked();
  await expect(d.getByLabel('Note')).toHaveValue('Before the festival');
  await d.getByLabel('Another number').check();
  await d.getByLabel('How many credits?').fill('750');
  await d.getByLabel('Start my paused campaigns again').uncheck();
  await d.getByRole('button', { name: 'Send request' }).click();
  await expect(page.getByText('You asked for 750 credits at 4:20 pm.')).toBeVisible();
  expect(calls(f, 'POST', /requests$/)[1]!.body).toEqual({ credits: 750, note: 'Before the festival', resume_campaigns: false });

  await page.getByRole('button', { name: 'Change my request' }).first().click();
  await d.getByLabel('Please contact me').check();
  await d.getByRole('button', { name: 'Send request' }).click();
  await expect(page.getByText('You asked to be contacted at 4:20 pm.')).toBeVisible();
  expect(calls(f, 'POST', /requests$/)[2]!.body).toMatchObject({ credits: null });

  await page.getByRole('button', { name: 'Change my request' }).first().click();
  await d.getByRole('button', { name: 'Take back my request' }).click();
  await expect(page.getByText(/You asked/)).toHaveCount(0);
  expect(calls(f, 'DELETE', /requests\/.+/)).toHaveLength(1);
  expect(f.bad).toEqual([]);
});

test('a declined request shows its answer to the client', async ({ page }) => {
  await clientIn(page, fake({ ...ZERO, open_request: { ...ASKED_ROW, status: 'declined', reply: 'Please pay the open invoice first.', decided_at: '2026-12-13T17:00:00+05:30' } }));
  await expect(page.getByRole('alert').filter({ hasText: 'Please pay the open invoice first.' })).toBeVisible();
});

// ---------- Realtime and one request ----------
test('numbers follow Realtime without a reload, and all pages share one request', async ({ page }) => {
  const f = fake(ENOUGH);
  const rt = await clientIn(page, f);
  await expect.poll(() => rt.connected()).toBe(true);
  expect(rt.joined[0]!.topic).toBe(`realtime:tenant:${T1}:live`);
  expect(JSON.stringify(rt.joined[0]!.payload)).toContain('"private":true');                // the channel only members may join
  await expect(bar(page)).toContainText('2,340 of 4,000');

  await page.getByRole('link', { name: 'Leads' }).click();
  await page.getByRole('link', { name: 'Calls' }).click();
  await page.goto('/app/credits');                                                           // a new load asks again; moving around inside the app does not
  await expect(page.getByRole('region', { name: 'Credits and renewal' })).toContainText('Growth');
  expect(calls(f, 'GET', /^\/credits$/).length).toBe(2);
  const before = calls(f, 'GET', /^\/credits$/).length;
  await page.getByRole('link', { name: 'Home' }).click();
  await page.getByRole('link', { name: 'Calls' }).click();
  expect(calls(f, 'GET', /^\/credits$/).length).toBe(before);                                // not one per page

  f.s = { ...LOW };
  rt.push(`tenant:${T1}:live`, 'credits.updated', { type: 'credits.updated', alert: 'low' });
  await expect(bar(page)).toContainText('182 of 4,000');                                      // no reload
  await expect(page.getByRole('status').filter({ hasText: '182 credits left.' })).toBeVisible();
  expect(calls(f, 'GET', /^\/credits$/).length).toBe(before + 1);
});

test('the granted band is green for about 10 seconds and then goes', async ({ page }) => {
  const f = fake(ASKED);
  const rt = await clientIn(page, f);
  await expect.poll(() => rt.connected()).toBe(true);
  f.s = GRANTED;
  rt.push(`tenant:${T1}:live`, 'credits.updated', { type: 'credits.updated', alert: 'none' });
  const band = page.getByRole('status').filter({ hasText: '2,000 credits added.' });
  await expect(band).toBeVisible();
  await expect(band).toBeHidden({ timeout: 13_000 });
  await expect(bar(page)).toContainText('2,000 extra');
});

// ---------- the page ----------
test('/app/credits: your plan, what a credit buys, what the plan includes, and the only ₹ is the plan price', async ({ page }) => {
  await clientIn(page, fake(), 'admin', '/app/credits');
  await expect(page.getByRole('heading', { name: 'Credits', level: 1 })).toBeVisible();
  const plan = page.getByRole('region', { name: 'Your plan' });
  await expect(plan).toContainText('Growth');
  await expect(plan).toContainText('₹9,999 a month');
  await expect(plan).toContainText('4,000 credits a month');
  await expect(plan).toContainText('renews on 1 Jan');
  await expect(plan).toContainText('30 seconds of talking');
  await expect(plan).toContainText('A photo page is 3 credits');
  await expect(plan).toContainText('10 lines');
  await expect(plan).toContainText('English, Telugu');
  await expect(plan).toContainText('Campaigns, Inbound calls, Photos and papers');
  expect(((await page.locator('body').innerText()).match(/₹/g) ?? []).length).toBe(1);
  await expect(page.getByRole('region', { name: 'Credits and renewal' })).toContainText('about 810 calls');   // the bar in full size
  await expect(page.getByRole('region', { name: 'Your credits' })).toBeVisible();                              // and the small one stays in the side bar
});

test('/app/credits: every breakdown adds up to the total shown', async ({ page }) => {
  const f = fake();
  await clientIn(page, f, 'admin', '/app/credits');
  const used = page.getByRole('region', { name: 'Used this month' });
  for (const [by, label] of [['agent', 'Agent'], ['campaign', 'Campaign'], ['mission', 'Job'], ['channel', 'Calls, photos and messages'], ['day', 'Day']] as const) {
    await used.getByLabel('Show by').selectOption({ label });
    await expect(used.getByText('Total 1,660 credits')).toBeVisible();
    await expect.poll(() => calls(f, 'GET', /usage$/).at(-1)?.search).toContain(`by=${by}`);
    const cells = await used.locator('td[data-label="Credits"]').allInnerTexts();
    const sum = cells.map((c) => Number(c.replace(/\D/g, ''))).reduce((a, b) => a + b, 0);
    expect(sum, by).toBe(1660);
  }
  expect(calls(f, 'GET', /usage$/)[0]!.search).toMatch(/from=2026-12-01&to=\d{4}-\d{2}-\d{2}/);   // this month: from the day the plan month began
});

test('/app/credits: every credit with a filter by kind, a link to the call, and an export that sends the sign-in', async ({ page }) => {
  const f = fake();
  await clientIn(page, f, 'admin', '/app/credits');
  const list = page.getByRole('region', { name: 'Every credit' });
  await expect(list.getByRole('row').filter({ hasText: 'Call with Ravi, 2 min 10 s' })).toContainText('−3');
  await expect(list.getByRole('link', { name: 'Call with Ravi, 2 min 10 s' })).toHaveAttribute('href', `/app/calls/${id(900)}`);
  await expect(list.getByRole('row').filter({ hasText: 'Extra credits' })).toContainText('+500');
  await list.getByLabel('Kind').selectOption({ label: 'Calls' });
  await expect(list.getByRole('row').filter({ hasText: 'Extra credits' })).toHaveCount(0);
  await list.getByLabel('From').fill('2026-12-10');
  await expect.poll(() => calls(f, 'GET', /history$/).at(-1)?.search).toMatch(/kind=call.*from=2026-12-10|from=2026-12-10.*kind=call/);

  const download = page.waitForEvent('download');
  await list.getByRole('button', { name: 'Export to CSV' }).click();
  expect((await download).suggestedFilename()).toBe('credits.csv');
  const csv = calls(f, 'GET', /history\.csv$/);
  expect(csv).toHaveLength(1);
  expect(csv[0]!.auth).toBe(true);                                                           // a plain link could not carry it
  expect(csv[0]!.search).toContain('kind=call');
});

test('/app/credits: requests and answers shows the open request; a viewer sees the plan but not the usage or the history', async ({ page }) => {
  await clientIn(page, fake(ASKED), 'admin', '/app/credits');
  await expect(page.getByRole('region', { name: 'Requests and answers' })).toContainText('2,000 credits');
  await expect(page.getByRole('region', { name: 'Requests and answers' })).toContainText('Waiting');

  const v = await page.context().newPage();
  const f = fake();
  await clientIn(v, f, 'viewer', '/app/credits');
  await expect(v.getByRole('region', { name: 'Your plan' })).toBeVisible();
  await expect(v.getByRole('region', { name: 'Used this month' })).toHaveCount(0);
  await expect(v.getByRole('region', { name: 'Every credit' })).toHaveCount(0);
  expect(calls(f, 'GET', /usage|history/)).toEqual([]);                                      // it never even asks
});
