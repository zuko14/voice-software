import sharp from 'sharp';
import { AppError } from '../lib/errors.ts';

export type Tile = { jpeg: Buffer; box: { x: number; y: number; w: number; h: number } }; // fractions of the original

const MAX_SIDE = 2200;
const MAX_INPUT_PIXELS = 40_000_000;
const ALLOWED_IMAGE_FORMATS = new Set(['jpeg', 'png', 'webp', 'heif']);
const DARK_MEAN_THRESHOLD = 55;
const BLUR_LAP_VAR_THRESHOLD = 120;
const OVERLAP_ROW_THRESHOLD = 40;
const ROWS_PER_TILE = 25;
const TILE_PAD = 0.05; // 5% above and below split -> 10% overlap between adjacent tiles

function isHeicBytes(buf: Buffer): boolean {
  if (buf.length < 12) return false;
  if (buf.subarray(4, 8).toString('ascii') !== 'ftyp') return false;
  const brand = buf.subarray(8, 12).toString('ascii').toLowerCase();
  return ['heic', 'heix', 'hevc', 'hevx', 'mif1', 'msf1', 'heim', 'heis', 'avic'].includes(brand);
}

/** Magic-byte allowlist for register photos (JPEG, PNG, WebP, HEIC/HEIF). Rejects SVG, executables, and scripts. */
export function isAllowedPhotoMagic(buf: Buffer): boolean {
  if (buf.length < 12) return false;
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return true; // JPEG
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47 && buf[4] === 0x0d && buf[5] === 0x0a && buf[6] === 0x1a && buf[7] === 0x0a) return true; // PNG
  if (buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP') return true; // WebP
  return isHeicBytes(buf);
}

function meanBrightness(pixels: Buffer): number {
  let sum = 0;
  for (let i = 0; i < pixels.length; i++) sum += pixels[i]!;
  return pixels.length > 0 ? sum / pixels.length : 0;
}

function laplacianVariance(pixels: Buffer, w: number, h: number): number {
  if (w < 3 || h < 3) return 0;
  let sum = 0;
  let sq = 0;
  let n = 0;
  for (let y = 1; y < h - 1; y++) {
    const row = y * w;
    for (let x = 1; x < w - 1; x++) {
      const lap =
        pixels[row - w + x]! +
        pixels[row + w + x]! +
        pixels[row + x - 1]! +
        pixels[row + x + 1]! -
        4 * pixels[row + x]!;
      sum += lap;
      sq += lap * lap;
      n++;
    }
  }
  if (n === 0) return 0;
  const mean = sum / n;
  return sq / n - mean * mean;
}

function countTextRows(pixels: Buffer, w: number, h: number): number {
  if (w < 10 || h < 10) return 0;
  const x0 = Math.floor(w * 0.05);
  const x1 = Math.floor(w * 0.95);
  const span = Math.max(1, x1 - x0);
  const rowEdge = new Float64Array(h);
  let total = 0;
  for (let y = 0; y < h; y++) {
    let e = 0;
    const off = y * w;
    for (let x = x0 + 1; x < x1; x++) {
      e += Math.abs(pixels[off + x]! - pixels[off + x - 1]!);
    }
    const avg = e / span;
    rowEdge[y] = avg;
    total += avg;
  }
  const thr = Math.max(2, (total / h) * 0.6);
  let bands = 0;
  let inBand = false;
  let bandLen = 0;
  let gap = 0;
  for (let y = 0; y < h; y++) {
    if (rowEdge[y]! > thr) {
      if (!inBand) {
        inBand = true;
        bandLen = 1;
      } else {
        bandLen++;
      }
      gap = 0;
    } else if (inBand) {
      gap++;
      if (gap >= 3) {
        if (bandLen >= 3) bands++;
        inBand = false;
        bandLen = 0;
      }
    }
  }
  if (inBand && bandLen >= 3) bands++;
  return bands;
}

/**
 * Prepares a register photo: EXIF auto-orient, longest side <= 2200 px, grayscale, normalized contrast,
 * quality warnings (blurry/dark/small), and vertical tiling with 10% overlap when > 40 rows are detected.
 */
export async function prepare(photo: Buffer): Promise<{ tiles: Tile[]; warnings: Array<'blurry' | 'dark' | 'small'> }> {
  const heic = isHeicBytes(photo);
  if (!isAllowedPhotoMagic(photo)) {
    throw new AppError('unsupported_file', 'Could not read that photo. Upload a clear JPG, PNG, or WebP image.');
  }
  let rawGray: Buffer;
  let normGray: Buffer;
  let width: number;
  let height: number;

  try {
    const meta = await sharp(photo, { limitInputPixels: MAX_INPUT_PIXELS }).metadata();
    if (!meta.format || !ALLOWED_IMAGE_FORMATS.has(meta.format)) {
      throw new AppError('unsupported_file', 'Could not read that photo. Upload a clear JPG, PNG, or WebP image.');
    }
    if ((meta.width ?? 0) * (meta.height ?? 0) > MAX_INPUT_PIXELS) {
      throw new AppError('unsupported_file', 'That photo has too many pixels to process safely.');
    }
    const base = sharp(photo, { limitInputPixels: MAX_INPUT_PIXELS })
      .rotate()
      .resize(MAX_SIDE, MAX_SIDE, { fit: 'inside', withoutEnlargement: true })
      .grayscale();

    const rawRes = await base.clone().raw().toBuffer({ resolveWithObject: true });
    rawGray = rawRes.data;
    width = rawRes.info.width;
    height = rawRes.info.height;

    const normRes = await sharp(rawGray, { raw: { width, height, channels: 1 } })
      .normalise()
      .grayscale()
      .raw()
      .toBuffer({ resolveWithObject: true });
    normGray = normRes.data;
  } catch (e) {
    if (e instanceof AppError) throw e;
    const msg = e instanceof Error ? e.message : String(e);
    if (heic || /heif|heic/i.test(msg)) {
      throw new AppError(
        'unsupported_file',
        'This HEIC photo could not be decoded on this server. Convert it to JPG or PNG and upload again.',
      );
    }
    throw new AppError('unsupported_file', 'Could not read that photo. Upload a clear JPG, PNG, or WebP image.');
  }

  const warnings: Array<'blurry' | 'dark' | 'small'> = [];
  if (Math.max(width, height) < 600 || Math.min(width, height) < 400) {
    warnings.push('small');
  }
  if (meanBrightness(rawGray) < DARK_MEAN_THRESHOLD) {
    warnings.push('dark');
  }
  if (laplacianVariance(normGray, width, height) < BLUR_LAP_VAR_THRESHOLD) {
    warnings.push('blurry');
  }

  const detectedRows = countTextRows(normGray, width, height);
  const normImg = sharp(normGray, { raw: { width, height, channels: 1 } }).toColourspace('b-w');

  if (detectedRows <= OVERLAP_ROW_THRESHOLD) {
    const jpeg = await normImg.jpeg({ quality: 88 }).toBuffer();
    return { tiles: [{ jpeg, box: { x: 0, y: 0, w: 1, h: 1 } }], warnings };
  }

  const nTiles = Math.max(2, Math.ceil(detectedRows / ROWS_PER_TILE));
  const tiles: Tile[] = [];
  for (let i = 0; i < nTiles; i++) {
    const yStartFrac = Math.max(0, i / nTiles - (i > 0 ? TILE_PAD : 0));
    const yEndFrac = Math.min(1, (i + 1) / nTiles + (i < nTiles - 1 ? TILE_PAD : 0));
    const top = Math.floor(yStartFrac * height);
    const bottom = Math.ceil(yEndFrac * height);
    const tileH = Math.max(1, bottom - top);

    const jpeg = await normImg
      .clone()
      .extract({ left: 0, top, width, height: tileH })
      .jpeg({ quality: 88 })
      .toBuffer();

    tiles.push({
      jpeg,
      box: { x: 0, y: top / height, w: 1, h: tileH / height },
    });
  }

  return { tiles, warnings };
}
