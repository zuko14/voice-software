import { memo, useMemo, useRef } from 'react';
import type { z } from 'zod';
import type { LiveCalls } from '@contracts/api.ts';
import type { MonitorEvent } from '@contracts/events.ts';
import { liveText } from '../../i18n/live-en.ts';
import { Status } from '../../ui/controls.tsx';
import { formatPhone } from '../../ui/format.tsx';
import { LangText } from '../../ui/LangText.tsx';
import { VoiceLine, turnsToVoiceSegments } from '../../ui/VoiceLine.tsx';

export type LiveItem = z.infer<typeof LiveCalls>['items'][number];
export type LiveTurn = z.infer<typeof MonitorEvent>;

const SILENCE_ALERT_MS = 20_000;
export const ACTIVE_CALL_STATUSES = new Set(['in_progress', 'opening', 'listening', 'thinking', 'speaking']);

export function isAgentStuck(turns: LiveTurn[] | undefined): boolean {
  if (!turns || turns.length < 3) return false;
  const agentNodes = turns.filter((t) => t.role === 'agent' && t.node_id).map((t) => t.node_id!);
  if (agentNodes.length < 3) return false;
  const last = agentNodes[agentNodes.length - 1];
  return agentNodes[agentNodes.length - 2] === last && agentNodes[agentNodes.length - 3] === last;
}

export function needsPersonKey(item: LiveItem, turns: LiveTurn[] | undefined, nowMs: number): string | null {
  if (item.needs_person) return item.needs_person;
  if (item.status === 'transferring') return 'transferring';
  if (
    item.outcome === 'asked_for_person'
    || item.intent === 'asked_for_human'
    || item.intent === 'asked_for_person'
    || item.intent === 'transfer'
  ) {
    return 'asked_for_human';
  }
  if (
    item.intent === 'upset'
    || item.intent === 'abusive'
    || item.intent === 'complaint'
    || item.outcome === 'complaint'
  ) {
    return 'upset';
  }
  if (item.intent === 'stuck' || item.outcome === 'stuck' || isAgentStuck(turns)) {
    return 'agent_stuck';
  }
  if (ACTIVE_CALL_STATUSES.has(item.status)) {
    const lastIso = item.last_turn_at ?? item.answered_at ?? item.created_at;
    const lastMs = Date.parse(lastIso);
    if (Number.isFinite(lastMs) && nowMs - lastMs >= SILENCE_ALERT_MS) {
      return 'long_silence';
    }
  }
  return null;
}

export function formatSeconds(sec: number): string {
  const s = Math.max(0, Math.floor(sec));
  const m = Math.floor(s / 60);
  const r = s % 60;
  return `${m}:${String(r).padStart(2, '0')}`;
}

export function reasonLabel(key: string | null): string | null {
  if (!key) return null;
  return liveText.reasons[key] ?? key;
}

type LaneProps = {
  item: LiveItem;
  turns: LiveTurn[] | undefined;
  needsKey: string | null;
  nowMs: number;
  selected: boolean;
  telecallerView?: boolean;
  onSelect(callId: string, opener: HTMLElement): void;
};

export const Lane = memo(function Lane({
  item,
  turns,
  needsKey,
  nowMs,
  selected,
  telecallerView = false,
  onSelect,
}: LaneProps) {
  const btnRef = useRef<HTMLButtonElement | null>(null);
  const startMs = Date.parse(item.answered_at ?? item.created_at);
  const elapsedSec = Number.isFinite(startMs) ? Math.max(0, Math.round((nowMs - startMs) / 1000)) : (item.duration_sec ?? 0);
  const who = item.lead_name?.trim() || formatPhone(item.customer_phone) || liveText.unknownCaller;
  const reason = reasonLabel(needsKey);

  const segments = useMemo(() => {
    if (telecallerView || !turns || turns.length === 0) return [];
    const baseMs = Number.isFinite(startMs) ? startMs : Date.parse(turns[0]!.at);
    const mapped = turns.map((t) => ({
      seq: t.seq,
      role: t.role,
      text: t.text,
      started_ms: Math.max(0, Date.parse(t.at) - baseMs),
    }));
    const lastTurnMs = mapped[mapped.length - 1]!.started_ms + 1200;
    return turnsToVoiceSegments(mapped, Math.max(10_000, lastTurnMs));
  }, [telecallerView, turns, startMs]);

  const statusTone = needsKey || item.status === 'transferring'
    ? 'person'
    : ACTIVE_CALL_STATUSES.has(item.status)
      ? 'ok'
      : 'wait';

  return (
    <li
      data-testid="live-lane"
      className={`live-lane${needsKey ? ' live-lane-flagged' : ''}${selected ? ' live-lane-selected' : ''}`}
    >
      <button
        ref={btnRef}
        type="button"
        className="live-lane-btn"
        aria-expanded={selected}
        aria-current={selected ? 'true' : undefined}
        aria-label={liveText.laneOpen(who)}
        onClick={(e) => onSelect(item.id, e.currentTarget)}
      >
        <div className="live-lane-head">
          <div className="live-lane-who">
            <strong>{who}</strong>
            <span className="quiet small nums">{formatPhone(item.customer_phone)}</span>
          </div>
          <div className="row">
            {reason && <Status tone="person">{reason}</Status>}
            {!reason && (
              <Status tone={statusTone}>{liveText.statuses[item.status] ?? item.status}</Status>
            )}
            <span className="quiet small nums">{formatSeconds(elapsedSec)}</span>
          </div>
        </div>

        <div className="live-lane-meta small quiet">
          <span>{liveText.direction[item.direction] ?? item.direction}</span>
          <span>·</span>
          <span>{item.agent_name}</span>
          <span>·</span>
          <span>{item.mission}</span>
          {item.campaign_name && (
            <>
              <span>·</span>
              <span>{item.campaign_name}</span>
            </>
          )}
          {item.node_id && !telecallerView && (
            <>
              <span>·</span>
              <span>{liveText.stepLabel}: {item.node_id}</span>
            </>
          )}
        </div>

        {telecallerView ? (
          <p className="live-lane-line small" style={{ margin: 0 }}>
            {item.summary || item.transfer_reason || liveText.telecaller.handoverSummary}
          </p>
        ) : (
          <p className="live-lane-line small" style={{ margin: 0 }}>
            {item.last_text ? (
              <LangText lang={item.language ?? 'en-IN'}>{item.last_text}</LangText>
            ) : (
              <span className="quiet">{liveText.noWordsYet}</span>
            )}
          </p>
        )}
      </button>

      {!telecallerView && (
        <div
          className="live-lane-wave"
          onClick={() => {
            if (btnRef.current) onSelect(item.id, btnRef.current);
          }}
        >
          <VoiceLine
            segments={segments}
            duration_ms={Math.max(10_000, elapsedSec * 1000)}
            live
            label={who}
          />
        </div>
      )}
    </li>
  );
});
