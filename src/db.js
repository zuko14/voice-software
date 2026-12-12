import { createClient } from '@supabase/supabase-js';
import { randomUUID } from 'node:crypto';

const useSupabase = Boolean(process.env.SUPABASE_URL && process.env.SUPABASE_SERVICE_ROLE_KEY);
const sb = useSupabase
  ? createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY, { auth: { persistSession: false } })
  : null;
// shortcut: in-memory store when Supabase env is missing (local simulator/tests only); data is lost on restart.
const mem = { calls: new Map(), dnc: new Set() };
if (!useSupabase) console.warn('[db] SUPABASE_URL not set: using in-memory store');

const check = ({ data, error }) => { if (error) throw new Error(`supabase: ${error.message}`); return data; };

export async function createCall(fields) {
  if (!sb) {
    const row = { id: randomUUID(), status: 'queued', transcript: [], created_at: new Date().toISOString(), llm_input_tokens: 0, llm_output_tokens: 0, ...fields };
    mem.calls.set(row.id, row);
    return row;
  }
  return check(await sb.from('calls').insert(fields).select().single());
}

export async function updateCall(id, patch) {
  if (!sb) { Object.assign(mem.calls.get(id) ?? {}, patch); return; }
  check(await sb.from('calls').update(patch).eq('id', id));
}

export async function findCallBySid(sid) {
  if (!sb) return [...mem.calls.values()].find((c) => c.call_sid === sid) ?? null;
  return check(await sb.from('calls').select().eq('call_sid', sid).maybeSingle());
}

export async function getCall(id) {
  if (!sb) return mem.calls.get(id) ?? null;
  return check(await sb.from('calls').select().eq('id', id).maybeSingle());
}

export async function listCalls(limit = 50) {
  if (!sb) return [...mem.calls.values()].sort((a, b) => b.created_at.localeCompare(a.created_at)).slice(0, limit).map(({ transcript, ...r }) => r);
  return check(await sb.from('calls').select('id,phone,status,outcome,location,child_age,interest,preferred_slot,visit_time,callback_time,team_question,duration_sec,created_at,error').order('created_at', { ascending: false }).limit(limit));
}

export async function isDnc(phone) {
  if (!sb) return mem.dnc.has(phone);
  return Boolean(check(await sb.from('do_not_call').select('phone').eq('phone', phone).maybeSingle()));
}

export async function addDnc(phone, callId) {
  if (!sb) { mem.dnc.add(phone); return; }
  check(await sb.from('do_not_call').upsert({ phone, call_id: callId }));
}

export async function ping() {
  if (!sb) return 'memory';
  check(await sb.from('calls').select('id').limit(1));
  return 'supabase';
}
