/* eslint-disable @typescript-eslint/no-explicit-any -- untyped SQL rows and driver internals */
import { HttpException } from '@nestjs/common';
import { createHash, randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';

// Created on first use: main.ts loads .env after the imports run.
let client: ReturnType<typeof drizzle> | undefined;
export const db = () => {
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is not set');
  return (client ??= drizzle(process.env.DATABASE_URL));
};
export type Tx = Parameters<Parameters<ReturnType<typeof drizzle>['transaction']>[0]>[0];
export type Ctx = { userId: string; hospitalId: string; role: string; deviceId?: string };

export const fail = (status: number, code: string) =>
  new HttpException({ code, message: code, request_id: randomUUID() }, status);
export const sha = (s: string) => createHash('sha256').update(s).digest('hex');
export const rows = async (tx: Tx, q: ReturnType<typeof sql>) =>
  (await tx.execute(q)).rows as any[];

export const withTenant = <T>(hospitalId: string, work: (tx: Tx) => Promise<T>) =>
  db().transaction(async (tx) => {
    await tx.execute(sql`select set_config('app.hospital_id', ${hospitalId}, true)`);
    return work(tx);
  });

export const audit = (tx: Tx, c: Ctx, action: string, resource: string, outcome = 'SUCCESS') =>
  tx.execute(sql`insert into audit_events(hospital_id,actor_id,action,resource,outcome,request_id)
    values (${c.hospitalId},${c.userId},${action},${resource},${outcome},${randomUUID()})`);

// The signed-in user behind a session token, or null. Role and hospital come from the database only.
export const sessionActor = (token: string): Promise<Ctx | null> =>
  db().transaction(async (tx) => {
    const [s] = await rows(
      tx,
      sql`select s.* from sessions s join users u on u.id=s.user_id and u.status='ACTIVE'
        left join devices d on d.id=s.device_id
        where d.revoked_at is null and s.token_hash=${sha(token)} and s.expires_at>now()`,
    );
    if (!s) return null;
    await tx.execute(sql`select set_config('app.user_id', ${s.user_id}, true)`);
    const [m] = await rows(
      tx,
      sql`select role from memberships where id=${s.membership_id} and status='ACTIVE'`,
    );
    return m
      ? {
          userId: s.user_id,
          hospitalId: s.hospital_id,
          role: m.role,
          deviceId: s.device_id ?? undefined,
        }
      : null;
  });

export async function auth(header: string | undefined, role: string): Promise<Ctx> {
  const token = header?.replace(/^Bearer /, '');
  if (!token) throw fail(401, 'UNAUTHORIZED');
  const c = await sessionActor(token);
  if (!c) throw fail(401, 'UNAUTHORIZED');
  if (c.role !== role) {
    await withTenant(c.hospitalId, (tx) => audit(tx, c, 'access', role, 'DENIED'));
    throw fail(403, 'FORBIDDEN');
  }
  return c;
}
