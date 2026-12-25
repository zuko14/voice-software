import { costEvent, type RateCard } from '../../billing/cost.ts';
import type { AgentSpec } from '../../contracts/agent-spec.ts';
import type { Lang } from '../../contracts/common.ts';
import type { CostSink, CostTag } from '../../lib/deps.ts';
import type { Env } from '../../lib/env.ts';
import { Breaker } from '../../llm/breaker.ts';
import { openFlux } from './deepgram-flux.ts';
import { openNova } from './deepgram-nova.ts';
import { openSarvam } from './sarvam.ts';
import type { OpenStt, SttEvent, SttStream } from './types.ts';

const REPLAY_BYTES = 32_000; // 2 s at 8 kHz 16-bit mono
const MAX_RECONNECTS = 3;
const DEFAULT_RECONNECT_MS = 50;

type Provider = 'sarvam' | 'deepgram';
type Route = {
  kind: 'sarvam' | 'nova' | 'flux';
  provider: Provider;
  model: string;
  apiKey: string;
  url?: string;
  fixedLang?: Lang;
};

function pushBounded(queue: Buffer[], total: { bytes: number }, pcm: Buffer, cap: number): void {
  if (pcm.length === 0) return;
  queue.push(pcm);
  total.bytes += pcm.length;
  while (total.bytes > cap && queue.length > 0) {
    const excess = total.bytes - cap;
    const head = queue[0]!;
    if (head.length <= excess) {
      queue.shift();
      total.bytes -= head.length;
    } else {
      queue[0] = head.subarray(excess);
      total.bytes = cap;
    }
  }
}

export function openRoutedStt(o: {
  spec: AgentSpec;
  lang: Lang | 'auto';
  env: Env;
  breakers: Record<string, Breaker>;
  costs: CostSink;
  cost: CostTag;
  sessionId: string;
  onEvent(e: SttEvent): void;
  onFailover(from: string, to: string): void;
  card?: RateCard;
  now?: () => Date;
  urls?: Partial<Record<'sarvam' | 'nova' | 'flux', string>>;
  reconnectDelayMs?: number;
}): SttStream {
  const englishOnly = o.spec.languages.length === 1 && o.spec.languages[0] === 'en-IN';
  const primary: Route = englishOnly
    ? { kind: 'flux', provider: 'deepgram', model: 'flux-general-en', apiKey: o.env.DEEPGRAM_API_KEY, url: o.urls?.flux }
    : { kind: 'sarvam', provider: 'sarvam', model: 'saaras:v4', apiKey: o.env.SARVAM_API_KEY, url: o.urls?.sarvam };
  const failover: Route = englishOnly
    ? { kind: 'sarvam', provider: 'sarvam', model: 'saaras:v4', apiKey: o.env.SARVAM_API_KEY, url: o.urls?.sarvam, fixedLang: 'en-IN' }
    : { kind: 'nova', provider: 'deepgram', model: 'nova-3', apiKey: o.env.DEEPGRAM_API_KEY, url: o.urls?.nova };

  const openers: Record<Route['kind'], OpenStt> = { sarvam: openSarvam, nova: openNova, flux: openFlux };
  const now = o.now ?? (() => new Date());
  const delayMs = o.reconnectDelayMs ?? DEFAULT_RECONNECT_MS;

  const breakerFor = (p: Provider): Breaker => (o.breakers[p] ??= new Breaker(p));

  const rolling: Buffer[] = [];
  const rollingTotal = { bytes: 0 };
  const gap: Buffer[] = [];
  const gapTotal = { bytes: 0 };

  let currentLang: Lang | 'auto' = o.lang;
  let current: SttStream | null = null;
  let connNo = 0;
  let reconnects = 0;
  let failedOver = false;
  let closedByCaller = false;
  let terminalEmitted = false;
  let totalClosedSeconds = 0;
  let reconnectTimer: ReturnType<typeof setTimeout> | undefined;

  const emitTerminalClosed = (expected: boolean) => {
    if (terminalEmitted) return;
    terminalEmitted = true;
    o.onEvent({ type: 'closed', expected });
  };

  const recordCost = (attemptNo: number, route: Route, seconds: number) => {
    if (seconds <= 0) return;
    const key = `stt:${o.sessionId}:${attemptNo}`;
    const tag: CostTag = { ...o.cost, purpose: 'stt_live' };
    if (o.card) {
      o.costs.add(costEvent(tag, {
        key,
        provider: route.provider,
        service: 'stt',
        model: route.model,
        quantity: seconds,
        at: now(),
        card: o.card,
        rate: { provider: route.provider, service: 'stt', item: route.model, unit: 'minute' },
      }));
      return;
    }
    o.costs.add({
      idempotency_key: key,
      tenant_id: tag.tenantId,
      call_id: tag.callId ?? null,
      campaign_id: tag.campaignId ?? null,
      agent_id: tag.agentId ?? null,
      provider: route.provider,
      service: 'stt',
      purpose: 'stt_live',
      model: route.model,
      quantity: seconds,
      cost_paise: 0,
      usd_micros: null,
      source: 'estimated',
      raw_amount: 'no rate card',
      occurred_at: now().toISOString(),
    });
  };

  // Deepgram's "multi" covers English and Hindi, not Telugu or Tamil: without a known language the agent's first one is the best guess.
  const langFor = (route: Route): Lang | 'auto' => route.fixedLang ?? (route.kind === 'nova' && currentLang === 'auto' ? o.spec.languages[0]! : currentLang);
  let novaLang: Lang | 'auto' | null = null;
  const replaced = new WeakSet<SttStream>();

  const openAttempt = (route: Route, wasReconnect: boolean, replayRolling: boolean) => {
    if (closedByCaller || terminalEmitted) return;
    const attemptNo = ++connNo;
    const breaker = breakerFor(route.provider);
    let settledBreaker = false;
    let costRecorded = false;
    let streamRef: SttStream | null = null;

    const finalizeCost = () => {
      if (costRecorded || !streamRef) return;
      costRecorded = true;
      const secs = streamRef.seconds();
      totalClosedSeconds += secs;
      recordCost(attemptNo, route, secs);
    };

    const lang = langFor(route);
    if (route.kind === 'nova') novaLang = lang;
    const stream = openers[route.kind]({
      model: route.model,
      lang,
      keyterms: o.spec.keyterms,
      apiKey: route.apiKey,
      url: route.url,
      onEvent(e) {
        if (e.type === 'error') {
          if (!settledBreaker) {
            settledBreaker = true;
            breaker.fail();
          }
          o.onEvent(e);
          return;
        }
        if (e.type === 'closed') {
          finalizeCost();
          if (streamRef && replaced.has(streamRef)) return; // closed by us for another language; its successor is already open
          if (current === streamRef) current = null;

          if (closedByCaller) {
            if (!settledBreaker) {
              settledBreaker = true;
              breaker.ok(null);
            }
            emitTerminalClosed(true);
            return;
          }

          if (!settledBreaker) {
            settledBreaker = true;
            breaker.fail();
          }

          if (!failedOver) {
            if (wasReconnect) reconnects++;
            if (reconnects >= MAX_RECONNECTS) {
              failedOver = true;
              reconnects = 0;
              o.onFailover(primary.provider, failover.provider);
              openAttempt(failover, false, true);
              return;
            }
            reconnectTimer = setTimeout(() => {
              reconnectTimer = undefined;
              openAttempt(primary, true, false);
            }, delayMs);
            reconnectTimer.unref();
            return;
          }

          reconnects++;
          if (reconnects > MAX_RECONNECTS) {
            emitTerminalClosed(false);
            return;
          }
          reconnectTimer = setTimeout(() => {
            reconnectTimer = undefined;
            openAttempt(failover, true, false);
          }, delayMs);
          reconnectTimer.unref();
          return;
        }

        if (!settledBreaker) {
          settledBreaker = true;
          breaker.ok(null);
        }
        o.onEvent(e);
      },
    });

    streamRef = stream;
    current = stream;

    if (replayRolling) {
      gap.length = 0;
      gapTotal.bytes = 0;
      if (rollingTotal.bytes > 0) stream.write(Buffer.concat(rolling));
    } else if (gapTotal.bytes > 0) {
      const pendingGap = Buffer.concat(gap.splice(0));
      gapTotal.bytes = 0;
      stream.write(pendingGap);
    }
  };

  if (breakerFor(primary.provider).allow()) {
    openAttempt(primary, false, false);
  } else {
    failedOver = true;
    o.onFailover(primary.provider, failover.provider);
    openAttempt(failover, false, false);
  }

  return {
    write(pcm: Buffer) {
      if (closedByCaller || terminalEmitted || pcm.length === 0) return;
      pushBounded(rolling, rollingTotal, pcm, REPLAY_BYTES);
      if (current) {
        current.write(pcm);
      } else {
        pushBounded(gap, gapTotal, pcm, REPLAY_BYTES);
      }
    },
    setLanguage(l) {
      currentLang = l;
      if (closedByCaller || terminalEmitted) return;
      current?.setLanguage(l);
      // Deepgram fixes the language when the stream opens, so a new language needs a new stream.
      if (failedOver && failover.kind === 'nova' && current && langFor(failover) !== novaLang) {
        const old = current;
        replaced.add(old);
        old.close();
        openAttempt(failover, true, false);
      }
    },
    close() {
      if (closedByCaller) return;
      closedByCaller = true;
      if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = undefined;
      }
      gap.length = 0;
      gapTotal.bytes = 0;
      if (current) {
        current.close();
      } else {
        emitTerminalClosed(true);
      }
    },
    seconds() {
      return totalClosedSeconds + (current?.seconds() ?? 0);
    },
  };
}
