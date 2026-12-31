import { Body, Controller, Headers, HttpCode, Post } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import { randomBytes } from 'node:crypto';
import { audit, db, fail, rows, sessionActor, withTenant } from '../../platform/database';
import { matchStep, seal, toBase32, unseal } from './totp';

async function staff(header: string | undefined) {
  const actor = await sessionActor(header?.replace(/^Bearer /, '') ?? '');
  if (!actor) throw fail(401, 'UNAUTHORIZED');
  if (actor.role === 'PATIENT') throw fail(403, 'FORBIDDEN');
  return actor;
}

@Controller('auth/mfa')
export class MfaController {
  /** Gives a new secret for the authenticator app. Refused once MFA is on. */
  @Post('setup')
  @HttpCode(200)
  async setup(@Headers('authorization') h?: string) {
    const me = await staff(h);
    const secret = randomBytes(20);
    const done = await db().execute(sql`update users set mfa_secret_enc=${seal(secret)}
      where id=${me.userId} and not mfa_enabled returning email`);
    const email = done.rows[0]?.email as string | undefined;
    if (!email) throw fail(409, 'INVALID_STATE');
    const base32 = toBase32(secret);
    return { secret: base32, uri: `otpauth://totp/Doc2U:${email}?secret=${base32}&issuer=Doc2U` };
  }

  @Post('enable')
  @HttpCode(204)
  async enable(@Body('code') code: string, @Headers('authorization') h?: string) {
    const me = await staff(h);
    const ok = await withTenant(me.hospitalId, async (tx) => {
      const [u] = await rows(tx, sql`select mfa_secret_enc from users where id=${me.userId}`);
      const step = u?.mfa_secret_enc ? matchStep(unseal(u.mfa_secret_enc), String(code)) : null;
      if (step !== null) {
        await tx.execute(
          sql`update users set mfa_enabled=true, mfa_last_step=${step} where id=${me.userId}`,
        );
      }
      await audit(tx, me, 'mfa.enable', me.userId, step === null ? 'DENIED' : 'SUCCESS');
      return step !== null;
    });
    if (!ok) throw fail(400, 'VALIDATION_ERROR');
  }
}
