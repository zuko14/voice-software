import { useEffect, useMemo, useRef, useState, type JSX, type KeyboardEvent, type PointerEvent } from 'react';
import { liveText } from '../i18n/live-en.ts';

export type VoiceSegment = { who: 'customer' | 'agent'; start_ms: number; end_ms: number; peaks: number[] };

const STEP_SEEK_MS = 5000;
const LIVE_FRAME_MS = 100; // At most 10 frames/s when live (doc 08 §6)
const REDUCED_FRAME_MS = 1000; // Once a second with prefers-reduced-motion (doc 08 §6)
export const SR_COOLDOWN_MS = 5000; // Screen readers hear at most one update every 5 s (doc 08 §6)

let globalLastSrAt = 0;

type ThemeColors = { person: string; agent: string; quiet: string; text: string };
let cachedColors: ThemeColors | null = null;
let themeObserverStarted = false;

function readThemeColors(el: Element): ThemeColors {
  if (cachedColors) return cachedColors;
  const cs = getComputedStyle(el);
  cachedColors = {
    person: cs.getPropertyValue('--gold').trim() || 'currentColor',
    agent: cs.getPropertyValue('--accent').trim() || 'currentColor',
    quiet: cs.getPropertyValue('--quiet').trim() || 'currentColor',
    text: cs.getPropertyValue('--text').trim() || 'currentColor',
  };
  if (!themeObserverStarted && typeof MutationObserver !== 'undefined' && document.documentElement) {
    themeObserverStarted = true;
    new MutationObserver(() => {
      cachedColors = null;
    }).observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
  }
  return cachedColors;
}

/**
 * Shared 5 s screen-reader announcement gate so neither LivePage nor multiple VoiceLine
 * components ever emit more than one aria-live update every 5 s across the screen.
 */
export function reserveSrAnnouncementWindow(now = Date.now()): { allowed: boolean; waitMs: number } {
  if (globalLastSrAt === 0 || now - globalLastSrAt >= SR_COOLDOWN_MS) {
    globalLastSrAt = now;
    return { allowed: true, waitMs: 0 };
  }
  return { allowed: false, waitMs: Math.max(50, SR_COOLDOWN_MS - (now - globalLastSrAt)) };
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

function activeSpeakerAt(
  segments: VoiceSegment[],
  atMs: number,
  live: boolean,
  hasExplicitPos: boolean,
): 'customer' | 'agent' | null {
  if (segments.length === 0) return null;
  if (live && !hasExplicitPos) {
    const latest = segments[segments.length - 1]!;
    if (atMs <= latest.end_ms + 1200) return latest.who;
    return null;
  }
  for (let i = segments.length - 1; i >= 0; i--) {
    const s = segments[i]!;
    if (atMs >= s.start_ms && atMs <= s.end_ms) return s.who;
  }
  return null;
}

/** Converts live or historical turns into deterministic 100 ms VoiceSegments for the canvas voice line. */
export function turnsToVoiceSegments(
  turns: Array<{ seq: number; role: string; text: string; started_ms: number }>,
  durationMs: number,
  liveAudioPeaks?: number[],
): VoiceSegment[] {
  const out: VoiceSegment[] = [];
  const spoken = turns.filter((t) => t.role === 'customer' || t.role === 'agent');
  for (let i = 0; i < spoken.length; i++) {
    const t = spoken[i]!;
    const who: 'customer' | 'agent' = t.role === 'customer' ? 'customer' : 'agent';
    const startMs = Math.max(0, t.started_ms);
    const estDur = clamp(t.text.length * 55, 600, 9000);
    const nextStart = i + 1 < spoken.length ? Math.max(startMs + 200, spoken[i + 1]!.started_ms) : Math.max(startMs + estDur, durationMs);
    const endMs = Math.min(nextStart, startMs + estDur);
    const buckets = Math.max(1, Math.ceil((endMs - startMs) / 100));
    const peaks: number[] = [];
    for (let b = 0; b < buckets; b++) {
      const seed = ((t.seq + 1) * 31 + (b + 1) * 17 + t.text.charCodeAt(b % Math.max(1, t.text.length))) % 100;
      const env = Math.sin(((b + 0.5) / buckets) * Math.PI);
      peaks.push(Number(clamp(0.25 + 0.65 * env * (0.55 + seed / 220), 0.12, 0.96).toFixed(2)));
    }
    out.push({ who, start_ms: startMs, end_ms: Math.max(startMs + 100, endMs), peaks });
  }
  if (liveAudioPeaks && liveAudioPeaks.length > 0) {
    const recent = liveAudioPeaks.slice(-30);
    if (out.length > 0) {
      out[out.length - 1]!.peaks = recent;
    } else {
      const endMs = Math.max(1000, durationMs);
      out.push({
        who: 'customer',
        start_ms: Math.max(0, endMs - recent.length * 100),
        end_ms: endMs,
        peaks: recent,
      });
    }
  }
  return out;
}

/**
 * The horizontal voice thread: customer above in champagne (`--gold`), agent below in sapphire (`--accent`), silence is the bare thread.
 * Contract: doc 08 §6.
 */
export function VoiceLine(props: {
  segments: VoiceSegment[];
  duration_ms: number;
  live?: boolean;
  position_ms?: number;
  onSeek?(ms: number): void;
  label: string;
}): JSX.Element {
  const { segments, duration_ms, live = false, position_ms, onSeek, label } = props;
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const visibleRef = useRef(true);
  const hiddenRef = useRef(typeof document !== 'undefined' ? document.visibilityState === 'hidden' : false);
  const lastDrawAtRef = useRef(0);
  const pendingSrTimerRef = useRef<number | null>(null);
  const latestValueTextRef = useRef('');
  const sizeRef = useRef({ width: 240, height: 40 });

  const safeDuration = Math.max(1, Math.round(duration_ms));
  const hasExplicitPos = position_ms !== undefined;
  const currentPos = clamp(Math.round(position_ms ?? (live ? safeDuration : 0)), 0, safeDuration);
  const activeSpeaker = useMemo(
    () => activeSpeakerAt(segments, currentPos, live, hasExplicitPos),
    [segments, currentPos, live, hasExplicitPos],
  );
  const speakerPhrase =
    activeSpeaker === 'customer'
      ? liveText.voiceLine.customerSpeaking
      : activeSpeaker === 'agent'
        ? liveText.voiceLine.agentSpeaking
        : liveText.voiceLine.quiet;
  const valueText = `${label}, ${speakerPhrase}`;
  latestValueTextRef.current = valueText;

  const [announcement, setAnnouncement] = useState('');
  const prevSpeakerRef = useRef<string | null>(null);

  useEffect(() => {
    // Non-seeking live lane waveforms rely on the page-level live announcer on mount
    // so rendering 50 lanes does not emit 50 simultaneous aria-live announcements.
    if (live && !onSeek && prevSpeakerRef.current === null) {
      prevSpeakerRef.current = speakerPhrase;
      return;
    }
    if (prevSpeakerRef.current === speakerPhrase && announcement === valueText) return;
    prevSpeakerRef.current = speakerPhrase;

    const gate = reserveSrAnnouncementWindow();
    if (gate.allowed) {
      if (pendingSrTimerRef.current !== null) {
        window.clearTimeout(pendingSrTimerRef.current);
        pendingSrTimerRef.current = null;
      }
      setAnnouncement(valueText);
      return;
    }
    if (pendingSrTimerRef.current !== null) return;
    pendingSrTimerRef.current = window.setTimeout(() => {
      pendingSrTimerRef.current = null;
      const recheck = reserveSrAnnouncementWindow();
      if (recheck.allowed) {
        setAnnouncement(latestValueTextRef.current);
      }
    }, gate.waitMs);
  }, [valueText, speakerPhrase, live, onSeek, announcement]);

  useEffect(() => {
    return () => {
      if (pendingSrTimerRef.current !== null) {
        window.clearTimeout(pendingSrTimerRef.current);
        pendingSrTimerRef.current = null;
      }
    };
  }, []);

  const stateRef = useRef({ segments, safeDuration, hasExplicitPos, currentPos, live });
  stateRef.current = { segments, safeDuration, hasExplicitPos, currentPos, live };

  const drawRef = useRef<(force?: boolean) => void>(() => {});
  drawRef.current = (force = false) => {
    const canvas = canvasRef.current;
    if (!canvas || hiddenRef.current || !visibleRef.current) return;

    const s = stateRef.current;
    const reduceMotion = typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    const minInterval = s.live ? (reduceMotion ? REDUCED_FRAME_MS : LIVE_FRAME_MS) : 0;
    const now = performance.now();
    if (!force && minInterval > 0 && now - lastDrawAtRef.current < minInterval) {
      return;
    }
    lastDrawAtRef.current = now;

    const width = Math.max(120, Math.round(sizeRef.current.width || 240));
    const height = Math.max(32, Math.round(sizeRef.current.height || 40));
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    if (canvas.width !== Math.round(width * dpr) || canvas.height !== Math.round(height * dpr)) {
      canvas.width = Math.round(width * dpr);
      canvas.height = Math.round(height * dpr);
    }
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, width, height);

    const { person, agent, quiet, text } = readThemeColors(canvas);
    const midY = height / 2;
    const maxAmp = Math.max(6, midY - 4);

    // Bare silence thread
    ctx.save();
    ctx.strokeStyle = quiet;
    ctx.globalAlpha = 0.45;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(0, midY);
    ctx.lineTo(width, midY);
    ctx.stroke();
    ctx.restore();

    const totalMs = s.safeDuration;
    for (const seg of s.segments) {
      const segDur = Math.max(100, seg.end_ms - seg.start_ms);
      const peaks = seg.peaks.length > 0 ? seg.peaks : [0.35];
      const bucketMs = segDur / peaks.length;
      ctx.fillStyle = seg.who === 'customer' ? person : agent;

      for (let i = 0; i < peaks.length; i++) {
        const p = clamp(peaks[i] ?? 0, 0, 1);
        if (p <= 0.01) continue;
        const x0 = ((seg.start_ms + i * bucketMs) / totalMs) * width;
        const x1 = ((seg.start_ms + (i + 1) * bucketMs) / totalMs) * width;
        const barW = Math.max(2, Math.min(6, x1 - x0 - 1));
        const barH = Math.max(2, p * maxAmp);
        const y = seg.who === 'customer' ? midY - barH : midY + 1;
        ctx.beginPath();
        ctx.roundRect(x0, y, barW, barH, Math.min(1.5, barW / 2));
        ctx.fill();
      }
    }

    if (s.hasExplicitPos) {
      const px = clamp((s.currentPos / totalMs) * width, 0, width - 2);
      ctx.fillStyle = text;
      ctx.fillRect(px, 2, 2, height - 4);
    }
  };

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;

    const readSize = () => {
      const w = canvas.clientWidth;
      const h = canvas.clientHeight;
      if (w > 0 && h > 0) sizeRef.current = { width: w, height: h };
    };
    readThemeColors(canvas);
    readSize();
    drawRef.current(true);

    const onResize = () => {
      readSize();
      drawRef.current(true);
    };
    window.addEventListener('resize', onResize, { passive: true });
    return () => window.removeEventListener('resize', onResize);
  }, []);

  useEffect(() => {
    const el = wrapRef.current;
    if (!el || typeof IntersectionObserver === 'undefined') return;
    const io = new IntersectionObserver(
      (entries) => {
        const nowVisible = entries.some((e) => e.isIntersecting);
        const becameVisible = !visibleRef.current && nowVisible;
        visibleRef.current = nowVisible;
        if (becameVisible && !stateRef.current.live) drawRef.current();
      },
      { threshold: 0.01 },
    );
    io.observe(el);
    return () => io.disconnect();
  }, []);

  useEffect(() => {
    if (typeof document === 'undefined') return;
    const onVis = () => {
      const wasHidden = hiddenRef.current;
      hiddenRef.current = document.visibilityState === 'hidden';
      if (wasHidden && !hiddenRef.current) drawRef.current();
    };
    document.addEventListener('visibilitychange', onVis);
    return () => document.removeEventListener('visibilitychange', onVis);
  }, []);

  useEffect(() => {
    drawRef.current();
  }, [segments, safeDuration, currentPos, hasExplicitPos]);

  useEffect(() => {
    if (!live) return;
    const reduceMotion = typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    const intervalMs = reduceMotion ? REDUCED_FRAME_MS : LIVE_FRAME_MS;
    const timer = window.setInterval(() => drawRef.current(), intervalMs);
    return () => window.clearInterval(timer);
  }, [live]);

  const handleKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (!onSeek) return;
    let delta = 0;
    if (e.key === 'ArrowRight' || e.key === 'ArrowUp') delta = STEP_SEEK_MS;
    else if (e.key === 'ArrowLeft' || e.key === 'ArrowDown') delta = -STEP_SEEK_MS;
    else if (e.key === 'Home') {
      e.preventDefault();
      onSeek(0);
      return;
    } else if (e.key === 'End') {
      e.preventDefault();
      onSeek(safeDuration);
      return;
    }
    if (delta !== 0) {
      e.preventDefault();
      onSeek(clamp(currentPos + delta, 0, safeDuration));
    }
  };

  const handlePointerDown = (e: PointerEvent<HTMLCanvasElement>) => {
    if (!onSeek) return;
    const rect = e.currentTarget.getBoundingClientRect();
    if (rect.width <= 0) return;
    const ratio = clamp((e.clientX - rect.left) / rect.width, 0, 1);
    onSeek(Math.round(ratio * safeDuration));
  };

  return (
    <div
      ref={wrapRef}
      className="voiceline"
      role="slider"
      tabIndex={0}
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={safeDuration}
      aria-valuenow={currentPos}
      aria-valuetext={valueText}
      onKeyDown={handleKeyDown}
    >
      <canvas ref={canvasRef} className="voiceline-canvas" onPointerDown={handlePointerDown} />
      <span className="sr-only" aria-live="polite" aria-atomic="true">
        {announcement}
      </span>
    </div>
  );
}
