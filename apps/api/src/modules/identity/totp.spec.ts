import { describe, expect, it } from 'vitest';
import { matchStep, toBase32, totp } from './totp';

const secret = Buffer.from('12345678901234567890');

describe('totp', () => {
  it('matches the RFC 6238 test values', () => {
    expect(totp(secret, 1)).toBe('287082');
    expect(totp(secret, Math.floor(1111111109 / 30))).toBe('081804');
    expect(toBase32(secret)).toBe('GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ');
  });
  it('allows one step of drift and no more', () => {
    expect(matchStep(secret, totp(secret, 100), 101 * 30_000)).toBe(100);
    expect(matchStep(secret, totp(secret, 100), 102 * 30_000)).toBeNull();
  });
});
