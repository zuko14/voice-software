import { Fragment, useState, type ReactNode } from 'react';
import type { CostPurpose } from '@contracts/billing.ts';
import { getAccessToken } from '../../auth.ts';
import { Status } from '../../ui/controls.tsx';

const IN = 'en-IN';

export const PURPOSE_LABELS: Record<CostPurpose, string> = {
  call: 'Plivo call',
  transfer_leg: 'Transfer call',
  number_rental: 'Number rent',
  stt_live: 'Listening (STT)',
  tts_live: 'Speaking (TTS)',
  tts_prewarm: 'Prepared speech',
  voice_preview: 'Voice preview',
  voice_turn: 'Thinking — answers',
  voice_hedge: 'Thinking — hedges',
  voice_speculative_wasted: 'Thinking — thrown away',
  voice_warm: 'Thinking — warm-up',
  call_finalize: 'Summary',
  llm_judge: 'Judge',
  cluster_embed: 'Grouping failures',
  improve_propose: 'Improvement draft',
  replay: 'Test replay',
  ocr_reader_1: 'Photo reader 1',
  ocr_reader_2: 'Photo reader 2',
  ocr_arbiter: 'Photo arbiter',
  knowledge_builder: 'Knowledge builder',
  knowledge_enrich: 'Knowledge enrich',
  query_embed: 'Fact lookup',
  agent_draft: 'Agent draft',
  preview_chat: 'Test chat',
  whatsapp_reply: 'WhatsApp chat reply',
  message: 'WhatsApp or SMS',
};

export const PROVIDER_LABELS: Record<string, string> = {
  plivo: 'Plivo',
  sarvam: 'Sarvam',
  deepgram: 'Deepgram',
  openrouter: 'OpenRouter',
  meta: 'WhatsApp (Meta)',
  hosting: 'Hosting',
};

export const SERVICE_LABELS: Record<string, string> = {
  telephony: 'calls',
  number: 'numbers',
  stt: 'speech to text',
  tts: 'voice',
  llm: 'AI',
  embedding: 'embeddings',
  message: 'messages',
};

const PURPOSES_BY_SERVICE: Record<string, CostPurpose[]> = {
  telephony: ['call', 'transfer_leg'],
  number: ['number_rental'],
  stt: ['stt_live'],
  tts: ['tts_live', 'tts_prewarm', 'voice_preview'],
  llm: [
    'voice_turn',
    'voice_hedge',
    'voice_speculative_wasted',
    'voice_warm',
    'call_finalize',
    'llm_judge',
    'improve_propose',
    'replay',
    'ocr_reader_1',
    'ocr_reader_2',
    'ocr_arbiter',
    'knowledge_builder',
    'knowledge_enrich',
    'agent_draft',
    'preview_chat',
    'whatsapp_reply',
  ],
  embedding: ['cluster_embed', 'query_embed'],
  message: ['message'],
};

export function purposesForService(service: string): Set<CostPurpose> {
  return new Set(PURPOSES_BY_SERVICE[service] ?? []);
}

/** Rupees with two decimals in Indian digit groups (08 §8: e.g. ₹1,25,000.00 or −₹2,500.00). */
export function formatRupees2(paise: number): string {
  const sign = paise < 0 ? '−' : '';
  const rupees = Math.abs(paise) / 100;
  return `${sign}₹${rupees.toLocaleString(IN, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

/** A percentage with a true minus, like the money beside it. */
export const formatPct = (n: number): string => `${n}%`.replace('-', '−');

export function formatUsd(usdMicros: number | null | undefined): string | null {
  if (usdMicros === null || usdMicros === undefined) return null;
  const usd = usdMicros / 1_000_000;
  if (usd > 0 && usd < 0.01) return `$${usd.toFixed(4)}`;
  return `$${usd.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

export function formatCount(n: number): string {
  return n.toLocaleString(IN);
}

/** Current date in India (YYYY-MM-DD) for default owner cost queries (06 §1.9). */
export function istDay(d = new Date()): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(d);
}

export function istMonthRange(now = new Date()): { from: string; to: string } {
  const today = istDay(now);
  return { from: `${today.slice(0, 7)}-01`, to: today };
}

export function istLastMonthRange(now = new Date()): { from: string; to: string } {
  const today = istDay(now);
  const y = Number(today.slice(0, 4));
  const m = Number(today.slice(5, 7));
  const prevY = m === 1 ? y - 1 : y;
  const prevM = m === 1 ? 12 : m - 1;
  const lastDay = new Date(Date.UTC(prevY, prevM, 0)).getUTCDate();
  const ym = `${prevY}-${String(prevM).padStart(2, '0')}`;
  return { from: `${ym}-01`, to: `${ym}-${String(lastDay).padStart(2, '0')}` };
}

export async function downloadOwnerCsv(path: string, filename: string): Promise<void> {
  const token = await getAccessToken();
  const res = await fetch(path, {
    headers: token ? { authorization: `Bearer ${token}` } : {},
  });
  if (!res.ok) throw new Error('Could not export CSV.');
  const blob = await res.blob();
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

export function CostAmount({
  paise,
  usdMicros,
  estimated = false,
  estimateText = 'Estimate',
}: {
  paise: number;
  usdMicros?: number | null;
  estimated?: boolean;
  estimateText?: string;
}) {
  const usd = formatUsd(usdMicros);
  return (
    <span className="row" style={{ gap: 6 }}>
      <span className="nums">
        {estimated ? '≈ ' : ''}
        {formatRupees2(paise)}
      </span>
      {usd && <span className="small quiet nums">{usd}</span>}
      {estimated && <Status tone="wait">{estimateText}</Status>}
    </span>
  );
}

export type CostColumn<R> = {
  key: string;
  header: string;
  numeric?: boolean;
  cell(row: R, toggle?: () => void, expanded?: boolean): ReactNode;
};

/** Owner-only cost table: rupees with two decimals, small dollars beside them, estimates with ≈ and a word (08 §8). */
export function CostTable<R>({
  caption,
  rows,
  rowKey,
  columns,
  empty = 'Nothing in this date range.',
  renderExpanded,
}: {
  caption: string;
  rows: R[];
  rowKey(row: R): string;
  columns: CostColumn<R>[];
  empty?: string;
  renderExpanded?(row: R): ReactNode;
}) {
  const [expandedKeys, setExpandedKeys] = useState<Record<string, boolean>>({});
  if (!rows.length) return <p className="quiet" style={{ margin: 0 }}>{empty}</p>;

  const toggle = (k: string) =>
    setExpandedKeys((prev) => ({ ...prev, [k]: !prev[k] }));

  return (
    <div className="table-wrap"><table className="table">
      <caption className="small quiet" style={{ textAlign: 'left' }}>{caption}</caption>
      <thead>
        <tr>
          {columns.map((c) => (
            <th key={c.key} scope="col" className={c.numeric ? 'num' : undefined}>{c.header}</th>
          ))}
        </tr>
      </thead>
      <tbody>
        {rows.map((r) => {
          const key = rowKey(r);
          const expanded = Boolean(expandedKeys[key]);
          const detail = expanded && renderExpanded ? renderExpanded(r) : null;
          return (
            <Fragment key={key}>
              <tr>
                {columns.map((c) => (
                  <td key={c.key} data-label={c.header} className={c.numeric ? 'num nums' : ''}>
                    {c.cell(r, () => toggle(key), expanded)}
                  </td>
                ))}
              </tr>
              {detail && (
                <tr>
                  <td colSpan={columns.length}>{detail}</td>
                </tr>
              )}
            </Fragment>
          );
        })}
      </tbody>
    </table></div>
  );
}
