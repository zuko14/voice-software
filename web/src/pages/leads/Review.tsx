import { useQueryClient } from '@tanstack/react-query';
import { Link, useParams } from '@tanstack/react-router';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { z } from 'zod';
import { OcrRow, OcrRowPage } from '@contracts/api.ts';
import { Ok } from '@contracts/common.ts';
import { UiError, call } from '../../api.ts';
import { t } from '../../i18n/en.ts';
import { l } from '../../i18n/leads-en.ts';
import { Button, Field } from '../../ui/controls.tsx';
import { DigitBoxes } from '../../ui/DigitBoxes.tsx';

type Row = z.infer<typeof OcrRow>;

function initialDigits(row: Row): string {
  if (row.phone_candidate) return row.phone_candidate.replace(/[^0-9?]/g, '').slice(0, 10);
  if (row.phone_e164?.startsWith('+91')) return row.phone_e164.slice(3, 13);
  return '';
}

export function ReviewPage() {
  const { batch } = useParams({ strict: false }) as { batch: string };
  const qc = useQueryClient();

  const [queue, setQueue] = useState<Row[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [loadError, setLoadError] = useState<unknown>(null);
  const [reviewedCount, setReviewedCount] = useState(0);
  const [digits, setDigits] = useState('');
  const [name, setName] = useState('');
  const [errMsg, setErrMsg] = useState('');
  const [notice, setNotice] = useState('');
  const [fullPhoto, setFullPhoto] = useState(false);
  const [natSize, setNatSize] = useState<{ w: number; h: number } | null>(null);

  const preloaded = useRef(new Set<string>());
  const fetchingNext = useRef(false);
  const batchGen = useRef(0);
  const current = queue[0] ?? null;

  const loadInitial = useCallback(async () => {
    const gen = ++batchGen.current;
    preloaded.current.clear();
    fetchingNext.current = false;
    setLoading(true);
    setLoadingMore(false);
    setLoadError(null);
    setNotice('');
    try {
      const page = await call('GET', `/api/v1/lead-batches/${batch}/rows?limit=50`, OcrRowPage);
      if (gen !== batchGen.current) return;
      setQueue(page.items);
      setNextCursor(page.next_cursor);
      setReviewedCount(0);
    } catch (e) {
      if (gen !== batchGen.current) return;
      setLoadError(e);
    } finally {
      if (gen === batchGen.current) setLoading(false);
    }
  }, [batch]);

  useEffect(() => {
    void loadInitial();
  }, [loadInitial]);

  // Sync editor inputs whenever the active front row changes
  useEffect(() => {
    if (!current) return;
    setDigits(initialDigits(current));
    setName(current.name);
    setErrMsg('');
  }, [current?.id]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    setNatSize(null);
  }, [current?.image_url]);

  // Preload the next two images ahead so advancing between rows has zero wait
  useEffect(() => {
    for (const r of queue.slice(1, 3)) {
      if (r.image_url && !preloaded.current.has(r.image_url)) {
        preloaded.current.add(r.image_url);
        const img = new Image();
        img.src = r.image_url;
      }
    }
  }, [queue]);

  // Fetch the next page in background when <= 10 rows remain
  useEffect(() => {
    if (!nextCursor || queue.length > 10 || fetchingNext.current) return;
    const gen = batchGen.current;
    fetchingNext.current = true;
    setLoadingMore(true);
    void call('GET', `/api/v1/lead-batches/${batch}/rows?limit=50&cursor=${encodeURIComponent(nextCursor)}`, OcrRowPage)
      .then((page) => {
        if (gen !== batchGen.current) return;
        setQueue((prev) => {
          const seen = new Set(prev.map((x) => x.id));
          return [...prev, ...page.items.filter((x) => !seen.has(x.id))];
        });
        setNextCursor(page.next_cursor);
      })
      .catch(() => {})
      .finally(() => {
        if (gen === batchGen.current) {
          fetchingNext.current = false;
          setLoadingMore(false);
        }
      });
  }, [batch, nextCursor, queue.length]);

  const sendDecision = useCallback(
    (row: Row, payload: { action: 'accept'; phone: string; name: string } | { action: 'reject' }) => {
      setNotice('');
      setQueue((prev) => prev.filter((x) => x.id !== row.id));
      setReviewedCount((n) => n + 1);

      void call('POST', `/api/v1/ocr-rows/${row.id}/decision`, Ok, payload)
        .then(() => {
          void qc.invalidateQueries({ queryKey: ['lead-batches'] });
          void qc.invalidateQueries({ queryKey: ['leads'] });
        })
        .catch((e) => {
          if (e instanceof UiError && e.code === 'conflict') {
            setNotice(l.review.alreadyDecided);
            return;
          }
          // Restore row so nothing is lost on transient failure
          setQueue((prev) => [row, ...prev]);
          setReviewedCount((n) => Math.max(0, n - 1));
          setErrMsg(e instanceof UiError ? e.message : t.errors.generic);
        });
    },
    [qc],
  );

  const accept = useCallback(() => {
    if (!current) return;
    const clean = digits.replace(/\D/g, '');
    if (!/^[6-9]\d{9}$/.test(clean)) {
      setErrMsg(l.review.invalidPhone);
      return;
    }
    sendDecision(current, { action: 'accept', phone: clean, name: name.trim() });
  }, [current, digits, name, sendDecision]);

  const reject = useCallback(() => {
    if (!current) return;
    sendDecision(current, { action: 'reject' });
  }, [current, sendDecision]);

  // Global keyboard shortcuts while reviewing: Escape rejects (unless a dialog is open)
  useEffect(() => {
    if (!current) return;
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key === 'Escape') {
        if (e.defaultPrevented || document.querySelector('dialog[open]')) return;
        e.preventDefault();
        reject();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [current, reject]);

  const totalKnown = reviewedCount + queue.length;
  const attrs = current ? Object.entries(current.attributes) : [];
  const crop = current?.bbox && !fullPhoto && natSize && natSize.w > 0 && natSize.h > 0
    ? (() => {
        const b = current.bbox;
        const px = Math.max(0, b.x - 0.03);
        const py = Math.max(0, b.y - Math.max(0.03, b.h * 0.6));
        const pw = Math.max(0.05, Math.min(1 - px, b.w + 0.06));
        const ph = Math.max(0.05, Math.min(1 - py, b.h + Math.max(0.06, b.h * 1.2)));
        const ratio = (pw * natSize.w) / (ph * natSize.h);
        return { b, px, py, pw, ph, ratio };
      })()
    : null;

  return (
    <div className="stack">
      <div className="row" style={{ justifyContent: 'space-between' }}>
        <h1>{l.review.title}</h1>
        <Link to="/app/leads">{l.review.back}</Link>
      </div>

      {notice && <p role="status" className="small quiet" style={{ margin: 0 }}>{notice}</p>}

      {(loading || (!current && loadingMore)) && <p role="status" className="quiet">{t.errors.loading}</p>}

      {!loading && loadError != null && (
        <div role="alert" className="pane stack" style={{ padding: 'var(--pad)' }}>
          <p style={{ margin: 0 }}>{loadError instanceof UiError ? loadError.message : t.errors.generic}</p>
          <div><Button onClick={() => void loadInitial()}>{t.errors.retry}</Button></div>
        </div>
      )}

      {!loading && !loadingMore && loadError == null && !current && (
        <section className="pane stack" style={{ padding: 24 }}>
          <h2>{l.review.doneTitle}</h2>
          <p className="quiet" style={{ margin: 0 }}>{l.review.doneLine}</p>
          <div><Link className="btn btn-primary" to="/app/leads">{l.review.back}</Link></div>
        </section>
      )}

      {!loading && current && (
        <section className="pane stack review-card" style={{ padding: 'var(--pad)' }} aria-label={l.review.title}>
          <div className="row" style={{ justifyContent: 'space-between' }}>
            <span className="small quiet nums">{l.review.progress(reviewedCount + 1, totalKnown)}{nextCursor ? '+' : ''}</span>
            {current.bbox && (
              <Button type="button" onClick={() => setFullPhoto((v) => !v)}>
                {fullPhoto ? l.review.cropPhoto : l.review.fullPhoto}
              </Button>
            )}
          </div>

          <div className="review-photo">
            {crop ? (
              <div
                className="review-crop"
                style={{ aspectRatio: String(crop.ratio), width: '100%', maxWidth: `${Math.round(220 * crop.ratio)}px` }}
              >
                <img
                  src={current.image_url}
                  alt={l.review.photoAlt}
                  onLoad={(e) => setNatSize({ w: e.currentTarget.naturalWidth, h: e.currentTarget.naturalHeight })}
                  style={{
                    left: `${(-crop.px / crop.pw) * 100}%`,
                    top: `${(-crop.py / crop.ph) * 100}%`,
                    width: `${(1 / crop.pw) * 100}%`,
                    height: `${(1 / crop.ph) * 100}%`,
                  }}
                />
                <div
                  aria-hidden="true"
                  className="review-bbox"
                  style={{
                    left: `${((crop.b.x - crop.px) / crop.pw) * 100}%`,
                    top: `${((crop.b.y - crop.py) / crop.ph) * 100}%`,
                    width: `${(crop.b.w / crop.pw) * 100}%`,
                    height: `${(crop.b.h / crop.ph) * 100}%`,
                  }}
                />
              </div>
            ) : (
              <div className="review-frame">
                <img
                  src={current.image_url}
                  alt={l.review.photoAlt}
                  onLoad={(e) => setNatSize({ w: e.currentTarget.naturalWidth, h: e.currentTarget.naturalHeight })}
                />
                {current.bbox && (
                  <div
                    aria-hidden="true"
                    className="review-bbox"
                    style={{
                      left: `${current.bbox.x * 100}%`,
                      top: `${current.bbox.y * 100}%`,
                      width: `${current.bbox.w * 100}%`,
                      height: `${current.bbox.h * 100}%`,
                    }}
                  />
                )}
              </div>
            )}
          </div>

          <div className="stack" style={{ gap: 8 }}>
            <label className="small" style={{ fontWeight: 600 }}>{l.review.digitsLabel}</label>
            <DigitBoxes
              key={current.id}
              value={digits}
              onChange={setDigits}
              confidence={current.digit_confidence}
              label={l.review.digitsLabel}
              onEnter={accept}
              autoFocus
            />
          </div>

          <Field
            label={l.review.nameLabel}
            value={name}
            onChange={(e) => setName(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault();
                accept();
              }
            }}
          />

          {(current.raw_text || attrs.length > 0) && (
            <p className="small quiet" style={{ margin: 0 }}>
              {current.raw_text && <>{l.review.rawLabel} {current.raw_text}</>}
              {attrs.length > 0 && ` · ${attrs.map(([k, v]) => `${k}: ${v}`).join(' · ')}`}
            </p>
          )}

          {errMsg && <p role="alert" className="notice" style={{ margin: 0 }}>{errMsg}</p>}

          <div className="row">
            <Button type="button" kind="primary" onClick={accept}>{l.review.accept}</Button>
            <Button type="button" kind="danger" onClick={reject}>{l.review.reject}</Button>
          </div>
          <p className="small quiet" style={{ margin: 0 }}>{l.review.help}</p>
        </section>
      )}
    </div>
  );
}
