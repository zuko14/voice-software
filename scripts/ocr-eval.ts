import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { readTable } from '../src/leads/csv.ts';
import { stripLeadingPrefix } from '../src/leads/align.ts';
import { nameSimilarity } from '../src/leads/dedupe.ts';
import { processRegisterPhoto } from '../src/leads/ocr-job.ts';
import type { Llm } from '../src/lib/deps.ts';
import { loadEnv } from '../src/lib/env.ts';
import { createLlm } from '../src/llm/openrouter.ts';

export type TruthRow = { file: string; phone: string; name: string };

export type OcrEvalReport = {
  photos: number;
  totalRows: number;
  autoAccepted: number;
  needsReview: number;
  duplicate: number;
  invalid: number;
  autoAcceptedDigitAccuracy: number;
  reviewRate: number;
  usdMicrosPerPhoto: number;
  paisePerPhoto: number;
};

async function parseTruthCsv(bytes: Buffer): Promise<TruthRow[]> {
  const rows: string[][] = [];
  for await (const r of readTable(bytes, 'csv')) rows.push(r);
  if (rows.length === 0) return [];

  const header = rows[0]!.map((h) => h.trim().toLowerCase());
  const fileIdx = header.findIndex((h) => h === 'file' || h === 'image' || h === 'photo');
  const phoneIdx = header.findIndex((h) => h === 'phone' || h === 'mobile' || h === 'phone_digits');
  const nameIdx = header.findIndex((h) => h === 'name');

  const fCol = fileIdx >= 0 ? fileIdx : 0;
  const pCol = phoneIdx >= 0 ? phoneIdx : 1;
  const nCol = nameIdx >= 0 ? nameIdx : 2;
  const start = fileIdx >= 0 || phoneIdx >= 0 ? 1 : 0;

  const out: TruthRow[] = [];
  for (let i = start; i < rows.length; i++) {
    const r = rows[i]!;
    const file = (r[fCol] ?? '').trim();
    const phone = stripLeadingPrefix((r[pCol] ?? '').trim());
    const name = (r[nCol] ?? '').trim();
    if (file && phone) out.push({ file, phone, name });
  }
  return out;
}

function matchingDigits(a: string, b: string): number {
  const len = Math.min(a.length, b.length);
  let match = 0;
  for (let i = 0; i < len; i++) {
    if (a[i] === b[i]) match++;
  }
  return match;
}

/** Evaluates all register photos listed in `<folder>/truth.csv` and computes accuracy, review rate, and cost per photo. */
export async function evaluateOcrFolder(
  folder: string,
  o: { llm: Llm; models: string[]; fxUsdInr?: number },
): Promise<OcrEvalReport> {
  const truthBytes = readFileSync(join(folder, 'truth.csv'));
  const truthRows = await parseTruthCsv(truthBytes);
  const byFile = new Map<string, TruthRow[]>();
  for (const t of truthRows) {
    const arr = byFile.get(t.file) ?? [];
    arr.push(t);
    byFile.set(t.file, arr);
  }

  let totalUsdMicros = 0;
  const trackingLlm: Llm = {
    stream: o.llm.stream.bind(o.llm),
    embed: o.llm.embed.bind(o.llm),
    generationCost: o.llm.generationCost.bind(o.llm),
    async json(req) {
      const res = await o.llm.json(req);
      if (res.usage.usd_micros !== null) totalUsdMicros += res.usage.usd_micros;
      return res;
    },
  };

  let totalRows = 0;
  let autoAccepted = 0;
  let needsReview = 0;
  let duplicate = 0;
  let invalid = 0;
  let matchedDigits = 0;
  let totalAutoDigits = 0;

  for (const [file, expectedRows] of byFile.entries()) {
    const photoBytes = readFileSync(join(folder, file));
    const res = await processRegisterPhoto({
      llm: trackingLlm,
      models: o.models,
      tenantId: null,
      photoBytes,
    });

    const usedTruth = new Set<number>();
    for (const r of res.rows) {
      totalRows++;
      if (r.status === 'auto_accepted') {
        autoAccepted++;
        totalAutoDigits += 10;

        // Match to best unused ground-truth row for this photo
        let bestIdx = -1;
        let bestScore = -1;
        for (let i = 0; i < expectedRows.length; i++) {
          if (usedTruth.has(i)) continue;
          const t = expectedRows[i]!;
          const dMatch = matchingDigits(r.phone_candidate, t.phone);
          const nSim = r.name && t.name ? nameSimilarity(r.name, t.name) : 0;
          const score = dMatch * 10 + nSim;
          if (score > bestScore) {
            bestScore = score;
            bestIdx = i;
          }
        }
        if (bestIdx >= 0) {
          usedTruth.add(bestIdx);
          matchedDigits += matchingDigits(r.phone_candidate, expectedRows[bestIdx]!.phone);
        }
      } else if (r.status === 'needs_review') {
        needsReview++;
      } else if (r.status === 'duplicate') {
        duplicate++;
      } else {
        invalid++;
      }
    }
  }

  const photos = byFile.size;
  const fx = o.fxUsdInr ?? 92;
  const usdMicrosPerPhoto = photos > 0 ? Math.round(totalUsdMicros / photos) : 0;
  const paisePerPhoto = Number(((usdMicrosPerPhoto * fx) / 10_000).toFixed(4));

  return {
    photos,
    totalRows,
    autoAccepted,
    needsReview,
    duplicate,
    invalid,
    autoAcceptedDigitAccuracy: totalAutoDigits > 0 ? matchedDigits / totalAutoDigits : 1,
    reviewRate: totalRows > 0 ? needsReview / totalRows : 0,
    usdMicrosPerPhoto,
    paisePerPhoto,
  };
}

async function main(): Promise<void> {
  const folder = process.argv[2];
  if (!folder) {
    console.error('Usage: node --env-file=.env scripts/ocr-eval.ts <folder>');
    process.exit(1);
  }
  const env = loadEnv({
    SERVICE: 'worker',
    PUBLIC_WEB_URL: 'https://localhost',
    PUBLIC_VOICE_URL: 'https://localhost',
    DATABASE_URL: 'postgres://unused',
    SUPABASE_URL: 'https://localhost',
    SUPABASE_SERVICE_ROLE_KEY: 'unused',
    ENCRYPTION_KEY: Buffer.alloc(32, 1).toString('base64'),
    STREAM_SIGNING_KEY: 'unused',
    SARVAM_API_KEY: 'unused',
    DEEPGRAM_API_KEY: 'unused',
    ...process.env,
  });

  const llm = createLlm(env, { add: () => {}, flush: async () => {} });
  const r = await evaluateOcrFolder(folder, { llm, models: env.LLM_VISION_MODELS });
  console.log(`Photos: ${r.photos}, Rows: ${r.totalRows} (auto: ${r.autoAccepted}, review: ${r.needsReview}, dup: ${r.duplicate}, invalid: ${r.invalid})`);
  console.log(`Auto-accepted digit accuracy: ${(r.autoAcceptedDigitAccuracy * 100).toFixed(2)}% (target >= 99.50%)`);
  console.log(`Review rate: ${(r.reviewRate * 100).toFixed(2)}% (target <= 20.00%)`);
  console.log(`Cost per photo: $${(r.usdMicrosPerPhoto / 1_000_000).toFixed(5)} (₹${(r.paisePerPhoto / 100).toFixed(2)})`);
}

if (import.meta.main) {
  main().catch((e) => {
    console.error(e instanceof Error ? e.message : String(e));
    process.exit(1);
  });
}
