import type { WebSocketRoute, Page } from '@playwright/test';
import type { z } from 'zod';
import type { CreditsSummary } from '../../src/contracts/billing.ts';

// What the client's shell needs from a faked backend: a credits summary (the Realtime connection starts after it loads) and a Realtime socket of our own.
type Summary = z.infer<typeof CreditsSummary>;
const LIMITS = { max_concurrent_calls: 10, inbound_reserved_lines: 2, max_daily_calls: 2000, max_agents: 5, max_users: 10, max_leads: 50_000, max_call_seconds: 300, languages: ['en-IN', 'te-IN'] as ('en-IN' | 'te-IN')[], features: ['campaigns', 'inbound', 'ocr'] as ('campaigns' | 'inbound' | 'ocr')[], recording_retention_days: 90 };
export const ENOUGH: Summary = { plan_name: 'Growth', status: 'active', monthly_price_paise: 999_900, monthly_credits: 4000, monthly_left: 2340, extra_left: 500, in_use: 0, available: 2840, used_this_month: 1660, renews_on: '2027-01-01', next_plan_name: null, alert: 'none',
  est_calls_left: 810, est_minutes_left: 1420, days_left: 14, terms: { rollover_credits_cap: 0, pulse_seconds: 30, credits_per_pulse: 1, credits_per_ocr_page: 3, credits_per_whatsapp: 1, credits_per_sms: 1, credits_per_chat_reply: 1 },
  limits: LIMITS, active_calls: 0, calls_today: 0, contact: { whatsapp: '+919876500000', phone: '+919876500001', email: 'help@example.test', payment_note: 'Pay by UPI to the number above' },
  packs: [{ credits: 500, price_paise: 150_000 }, { credits: 2000, price_paise: 560_000 }, { credits: 10_000, price_paise: 2_500_000 }], open_request: null };

/** A Realtime socket of our own: answers the joins and lets the test push a broadcast the way the server does. */
export async function realtime(page: Page) {
  const sockets: WebSocketRoute[] = [], joined: { topic: string; payload: unknown }[] = [];
  await page.routeWebSocket(/realtime\/v1\/websocket/, (ws) => {
    sockets.push(ws);
    ws.onMessage((raw) => {
      const [joinRef, ref, topic, event, payload] = JSON.parse(String(raw)) as [string | null, string | null, string, string, unknown];
      if (event === 'phx_join') joined.push({ topic, payload });
      ws.send(JSON.stringify([joinRef, ref, topic, 'phx_reply', { status: 'ok', response: event === 'phx_join' ? { postgres_changes: [] } : {} }]));
    });
  });
  return {
    joined,
    push: (topic: string, event: string, payload: object) => { for (const ws of sockets) ws.send(JSON.stringify([null, null, `realtime:${topic}`, 'broadcast', { type: 'broadcast', event, payload }])); },
    connected: () => sockets.length > 0 && joined.length > 0,
  };
}
