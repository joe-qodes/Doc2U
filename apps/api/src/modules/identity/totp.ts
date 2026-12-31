import { createCipheriv, createDecipheriv, createHmac, randomBytes } from 'node:crypto';

const BASE32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

export const toBase32 = (bytes: Buffer) => {
  const bits = [...bytes].map((b) => b.toString(2).padStart(8, '0')).join('');
  return (bits.match(/.{1,5}/g) ?? []).map((c) => BASE32[parseInt(c.padEnd(5, '0'), 2)]).join('');
};

/** RFC 6238 code (SHA-1, 6 digits) for one 30-second step. */
export function totp(secret: Buffer, step: number): string {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const mac = createHmac('sha1', secret).update(counter).digest();
  const value = mac.readUInt32BE(mac[mac.length - 1]! & 15) & 0x7fffffff;
  return String(value % 1_000_000).padStart(6, '0');
}

/** The step the code belongs to (one step of clock drift allowed), or null. */
export function matchStep(secret: Buffer, code: string, now = Date.now()): number | null {
  const current = Math.floor(now / 30_000);
  return [current - 1, current, current + 1].find((s) => totp(secret, s) === code) ?? null;
}

const key = () => {
  const k = Buffer.from(process.env.MFA_KEY ?? '', 'base64');
  if (k.length !== 32) throw new Error('MFA_KEY must be 32 bytes, base64');
  return k;
};

export function seal(secret: Buffer): string {
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', key(), iv);
  const data = Buffer.concat([c.update(secret), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), data]).toString('base64');
}

export function unseal(sealed: string): Buffer {
  const raw = Buffer.from(sealed, 'base64');
  const d = createDecipheriv('aes-256-gcm', key(), raw.subarray(0, 12));
  d.setAuthTag(raw.subarray(12, 28));
  return Buffer.concat([d.update(raw.subarray(28)), d.final()]);
}
