/* eslint-disable @typescript-eslint/no-explicit-any -- untyped SQL rows and driver internals */
// Needs a freshly migrated database: set TEST_DATABASE_ADMIN_URL and TEST_DATABASE_URL.
import 'reflect-metadata';
import assert from 'node:assert/strict';
import { SEED_IDS } from '@doc2u/contracts';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { WsAdapter } from '@nestjs/platform-ws';
import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import { afterAll, beforeAll, describe, test } from 'vitest';
import { seed } from '../../../db/seed';
import { AppModule } from '../../app.module';
import { ApiExceptionFilter } from '../../common/http-exception.filter';
import { db } from '../../platform/database';
import { toBase32, totp, unseal } from '../identity/totp';
import { applyLimits } from '../../platform/rate-limit';

const { TEST_DATABASE_ADMIN_URL: adminUrl, TEST_DATABASE_URL: appUrl } = process.env;
const password = 'local-test-only';

describe.skipIf(!adminUrl || !appUrl)('access and booking (PostgreSQL)', () => {
  let app: NestExpressApplication;
  let admin: ReturnType<typeof drizzle>;
  let base: string;
  let resetLimits: () => void;
  beforeAll(async () => {
    process.env.DATABASE_URL = appUrl;
    await seed(adminUrl!, password);
    admin = drizzle(adminUrl!);
    app = await NestFactory.create<NestExpressApplication>(AppModule, {
      logger: ['error'],
      bodyParser: false,
    });
    resetLimits = applyLimits(app);
    app.useBodyParser('json', { limit: '256kb' });
    app.useWebSocketAdapter(new WsAdapter(app));
    app.setGlobalPrefix('api/v1');
    app.useGlobalFilters(new ApiExceptionFilter());
    await app.listen(0, '127.0.0.1');
    base = (await app.getUrl()) + '/api/v1/';
  });
  afterAll(async () => {
    await app.close();
    await (db() as any).$client.end();
    await (admin as any).$client.end();
  });

  const call = async (
    method: string,
    path: string,
    token?: string,
    body?: object,
    headers: Record<string, string> = {},
  ) => {
    const r = await fetch(base + path, {
      method,
      body: body && JSON.stringify(body),
      headers: {
        'content-type': 'application/json',
        ...(token && { authorization: 'Bearer ' + token }),
        ...headers,
      },
    });
    return { status: r.status, body: (await r.json().catch(() => null)) as any };
  };
  const login = async (email: string) =>
    (await call('POST', 'auth/login', undefined, { email, password: password })).body
      .access_token as string;

  test('booking, isolation and roles', async () => {
    const [pa, pb, ca] = [
      await login('patient@a.test'),
      await login('patient@b.test'),
      await login('clinician@a.test'),
    ];
    const slot = (await call('GET', 'slots', pa)).body[0];
    const book = (key: string) =>
      call('POST', 'appointments', pa, { slot_id: slot.id }, { 'idempotency-key': key });

    assert.equal(
      (await call('POST', 'appointments', pb, { slot_id: slot.id }, { 'idempotency-key': 'x' }))
        .status,
      404,
    );
    const both = await Promise.all([book('k1'), book('k2')]);
    assert.deepEqual(both.map((r) => r.status).sort(), [201, 409]);
    const won = both.findIndex((r) => r.status === 201);
    const a = both[won].body;
    assert.equal((await book(['k1', 'k2'][won])).body.id, a.id);

    assert.equal(
      (await call('PATCH', `appointments/${a.id}`, pb, undefined, { 'if-match': '"1"' })).status,
      404,
    );
    // a second patient in the SAME hospital
    await admin.execute(sql`with u as (insert into users(email,password_hash) select 'other@a.test', password_hash from users where email='patient@a.test' returning id),
      m as (insert into memberships(hospital_id,user_id,role) select 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', id, 'PATIENT' from u)
      insert into patients(hospital_id,user_id,patient_number) select 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', id, 'P002' from u`);
    const other = await login('other@a.test');
    assert.equal(
      (await call('PATCH', `appointments/${a.id}`, other, undefined, { 'if-match': '"1"' })).status,
      404,
    );
    assert.deepEqual((await call('GET', 'appointments', other)).body, []);
    assert.equal((await call('GET', 'queue?date=' + slot.start_at.slice(0, 10), pa)).status, 403);
    const q = await call(
      'GET',
      'queue?date=' + new Date(slot.start_at).toISOString().slice(0, 10),
      ca,
    );
    assert.equal(q.body.length, 1);
    assert.equal((await call('PATCH', `appointments/${a.id}`, pa)).status, 428);
    assert.equal(
      (await call('PATCH', `appointments/${a.id}`, pa, undefined, { 'if-match': '"9"' })).status,
      412,
    );
    assert.equal(
      (await call('PATCH', `appointments/${a.id}`, pa, undefined, { 'if-match': '"1"' })).status,
      200,
    );
    assert.equal((await call('POST', 'auth/logout', pa)).status, 204);
    assert.equal((await call('GET', 'appointments', pa)).status, 401);
  });

  test('denials are audited', async () => {
    const r = await admin.execute(
      sql`select action, count(*)::int n from audit_events where outcome='DENIED' group by action`,
    );
    const n = Object.fromEntries(r.rows.map((x: any) => [x.action, x.n]));
    assert.deepEqual(n, { 'appointment.book': 1, 'appointment.cancel': 2, access: 1 });
  });

  test('real sign-in protects consultations and the waiting room', async () => {
    const token = await login('clinician@a.test');
    const body = { appointment_id: SEED_IDS.APPOINTMENT_A_ID };
    assert.equal((await call('POST', 'consultations', 'forged', body)).status, 401);
    const made = await call('POST', 'consultations', token, body);
    assert.equal(made.status, 201);
    // same hospital, but not on this appointment
    const outsider = await login('other@a.test');
    assert.equal((await call('POST', 'consultations', outsider, body)).status, 404);

    const url = base.replace('http', 'ws').replace('/api/v1/', '/ws');
    const firstEvent = (value: string) =>
      new Promise<any>((done, failed) => {
        const socket = new WebSocket(url, ['bearer', value]);
        socket.onerror = failed;
        socket.onopen = () =>
          socket.send(
            JSON.stringify({ type: 'consultation.subscribe', consultation_id: made.body.id }),
          );
        socket.onmessage = (m) => {
          done(JSON.parse(String(m.data)));
          socket.close();
        };
      });
    assert.equal((await firstEvent(token)).type, 'consultation.state');
    assert.equal((await firstEvent('forged')).code, 'UNAUTHORIZED');
  });

  test('TM-10: a revoked device is signed out at once', async () => {
    const lost = await login('patient@b.test');
    const kept = await login('patient@b.test');
    const stranger = await login('patient@a.test');
    const list = (await call('GET', 'devices', lost)).body;
    const lostId = list.find((d: any) => d.current).id;
    assert.equal((await call('DELETE', `devices/${lostId}`, stranger)).status, 404);
    assert.equal((await call('GET', 'slots', lost)).status, 200);
    assert.equal((await call('DELETE', `devices/${lostId}`, kept)).status, 204);
    assert.equal((await call('GET', 'slots', lost)).status, 401);
    assert.equal((await call('GET', 'slots', kept)).status, 200);
  });

  test('staff two-step sign-in', async () => {
    resetLimits(); // earlier tests used up this minute's sign-ins
    process.env.MFA_KEY = Buffer.alloc(32, 1).toString('base64');
    const email = 'pharmacist@a.test';
    const token = await login(email);
    const { secret } = (await call('POST', 'auth/mfa/setup', token)).body;
    const [u] = (await admin.execute(sql`select mfa_secret_enc from users where email=${email}`))
      .rows;
    const bytes = unseal(u!.mfa_secret_enc as string);
    assert.equal(toBase32(bytes), secret);
    const step = Math.floor(Date.now() / 30_000);
    assert.equal(
      (await call('POST', 'auth/mfa/enable', token, { code: totp(bytes, step) })).status,
      204,
    );
    const attempt = (code?: string) =>
      call('POST', 'auth/login', undefined, { email, password, code });
    assert.equal((await attempt()).body.code, 'MFA_REQUIRED');
    assert.equal((await attempt(totp(bytes, step))).status, 401); // already used
    assert.equal((await attempt(totp(bytes, step + 1))).status, 200);
    assert.equal((await call('POST', 'auth/mfa/setup', token)).status, 409);
  });

  test('TM-08: oversized and flooded requests are refused', async () => {
    resetLimits();
    assert.equal(
      (await call('POST', 'auth/login', undefined, { email: 'x'.repeat(300_000) })).status,
      413,
    );
    const codes: number[] = [];
    for (let i = 0; i < 12; i++)
      codes.push(
        (await call('POST', 'auth/login', undefined, { email: 'no@a.test', password: 'x' })).status,
      );
    assert.equal(codes.at(-1), 429);
  });
});
