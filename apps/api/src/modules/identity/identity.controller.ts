import { Body, Controller, Headers, HttpCode, Post } from '@nestjs/common';
import { hash, verify } from '@node-rs/argon2';
import { randomBytes } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { db, fail, rows, sha } from '../../platform/database';

const dummy = hash('not-a-real-password');

@Controller('auth')
export class IdentityController {
  @Post('login')
  @HttpCode(200)
  async login(@Body() b: { email?: string; password?: string; platform?: string }) {
    if (typeof b?.email !== 'string' || typeof b?.password !== 'string')
      throw fail(401, 'UNAUTHORIZED');
    return db().transaction(async (tx) => {
      const [u] = await rows(
        tx,
        sql`select id,password_hash from users where email=${b.email!.toLowerCase()} and status='ACTIVE'`,
      );
      const ok = await verify(u?.password_hash ?? (await dummy), b.password!);
      if (!u || !ok) throw fail(401, 'UNAUTHORIZED');
      await tx.execute(sql`select set_config('app.user_id', ${u.id}, true)`);
      const [m] = await rows(
        tx,
        sql`select id,hospital_id,role from memberships where user_id=${u.id} and status='ACTIVE' order by id limit 1`,
      );
      if (!m) throw fail(401, 'UNAUTHORIZED');
      const token = randomBytes(32).toString('base64url');
      const platform = b.platform === 'ANDROID' ? 'ANDROID' : 'WEB';
      const [device] = await rows(
        tx,
        sql`insert into devices(user_id,platform) values (${u.id},${platform}) returning id`,
      );
      await tx.execute(sql`insert into sessions(token_hash,user_id,membership_id,hospital_id,expires_at,device_id)
        values (${sha(token)},${u.id},${m.id},${m.hospital_id},now()+interval '8 hours',${device.id})`);
      return { access_token: token, role: m.role, user_id: u.id };
    });
  }

  @Post('logout')
  @HttpCode(204)
  async logout(@Headers('authorization') h?: string) {
    await db().execute(
      sql`delete from sessions where token_hash=${sha(h?.replace(/^Bearer /, '') ?? '')}`,
    );
  }
}
