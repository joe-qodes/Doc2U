import { randomUUID } from 'node:crypto';
import { SEED_IDS } from '@doc2u/contracts';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { AppModule } from '../../app.module';
import { configureApp } from '../../configure-app';
import { AuditLog } from '../../platform/audit-log';

const user = (userId: string, role: string, hospital: string = SEED_IDS.HOSPITAL_A_ID) => ({
  'x-dev-user-id': userId,
  'x-dev-hospital-id': hospital,
  'x-dev-role': role,
});
const clinician = user(SEED_IDS.CLINICIAN_A_ID, 'CLINICIAN');
const patient = user(SEED_IDS.PATIENT_A_ID, 'PATIENT');
const pharmacist = user(SEED_IDS.PHARMACIST_A_ID, 'PHARMACIST');
const pharmacistB = user(randomUUID(), 'PHARMACIST', SEED_IDS.HOSPITAL_B_ID);
const clinicianB = user(randomUUID(), 'CLINICIAN', SEED_IDS.HOSPITAL_B_ID);

const items = [
  { medicine: 'Amoxicillin', dose: '500 mg', frequency: 'Three times a day', duration_days: 7 },
];

let app: NestExpressApplication;
let consultationId: string;

const http = () => request(app.getHttpServer());
const issue = (key: string = randomUUID(), headers = clinician, body: object = {}) =>
  http()
    .post('/api/v1/prescriptions')
    .set(headers)
    .set('Idempotency-Key', key)
    .send({ consultation_id: consultationId, items, ...body });
const step = (id: string, name: 'verify' | 'dispense', headers = pharmacist) =>
  http().post(`/api/v1/prescriptions/${id}/${name}`).set(headers);
const pending = (headers = pharmacist) => http().get('/api/v1/prescriptions').set(headers);

beforeAll(async () => {
  vi.stubEnv('ALLOW_DEV_FAKE_AUTH', 'true');
  const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
  app = moduleRef.createNestApplication<NestExpressApplication>({ rawBody: true, logger: false });
  configureApp(app);
  await app.init();
  const res = await http()
    .post('/api/v1/consultations')
    .set(clinician)
    .send({ appointment_id: SEED_IDS.APPOINTMENT_A_ID })
    .expect(201);
  consultationId = res.body.id;
});

afterAll(async () => {
  await app.close();
  vi.unstubAllEnvs();
});

describe('/prescriptions', () => {
  it('goes from issued to verified to dispensed, then leaves the pharmacist list', async () => {
    const { id } = (await issue().expect(201)).body;
    const listed = (await pending().expect(200)).body as { id: string }[];
    expect(listed.find((p) => p.id === id)).toMatchObject({ status: 'ISSUED', version: 1, items });

    expect((await step(id, 'verify').expect(200)).body).toMatchObject({ status: 'VERIFIED' });
    expect((await step(id, 'dispense').expect(200)).body).toMatchObject({
      status: 'DISPENSED',
      version: 3,
      items,
    });
    const left = (await pending().expect(200)).body as { id: string }[];
    expect(left.map((p) => p.id)).not.toContain(id);
  });

  it('refuses to skip or repeat a step', async () => {
    const { id } = (await issue().expect(201)).body;
    expect((await step(id, 'dispense').expect(409)).body.code).toBe('INVALID_STATE');
    await step(id, 'verify').expect(200);
    await step(id, 'verify').expect(409);
    const both = await Promise.all([step(id, 'dispense'), step(id, 'dispense')]);
    expect(both.map((res) => res.status).sort()).toEqual([200, 409]);
  });

  it('issues once when the same request is repeated', async () => {
    const key = randomUUID();
    const first = (await issue(key).expect(201)).body;
    expect((await issue(key).expect(201)).body).toEqual(first);
    await issue(key, clinician, { items: [{ ...items[0], dose: '1 g' }] }).expect(400);
    const listed = (await pending().expect(200)).body as { id: string }[];
    expect(listed.filter((p) => p.id === key)).toHaveLength(1);
  });

  it('rejects a missing key and incomplete medicines', async () => {
    await http().post('/api/v1/prescriptions').set(clinician).send({}).expect(400);
    await issue(randomUUID(), clinician, { items: [] }).expect(400);
    await issue(randomUUID(), clinician, { items: [{ ...items[0], dose: ' ' }] }).expect(400);
    await issue(randomUUID(), clinician, { items: [{ ...items[0], duration_days: 0 }] }).expect(
      400,
    );
  });

  it('keeps each role to its own step (TM-03)', async () => {
    const { id } = (await issue().expect(201)).body;
    for (const headers of [patient, pharmacist]) await issue(randomUUID(), headers).expect(403);
    for (const headers of [patient, clinician]) {
      await step(id, 'verify', headers).expect(403);
      await step(id, 'dispense', headers).expect(403);
      await pending(headers).expect(403);
    }
  });

  it('hides prescriptions from another hospital (QA-04)', async () => {
    const { id } = (await issue().expect(201)).body;
    await step(id, 'verify', pharmacistB).expect(404);
    expect((await pending(pharmacistB).expect(200)).body).toEqual([]);
    await issue(randomUUID(), clinicianB).expect(404);
  });

  it('audits every step without the medicines (TM-09)', async () => {
    const { id } = (await issue().expect(201)).body;
    await step(id, 'verify').expect(200);
    await step(id, 'dispense').expect(200);
    const events = (
      await app.get(AuditLog, { strict: false }).list({ hospitalId: SEED_IDS.HOSPITAL_A_ID })
    ).filter((e) => e.resource_id === id);
    expect(events.map((e) => [e.action, e.actor_id])).toEqual([
      ['PRESCRIPTION_ISSUED', SEED_IDS.CLINICIAN_A_ID],
      ['PRESCRIPTION_VERIFIED', SEED_IDS.PHARMACIST_A_ID],
      ['PRESCRIPTION_DISPENSED', SEED_IDS.PHARMACIST_A_ID],
    ]);
    expect(JSON.stringify(events)).not.toContain('Amoxicillin');
  });
});
