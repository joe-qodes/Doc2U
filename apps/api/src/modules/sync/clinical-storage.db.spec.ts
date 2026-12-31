// Needs PostgreSQL with the doc2u_app role: set TEST_DATABASE_ADMIN_URL and TEST_DATABASE_URL.
import { randomUUID } from 'node:crypto';
import { SEED_IDS } from '@doc2u/contracts';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import { Client } from 'pg';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createTestDatabase } from '../../../db/create-test-database';
import { AppModule } from '../../app.module';
import { configureApp } from '../../configure-app';
import { db } from '../../platform/database';

const { TEST_DATABASE_ADMIN_URL: adminUrl, TEST_DATABASE_URL: appUrl } = process.env;

const as = (userId: string, role: string, hospital: string = SEED_IDS.HOSPITAL_A_ID) => ({
  'x-dev-user-id': userId,
  'x-dev-hospital-id': hospital,
  'x-dev-role': role,
});
const clinician = as(SEED_IDS.CLINICIAN_A_ID, 'CLINICIAN');
const pharmacist = as(SEED_IDS.PHARMACIST_A_ID, 'PHARMACIST');
const items = [
  { medicine: 'Amoxicillin', dose: '500 mg', frequency: 'Three times a day', duration_days: 7 },
];

describe.skipIf(!adminUrl || !appUrl)('clinical storage (PostgreSQL)', () => {
  let database: Awaited<ReturnType<typeof createTestDatabase>>;
  let admin: Client;
  let app: NestExpressApplication;
  let clinicianB: ReturnType<typeof as>;
  let consultationId: string;

  const http = () => request(app.getHttpServer());
  const start = async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication<NestExpressApplication>({ rawBody: true, logger: false });
    configureApp(app);
    await app.init();
  };
  const upsert = (noteId: string, baseVersion: number, body: string) => ({
    operation_id: randomUUID(),
    resource_type: 'NOTE_DRAFT_UPSERT',
    resource_id: noteId,
    base_version: baseVersion,
    payload: { consultation_id: consultationId, body },
  });
  const submit = async (operation: ReturnType<typeof upsert>, headers = clinician) =>
    (
      await http()
        .post('/api/v1/sync/operations')
        .set(headers)
        .send({ operations: [operation] })
        .expect(200)
    ).body.results[0];
  const getNote = (id: string, headers = clinician) =>
    http().get(`/api/v1/notes/${id}`).set(headers);
  const changes = (cursor?: string) =>
    http()
      .get('/api/v1/sync/changes')
      .query(cursor ? { cursor } : {})
      .set(clinician);
  const createNote = async (body = 'first') => {
    const id = randomUUID();
    expect(await submit(upsert(id, 0, body))).toMatchObject({ outcome: 'APPLIED', version: 1 });
    return id;
  };
  const sign = (id: string, version: number) =>
    http().post(`/api/v1/notes/${id}/sign`).set(clinician).set('If-Match', `"${version}"`);
  const addAddendum = (noteId: string, key: string, body: string) =>
    http()
      .post(`/api/v1/notes/${noteId}/addenda`)
      .set(clinician)
      .set('Idempotency-Key', key)
      .send({ body });
  const issue = (key: string, body: object = { items }) =>
    http()
      .post('/api/v1/prescriptions')
      .set(clinician)
      .set('Idempotency-Key', key)
      .send({ consultation_id: consultationId, ...body });
  const count = async (table: string, where: string, value: string): Promise<number> =>
    (await admin.query(`select count(*)::int n from ${table} where ${where}=$1`, [value])).rows[0]
      .n;

  beforeAll(async () => {
    database = await createTestDatabase(adminUrl!, appUrl!, 'local-test-only');
    vi.stubEnv('DATABASE_URL', database.appUrl);
    vi.stubEnv('ALLOW_DEV_FAKE_AUTH', 'true');
    admin = new Client({ connectionString: database.adminUrl });
    await admin.connect();
    const b = await admin.query(`select id from users where email='clinician@b.test'`);
    clinicianB = as(b.rows[0].id, 'CLINICIAN', SEED_IDS.HOSPITAL_B_ID);
    await start();
    const res = await http()
      .post('/api/v1/consultations')
      .set(clinician)
      .send({ appointment_id: SEED_IDS.APPOINTMENT_A_ID })
      .expect(201);
    consultationId = res.body.id;
  }, 60_000);

  afterAll(async () => {
    await app?.close();
    await admin?.end();
    if (database) {
      await (db() as unknown as { $client: { end(): Promise<void> } }).$client.end();
      await database.drop();
    }
    vi.unstubAllEnvs();
  });

  it('keeps notes, prescriptions, messages and the sync position after the API restarts', async () => {
    const noteId = await createNote();
    const operation = upsert(noteId, 1, 'second');
    await submit(operation);
    await sign(noteId, 2).expect(200);
    const signed = (await addAddendum(noteId, randomUUID(), 'later result').expect(201)).body;
    const prescription = (await issue(randomUUID()).expect(201)).body;
    const message = { client_message_id: randomUUID(), body: 'hello' };
    const messages = `/api/v1/consultations/${consultationId}/messages`;
    await http().post(messages).set(clinician).send(message).expect(201);
    const cursor = (await changes().expect(200)).body.next_cursor;

    await app.close();
    await start();

    expect((await getNote(noteId).expect(200)).body).toEqual(signed);
    expect(await submit(operation)).toMatchObject({ outcome: 'APPLIED', version: 2 });
    expect((await changes(cursor).expect(200)).body.changes).toEqual([]);
    const pending = await http().get('/api/v1/prescriptions').set(pharmacist).expect(200);
    expect(pending.body).toContainEqual(prescription);
    expect((await http().get(messages).set(clinician).expect(200)).body).toMatchObject([message]);
  });

  it('QA-03: 50 pairs of offline edits give 50 conflicts and 0 silent overwrites', async () => {
    let conflicts = 0;
    let overwrites = 0;
    for (let run = 0; run < 50; run += 1) {
      const noteId = await createNote();
      const results = await Promise.all([
        submit(upsert(noteId, 1, 'device A')),
        submit(upsert(noteId, 1, 'device B')),
      ]);
      const winner = results[0].outcome === 'APPLIED' ? 'device A' : 'device B';
      const loser = results.find((r) => r.outcome === 'CONFLICT');
      if (loser?.current.body === winner) conflicts += 1;
      const stored = (await getNote(noteId).expect(200)).body;
      if (stored.body !== winner || stored.version !== 2) overwrites += 1;
    }
    expect({ conflicts, overwrites }).toEqual({ conflicts: 50, overwrites: 0 });
  }, 60_000);

  it('handles more simultaneous writes than the pool has connections', async () => {
    const ids = await Promise.all(Array.from({ length: 40 }, () => createNote()));
    expect(new Set(ids).size).toBe(40);
  }, 20_000);

  it('applies the same request once when it arrives twice at the same moment', async () => {
    const operation = upsert(await createNote(), 1, 'second');
    const [a, b] = await Promise.all([submit(operation), submit(operation)]);
    expect(a).toEqual(b);
    expect((await getNote(operation.resource_id)).body.version).toBe(2);

    const key = randomUUID();
    const both = await Promise.all([issue(key), issue(key)]);
    expect(both.map((r) => r.status)).toEqual([201, 201]);
    expect(await count('prescriptions', 'id', key)).toBe(1);
    await issue(key, { items: [{ ...items[0], dose: '250 mg' }] }).expect(400);
  });

  it('undoes the whole change when a later step refuses it', async () => {
    const [first, second] = [await createNote(), await createNote()];
    await sign(first, 1).expect(200);
    await sign(second, 1).expect(200);
    const key = randomUUID();
    await addAddendum(first, key, 'one').expect(201);
    await addAddendum(second, key, 'two').expect(400);
    expect((await getNote(second)).body).toMatchObject({ version: 2, addenda: [] });
  });

  it('gives another hospital the same answer for a stored note and a missing one', async () => {
    const noteId = await createNote();
    const [stored, missing] = await Promise.all([
      getNote(noteId, clinicianB).expect(404),
      getNote(randomUUID(), clinicianB).expect(404),
    ]);
    expect(stored.body.message).toBe(missing.body.message);
    await getNote('not-a-uuid').expect(404);
    const taken = await submit(upsert(noteId, 0, 'x'), clinicianB);
    expect(taken).toMatchObject({ outcome: 'REJECTED', code: 'NOT_FOUND' });
  });

  it('opens one consultation when both people open the appointment at once', async () => {
    const open = (headers: ReturnType<typeof as>, appointmentId: string) =>
      http().post('/api/v1/consultations').set(headers).send({ appointment_id: appointmentId });
    await admin.query(`update consultations set status='ENDED'`);
    const both = await Promise.all([
      open(clinician, SEED_IDS.APPOINTMENT_A_ID),
      open(as(SEED_IDS.PATIENT_A_ID, 'PATIENT'), SEED_IDS.APPOINTMENT_A_ID),
    ]);
    expect(both.map((r) => r.status)).toEqual([201, 201]);
    expect(both[0]!.body.id).toBe(both[1]!.body.id);
    await open(clinicianB, SEED_IDS.APPOINTMENT_A_ID).expect(404);
  });

  it('writes the audit row with the change, without any clinical text', async () => {
    const noteId = await createNote('private text');
    await submit(upsert(noteId, 7, 'stale'));
    const { rows } = await admin.query('select * from audit_events where resource=$1 order by at', [
      noteId,
    ]);
    expect(rows).toMatchObject([
      { action: 'NOTE_CREATED', outcome: 'SUCCESS', resource_version: 1 },
      { action: 'NOTE_UPDATE_CONFLICT', outcome: 'CONFLICT', resource_version: 1 },
    ]);
    expect(JSON.stringify(rows)).not.toContain('private text');
  });
});
