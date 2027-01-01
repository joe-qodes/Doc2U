// TM-09: API logs and audit rows carry no clinical text, passwords or tokens.
import { randomUUID } from 'node:crypto';
import { SEED_IDS } from '@doc2u/contracts';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import { Client } from 'pg';
import request from 'supertest';
import { afterAll, expect, it, describe, vi } from 'vitest';
import { createTestDatabase } from '../../../db/create-test-database';
import { AppModule } from '../../app.module';
import { configureApp } from '../../configure-app';
import { db } from '../../platform/database';

const { TEST_DATABASE_ADMIN_URL: adminUrl, TEST_DATABASE_URL: appUrl } = process.env;
const MARKER = 'CLINICALMARKER';
const PASSWORD = 'SECRETPASSWORD-123';

describe.skipIf(!adminUrl || !appUrl)('TM-09 (PostgreSQL)', () => {
  let database: Awaited<ReturnType<typeof createTestDatabase>> | undefined;
  let app: NestExpressApplication | undefined;

  afterAll(async () => {
    vi.restoreAllMocks();
    await app?.close();
    if (database) {
      await (db() as unknown as { $client: { end(): Promise<void> } }).$client.end();
      await database.drop();
    }
    vi.unstubAllEnvs();
  });

  it('keeps clinical text and secrets out of logs and audit rows', async () => {
    database = await createTestDatabase(adminUrl!, appUrl!, PASSWORD);
    vi.stubEnv('DATABASE_URL', database.appUrl);
    let output = '';
    for (const stream of [process.stdout, process.stderr]) {
      vi.spyOn(stream, 'write').mockImplementation((chunk) => ((output += String(chunk)), true));
    }
    for (const method of ['log', 'info', 'warn', 'error', 'debug'] as const) {
      vi.spyOn(console, method).mockImplementation((...args) => void (output += args.join(' ')));
    }
    const module = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = module.createNestApplication<NestExpressApplication>({ rawBody: true });
    configureApp(app);
    await app.init();
    const http = request(app.getHttpServer());

    const signedIn = await http
      .post('/api/v1/auth/login')
      .send({ email: 'clinician@a.test', password: PASSWORD })
      .expect(200);
    const token: string = signedIn.body.access_token;
    const post = (path: string, body: object) =>
      http.post(`/api/v1/${path}`).set('authorization', `Bearer ${token}`).send(body);

    const consultation = await post('consultations', {
      appointment_id: SEED_IDS.APPOINTMENT_A_ID,
    }).expect(201);
    const noteId = randomUUID();
    const sync = await post('sync/operations', {
      operations: [
        {
          operation_id: randomUUID(),
          resource_type: 'NOTE_DRAFT_UPSERT',
          resource_id: noteId,
          base_version: 0,
          payload: { consultation_id: consultation.body.id, body: `${MARKER} note` },
        },
      ],
    }).expect(200);
    expect(sync.body.results[0].outcome).toBe('APPLIED');
    await post(`consultations/${consultation.body.id}/messages`, {
      client_message_id: randomUUID(),
      body: `${MARKER} message`,
    }).expect(201);
    // rejected and malformed requests must not echo their content into the logs either
    await post('sync/operations', { operations: [{ body: MARKER }] }).expect(400);
    await post('consultations', `{"${MARKER}` as unknown as object)
      .set('content-type', 'application/json')
      .expect(400);

    const admin = new Client({ connectionString: database.adminUrl });
    await admin.connect();
    const audit = JSON.stringify((await admin.query('select * from audit_events')).rows);
    await admin.end();
    for (const secret of [MARKER, PASSWORD, token]) {
      expect(output).not.toContain(secret);
      expect(audit).not.toContain(secret);
    }
  }, 60_000);
});
