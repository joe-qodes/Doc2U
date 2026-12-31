import { createHash } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { WsAdapter } from '@nestjs/platform-ws';
import { Test } from '@nestjs/testing';
import { SEED_IDS, type ServerWsEvent } from '@doc2u/contracts';
import { AccessToken } from 'livekit-server-sdk';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { AppModule } from '../../app.module';
import { ApiExceptionFilter } from '../../common/http-exception.filter';
import {
  CONSULTATIONS_REPOSITORY,
  InMemoryConsultationsRepository,
} from './consultations.repository';

function waitForWsEvent(
  ws: WebSocket,
  predicate: (evt: ServerWsEvent) => boolean,
  timeoutMs = 3000,
): Promise<ServerWsEvent> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error('Timed out waiting for WebSocket event'));
    }, timeoutMs);

    const onMessage = (raw: WebSocket.RawData) => {
      const parsed = JSON.parse(raw.toString('utf8')) as ServerWsEvent;
      if (predicate(parsed)) {
        cleanup();
        resolve(parsed);
      }
    };

    const onClose = (code: number) => {
      cleanup();
      reject(new Error(`WebSocket closed unexpectedly with code ${code}`));
    };

    const cleanup = () => {
      clearTimeout(timer);
      ws.off('message', onMessage);
      ws.off('close', onClose);
    };

    ws.on('message', onMessage);
    ws.on('close', onClose);
  });
}

function openWs(url: string): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    ws.once('open', () => resolve(ws));
    ws.once('error', reject);
  });
}

describe('Consultations HTTP & /ws E2E Integration', () => {
  let app: NestExpressApplication;
  let repo: InMemoryConsultationsRepository;
  let baseUrl: string;
  let wsBaseUrl: string;
  const openSockets: WebSocket[] = [];
  const prevAllowFake = process.env.ALLOW_DEV_FAKE_AUTH;
  const prevNodeEnv = process.env.NODE_ENV;

  beforeEach(async () => {
    process.env.NODE_ENV = 'test';
    process.env.ALLOW_DEV_FAKE_AUTH = 'true';

    repo = new InMemoryConsultationsRepository();
    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    })
      .overrideProvider(CONSULTATIONS_REPOSITORY)
      .useValue(repo)
      .compile();

    app = moduleRef.createNestApplication<NestExpressApplication>({
      bodyParser: false,
      rawBody: true,
    });
    app.useBodyParser('json', {
      limit: '256kb',
      type: ['application/json', 'application/webhook+json'],
    });
    app.useBodyParser('urlencoded', { limit: '256kb', extended: true });
    app.setGlobalPrefix('api/v1');
    app.useWebSocketAdapter(new WsAdapter(app));
    app.useGlobalFilters(new ApiExceptionFilter());

    await app.listen(0, '127.0.0.1');
    const addr = app.getHttpServer().address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${addr.port}`;
    wsBaseUrl = `ws://127.0.0.1:${addr.port}/ws`;
  });

  afterEach(async () => {
    for (const sock of openSockets.splice(0)) {
      if (sock.readyState === WebSocket.OPEN || sock.readyState === WebSocket.CONNECTING) {
        sock.close();
      }
    }
    await app.close();
    process.env.ALLOW_DEV_FAKE_AUTH = prevAllowFake;
    process.env.NODE_ENV = prevNodeEnv;
  });

  it('locks down REST and /ws when ALLOW_DEV_FAKE_AUTH is disabled or headers are malformed', async () => {
    process.env.ALLOW_DEV_FAKE_AUTH = 'false';

    const unauthRes = await request(baseUrl)
      .post('/api/v1/consultations')
      .send({ appointment_id: SEED_IDS.APPOINTMENT_A_ID });
    expect(unauthRes.status).toBe(401);
    expect(unauthRes.body).toMatchObject({ code: 'UNAUTHORIZED' });

    // WS connection must also close with 1008 when fake auth is disabled
    const closedCode = await new Promise<number>((resolve) => {
      const ws = new WebSocket(wsBaseUrl);
      openSockets.push(ws);
      ws.on('close', (code) => resolve(code));
    });
    expect(closedCode).toBe(1008);

    // Re-enable dev auth, but send invalid UUID / role headers
    process.env.ALLOW_DEV_FAKE_AUTH = 'true';
    const badHospital = await request(baseUrl)
      .post('/api/v1/consultations')
      .set('x-dev-hospital-id', 'not-a-valid-uuid')
      .send({ appointment_id: SEED_IDS.APPOINTMENT_A_ID });
    expect(badHospital.status).toBe(401);

    const badRole = await request(baseUrl)
      .post('/api/v1/consultations')
      .set('x-dev-role', 'SUPERUSER')
      .send({ appointment_id: SEED_IDS.APPOINTMENT_A_ID });
    expect(badRole.status).toBe(401);
  });

  it('enforces RBAC (TM-03): blocks ADMIN and PHARMACIST across all consultation & message endpoints', async () => {
    const created = await request(baseUrl)
      .post('/api/v1/consultations')
      .set('x-dev-role', 'CLINICIAN')
      .send({ appointment_id: SEED_IDS.APPOINTMENT_A_ID });
    expect(created.status).toBe(201);
    const id = created.body.id as string;

    for (const role of ['ADMIN', 'PHARMACIST']) {
      const getRes = await request(baseUrl)
        .get(`/api/v1/consultations/${id}`)
        .set('x-dev-role', role);
      expect(getRes.status).toBe(403);
      expect(getRes.body.code).toBe('FORBIDDEN');

      const msgRes = await request(baseUrl)
        .get(`/api/v1/consultations/${id}/messages`)
        .set('x-dev-role', role);
      expect(msgRes.status).toBe(403);

      const tokenRes = await request(baseUrl)
        .post(`/api/v1/consultations/${id}/join-token`)
        .set('x-dev-role', role);
      expect(tokenRes.status).toBe(403);
    }
  });

  it('enforces non-disclosing 404 across hospitals on REST and /ws (QA-04 / TM-02)', async () => {
    const created = await request(baseUrl)
      .post('/api/v1/consultations')
      .set('x-dev-hospital-id', SEED_IDS.HOSPITAL_A_ID)
      .set('x-dev-role', 'CLINICIAN')
      .send({ appointment_id: SEED_IDS.APPOINTMENT_A_ID });
    const id = created.body.id as string;

    for (const reqBuilder of [
      request(baseUrl).get(`/api/v1/consultations/${id}`),
      request(baseUrl).post(`/api/v1/consultations/${id}/join-token`),
      request(baseUrl).get(`/api/v1/consultations/${id}/messages`),
      request(baseUrl)
        .post(`/api/v1/consultations/${id}/messages`)
        .send({
          client_message_id: '77777777-7777-4777-8777-777777777777',
          body: 'Cross-tenant probe',
        }),
    ]) {
      const res = await reqBuilder
        .set('x-dev-hospital-id', SEED_IDS.HOSPITAL_B_ID)
        .set('x-dev-role', 'CLINICIAN');
      expect(res.status).toBe(404);
      expect(res.body).toEqual({
        code: 'NOT_FOUND',
        message: 'Consultation not found',
        request_id: expect.any(String),
      });
    }

    // Cross-tenant WebSocket subscription must also return NOT_FOUND
    const wsB = await openWs(
      `${wsBaseUrl}?dev_hospital_id=${SEED_IDS.HOSPITAL_B_ID}&dev_role=CLINICIAN`,
    );
    openSockets.push(wsB);
    const errPromise = waitForWsEvent(wsB, (e) => e.type === 'error');
    wsB.send(JSON.stringify({ type: 'consultation.subscribe', consultation_id: id }));
    const wsErr = await errPromise;
    expect(wsErr).toMatchObject({ type: 'error', code: 'NOT_FOUND' });
  });

  it('prevents split rooms on concurrent POST /consultations and validates UUID params & body limits (TM-08)', async () => {
    // 10 simultaneous requests for the same appointment MUST return 1 shared room
    const responses = await Promise.all(
      Array.from({ length: 10 }, (_, idx) =>
        request(baseUrl)
          .post('/api/v1/consultations')
          .set('x-dev-role', idx % 2 === 0 ? 'CLINICIAN' : 'PATIENT')
          .set(
            'x-dev-user-id',
            idx % 2 === 0 ? SEED_IDS.CLINICIAN_A_ID : SEED_IDS.PATIENT_A_ID,
          )
          .send({ appointment_id: SEED_IDS.APPOINTMENT_A_ID }),
      ),
    );
    const uniqueIds = new Set(responses.map((r) => r.body.id));
    const uniqueRooms = new Set(responses.map((r) => r.body.room_name));
    expect(uniqueIds.size).toBe(1);
    expect(uniqueRooms.size).toBe(1);

    // Invalid UUID route param -> 400 VALIDATION_ERROR (never 500)
    const badParam = await request(baseUrl).post('/api/v1/consultations/not-a-uuid/join-token');
    expect(badParam.status).toBe(400);
    expect(badParam.body.code).toBe('VALIDATION_ERROR');

    // Whitespace-only message -> 400 VALIDATION_ERROR
    const id = responses[0]!.body.id as string;
    const whitespaceMsg = await request(baseUrl)
      .post(`/api/v1/consultations/${id}/messages`)
      .send({
        client_message_id: '88888888-8888-4888-8888-888888888888',
        body: '    ',
      });
    expect(whitespaceMsg.status).toBe(400);

    // Oversized body (>256 KB) -> 413 PAYLOAD_TOO_LARGE
    const hugeBody = await request(baseUrl)
      .post(`/api/v1/consultations/${id}/messages`)
      .send({
        client_message_id: '88888888-8888-4888-8888-888888888888',
        body: 'A'.repeat(300 * 1024),
      });
    expect(hugeBody.status).toBe(413);
    expect(hugeBody.body.code).toBe('PAYLOAD_TOO_LARGE');
  });

  it('tracks distinct users in /ws waiting room, persists tier updates, and emits message.delivered once without clinical text', async () => {
    const created = await request(baseUrl)
      .post('/api/v1/consultations')
      .send({ appointment_id: SEED_IDS.APPOINTMENT_A_ID });
    const id = created.body.id as string;

    // Clinician connects from 2 browser tabs -> distinct ready count must stay 1 (WAITING)
    const clinicianTab1 = await openWs(
      `${wsBaseUrl}?dev_user_id=${SEED_IDS.CLINICIAN_A_ID}&dev_hospital_id=${SEED_IDS.HOSPITAL_A_ID}&dev_role=CLINICIAN`,
    );
    const clinicianTab2 = await openWs(
      `${wsBaseUrl}?dev_user_id=${SEED_IDS.CLINICIAN_A_ID}&dev_hospital_id=${SEED_IDS.HOSPITAL_A_ID}&dev_role=CLINICIAN`,
    );
    openSockets.push(clinicianTab1, clinicianTab2);

    const state1Promise = waitForWsEvent(clinicianTab1, (e) => e.type === 'consultation.state');
    clinicianTab1.send(JSON.stringify({ type: 'consultation.ready', consultation_id: id }));
    expect(await state1Promise).toMatchObject({
      type: 'consultation.state',
      ready_participant_count: 1,
      status: 'WAITING',
    });

    const stateDupPromise = waitForWsEvent(clinicianTab1, (e) => e.type === 'consultation.state');
    clinicianTab2.send(JSON.stringify({ type: 'consultation.ready', consultation_id: id }));
    expect(await stateDupPromise).toMatchObject({
      ready_participant_count: 1,
      status: 'WAITING',
    });

    // Patient connects -> distinct ready count reaches 2 (IN_PROGRESS)
    const patientWs = await openWs(
      `${wsBaseUrl}?dev_user_id=${SEED_IDS.PATIENT_A_ID}&dev_hospital_id=${SEED_IDS.HOSPITAL_A_ID}&dev_role=PATIENT`,
    );
    openSockets.push(patientWs);

    // Unsubscribed socket attempting consultation.tier BEFORE subscribing is rejected
    const tierForbiddenPromise = waitForWsEvent(patientWs, (e) => e.type === 'error');
    patientWs.send(
      JSON.stringify({
        type: 'consultation.tier',
        consultation_id: id,
        tier: 'TIER_1_VIDEO_AUDIO',
      }),
    );
    expect(await tierForbiddenPromise).toMatchObject({ code: 'FORBIDDEN' });

    // Patient marks ready -> IN_PROGRESS
    const ready2Promise = waitForWsEvent(
      clinicianTab1,
      (e) => e.type === 'consultation.state' && e.ready_participant_count === 2,
    );
    patientWs.send(JSON.stringify({ type: 'consultation.ready', consultation_id: id }));
    expect(await ready2Promise).toMatchObject({
      status: 'IN_PROGRESS',
      ready_participant_count: 2,
    });

    // Subscribed tier change broadcasts AND persists on the consultation record
    const tierUpdatePromise = waitForWsEvent(clinicianTab1, (e) => e.type === 'consultation.tier');
    patientWs.send(
      JSON.stringify({
        type: 'consultation.tier',
        consultation_id: id,
        tier: 'TIER_3_ASYNC_MESSAGING',
      }),
    );
    expect(await tierUpdatePromise).toMatchObject({
      type: 'consultation.tier',
      tier: 'TIER_3_ASYNC_MESSAGING',
    });

    const fetched = await request(baseUrl).get(`/api/v1/consultations/${id}`);
    expect(fetched.body.current_tier).toBe('TIER_3_ASYNC_MESSAGING');
    expect(fetched.body.status).toBe('FALLBACK_MESSAGING');

    // Sending an async message broadcasts message.delivered ONCE (no clinical body in WS payload!)
    let deliveredEvents = 0;
    const rawDeliveredPayloads: string[] = [];
    clinicianTab1.on('message', (raw) => {
      const txt = raw.toString('utf8');
      const evt = JSON.parse(txt) as ServerWsEvent;
      if (evt.type === 'message.delivered') {
        deliveredEvents += 1;
        rawDeliveredPayloads.push(txt);
      }
    });

    const clientMsgId = '99999999-1111-4111-8111-999999999999';
    const secretClinicalText = 'SENSITIVE_DIAGNOSIS_DO_NOT_LEAK_ON_WS';

    const firstMsg = await request(baseUrl)
      .post(`/api/v1/consultations/${id}/messages`)
      .send({ client_message_id: clientMsgId, body: secretClinicalText });
    expect(firstMsg.status).toBe(201);

    // Replay same client_message_id -> idempotent return, NO duplicate WS broadcast
    const replayMsg = await request(baseUrl)
      .post(`/api/v1/consultations/${id}/messages`)
      .send({ client_message_id: clientMsgId, body: secretClinicalText });
    expect(replayMsg.status).toBe(201);
    expect(replayMsg.body.id).toBe(firstMsg.body.id);

    await new Promise((r) => setTimeout(r, 80));
    expect(deliveredEvents).toBe(1);
    expect(rawDeliveredPayloads[0]).not.toContain(secretClinicalText);

    // Oversized >4KB WS frame returns PAYLOAD_TOO_LARGE error without killing connection
    const wsTooLarge = waitForWsEvent(patientWs, (e) => e.type === 'error');
    patientWs.send('x'.repeat(5000));
    expect(await wsTooLarge).toMatchObject({ code: 'PAYLOAD_TOO_LARGE' });
  });

  it('verifies LiveKit application/webhook+json HTTP endpoint end-to-end', async () => {
    const payload = JSON.stringify({
      event: 'participant_left',
      id: 'EV_HTTP_WEBHOOK_1',
      createdAt: Math.floor(Date.now() / 1000),
      room: { name: '1309ac9c-339a-47d2-a3be-a0818a4e62b4' },
      participant: { identity: `patient:${SEED_IDS.PATIENT_A_ID}` },
    });

    const signer = new AccessToken('devkey', 'secret', { ttl: 300 });
    signer.sha256 = createHash('sha256').update(payload).digest('base64');
    const jwt = await signer.toJwt();

    const missingAuth = await request(baseUrl)
      .post('/api/v1/webhooks/livekit')
      .set('Content-Type', 'application/webhook+json')
      .send(payload);
    expect(missingAuth.status).toBe(401);

    const validRes = await request(baseUrl)
      .post('/api/v1/webhooks/livekit')
      .set('Content-Type', 'application/webhook+json')
      .set('Authorization', jwt)
      .send(payload);
    expect(validRes.status).toBe(201);
    expect(validRes.body).toEqual({ ok: true, event: 'participant_left' });

    const tamperedRes = await request(baseUrl)
      .post('/api/v1/webhooks/livekit')
      .set('Content-Type', 'application/webhook+json')
      .set('Authorization', jwt)
      .send(payload.replace('participant_left', 'room_finished'));
    expect(tamperedRes.status).toBe(400);
    expect(tamperedRes.body.code).toBe('VALIDATION_ERROR');
  });

  it('ends a consultation for everyone, blocks new join tokens and tier updates, and sends ENDED to late subscribers', async () => {
    const created = await request(baseUrl)
      .post('/api/v1/consultations')
      .set('x-dev-role', 'CLINICIAN')
      .send({ appointment_id: SEED_IDS.APPOINTMENT_A_ID });
    const id = created.body.id as string;

    const clinicianWs = await openWs(
      `${wsBaseUrl}?dev_user_id=${SEED_IDS.CLINICIAN_A_ID}&dev_role=CLINICIAN`,
    );
    const patientWs = await openWs(
      `${wsBaseUrl}?dev_user_id=${SEED_IDS.PATIENT_A_ID}&dev_role=PATIENT`,
    );
    openSockets.push(clinicianWs, patientWs);

    const bothReady = waitForWsEvent(
      patientWs,
      (e) => e.type === 'consultation.state' && e.ready_participant_count === 2,
    );
    clinicianWs.send(JSON.stringify({ type: 'consultation.ready', consultation_id: id }));
    patientWs.send(JSON.stringify({ type: 'consultation.ready', consultation_id: id }));
    await bothReady;

    // Clinician ends call for everyone -> patient receives ENDED
    const endedForPatient = waitForWsEvent(
      patientWs,
      (e) => e.type === 'consultation.state' && e.status === 'ENDED',
    );
    clinicianWs.send(JSON.stringify({ type: 'consultation.end', consultation_id: id }));
    const endedEvent = await endedForPatient;
    expect(endedEvent).toEqual({
      type: 'consultation.state',
      consultation_id: id,
      status: 'ENDED',
      ready_participant_count: 0,
    });

    // New join token must be refused with 409 INVALID_STATE
    const tokenRes = await request(baseUrl)
      .post(`/api/v1/consultations/${id}/join-token`)
      .set('x-dev-role', 'PATIENT')
      .set('x-dev-user-id', SEED_IDS.PATIENT_A_ID);
    expect(tokenRes.status).toBe(409);
    expect(tokenRes.body.code).toBe('INVALID_STATE');

    // Tier 3 update after end must be refused and NOT reopen the consultation
    const tierErrPromise = waitForWsEvent(
      patientWs,
      (e) => e.type === 'error' && e.code === 'INVALID_STATE',
    );
    patientWs.send(
      JSON.stringify({
        type: 'consultation.tier',
        consultation_id: id,
        tier: 'TIER_3_ASYNC_MESSAGING',
      }),
    );
    expect(await tierErrPromise).toMatchObject({ type: 'error', code: 'INVALID_STATE' });

    const fetched = await request(baseUrl).get(`/api/v1/consultations/${id}`);
    expect(fetched.body.status).toBe('ENDED');

    // Late subscriber connecting after end must receive ENDED (not WAITING)
    const lateWs = await openWs(
      `${wsBaseUrl}?dev_user_id=${SEED_IDS.PATIENT_A_ID}&dev_role=PATIENT`,
    );
    openSockets.push(lateWs);
    const lateState = waitForWsEvent(lateWs, (e) => e.type === 'consultation.state');
    lateWs.send(JSON.stringify({ type: 'consultation.subscribe', consultation_id: id }));
    expect(await lateState).toEqual({
      type: 'consultation.state',
      consultation_id: id,
      status: 'ENDED',
      ready_participant_count: 0,
    });
  });
});
