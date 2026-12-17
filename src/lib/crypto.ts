import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { Db } from '../db/client.ts';

function key(b64: string): Buffer {
  const k = Buffer.from(b64, 'base64');
  if (k.length !== 32) throw new Error('encryption key must be 32 bytes');
  return k;
}

// AES-256-GCM. Output: base64(nonce 12 | tag 16 | ciphertext).
export function encrypt(plain: string, keyB64: string): string {
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', key(keyB64), iv);
  const ct = Buffer.concat([c.update(plain, 'utf8'), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), ct]).toString('base64');
}

export function decrypt(cipher: string, keyB64: string): string {
  const raw = Buffer.from(cipher, 'base64');
  if (raw.length < 28) throw new Error('ciphertext too short');
  const d = createDecipheriv('aes-256-gcm', key(keyB64), raw.subarray(0, 12));
  d.setAuthTag(raw.subarray(12, 28));
  return Buffer.concat([d.update(raw.subarray(28)), d.final()]).toString('utf8');
}

export const hmacHex = (k: string, data: string): string => createHmac('sha256', k).update(data).digest('hex');
export const sha256Hex = (s: string): string => createHash('sha256').update(s).digest('hex');

export function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

/** Atomically re-encrypts all rows in `public.secrets` from `oldKeyB64` to `newKeyB64`. */
export async function rotateEncryptionKey(db: Db, oldKeyB64: string, newKeyB64: string): Promise<number> {
  key(oldKeyB64);
  key(newKeyB64);
  return db.tx(async (tx) => {
    const rows = await tx.query<{ id: string; ciphertext: string }>(
      `select id, ciphertext from public.secrets order by id for update`,
    );
    for (const r of rows) {
      const plain = decrypt(r.ciphertext, oldKeyB64);
      const next = encrypt(plain, newKeyB64);
      await tx.query(`update public.secrets set ciphertext = $2 where id = $1`, [r.id, next]);
    }
    return rows.length;
  });
}
