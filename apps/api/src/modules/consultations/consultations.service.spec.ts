import { createHash } from 'node:crypto';
import { BadRequestException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { SEED_IDS } from '@doc2u/contracts';
import { AccessToken, TokenVerifier } from 'livekit-server-sdk';
import { describe, expect, it } from 'vitest';
import type { AuthActor } from '../../common/auth-context';
import { InMemoryConsultationsRepository } from './consultations.repository';
import { ConsultationsService } from './consultations.service';

const clinicianA: AuthActor = {
  userId: SEED_IDS.CLINICIAN_A_ID,
  hospitalId: SEED_IDS.HOSPITAL_A_ID,
  role: 'CLINICIAN',
};

const clinicianB: AuthActor = {
  userId: '22222222-2222-4222-8222-999999999999',
  hospitalId: SEED_IDS.HOSPITAL_B_ID,
  role: 'CLINICIAN',
};

describe('ConsultationsService (Alfred track)', () => {
  it('creates an audio-first consultation and mints a <=10 min single-room LiveKit JWT (TM-07)', async () => {
    const repo = new InMemoryConsultationsRepository();
    const service = new ConsultationsService(repo);

    const consultation = await service.createConsultation(clinicianA, SEED_IDS.APPOINTMENT_A_ID);
    expect(consultation.current_tier).toBe('TIER_2_AUDIO_ONLY');
    expect(consultation.hospital_id).toBe(SEED_IDS.HOSPITAL_A_ID);

    const join = await service.mintJoinToken(clinicianA, consultation.id);
    expect(join.room_name).toBe(consultation.room_name);

    // Verify signed LiveKit JWT claims & minimal single-room grants
    const verifier = new TokenVerifier(
      process.env.LIVEKIT_API_KEY ?? 'devkey',
      process.env.LIVEKIT_API_SECRET ?? 'secret',
    );
    const claims = await verifier.verify(join.token);
    expect(claims.video?.roomJoin).toBe(true);
    expect(claims.video?.room).toBe(consultation.room_name);
    expect(claims.video?.canPublishData).toBe(false);

    // TM-07: Token signed with foreign secret MUST fail verification
    const foreignVerifier = new TokenVerifier('devkey', 'wrong-foreign-secret');
    await expect(foreignVerifier.verify(join.token)).rejects.toThrow();

    const ttlMs = new Date(join.expires_at).getTime() - Date.now();
    expect(ttlMs).toBeGreaterThan(0);
    expect(ttlMs).toBeLessThanOrEqual(600_000 + 2_000);
  });

  it('denies cross-hospital access with non-disclosing 404 (QA-04 / TM-02)', async () => {
    const service = new ConsultationsService(new InMemoryConsultationsRepository());
    const consultation = await service.createConsultation(clinicianA, SEED_IDS.APPOINTMENT_A_ID);

    await expect(service.mintJoinToken(clinicianB, consultation.id)).rejects.toBeInstanceOf(
      NotFoundException,
    );
  });

  it('hides a consultation from same-hospital users who are not on the appointment (TM-01)', async () => {
    const service = new ConsultationsService(new InMemoryConsultationsRepository());
    const consultation = await service.createConsultation(clinicianA, SEED_IDS.APPOINTMENT_A_ID);
    const strangers: AuthActor[] = [
      { ...clinicianA, userId: '99999999-9999-4999-8999-999999999999', role: 'PATIENT' },
      { ...clinicianA, userId: '99999999-9999-4999-8999-999999999999', role: 'CLINICIAN' },
      // Right user, wrong side of the appointment
      { ...clinicianA, userId: SEED_IDS.PATIENT_A_ID, role: 'CLINICIAN' },
    ];

    for (const stranger of strangers) {
      await expect(service.listMessages(stranger, consultation.id)).rejects.toBeInstanceOf(
        NotFoundException,
      );
      await expect(service.mintJoinToken(stranger, consultation.id)).rejects.toBeInstanceOf(
        NotFoundException,
      );
      await expect(
        service.createConsultation(stranger, SEED_IDS.APPOINTMENT_A_ID),
      ).rejects.toBeInstanceOf(NotFoundException);
    }

    const patient: AuthActor = { ...clinicianA, userId: SEED_IDS.PATIENT_A_ID, role: 'PATIENT' };
    expect((await service.mintJoinToken(patient, consultation.id)).token).toBeTruthy();
  });

  it('blocks a revoked device from joining a consultation room (TM-10)', async () => {
    const repo = new InMemoryConsultationsRepository();
    repo.revokeDeviceForTest('lost-phone-device-id');
    const service = new ConsultationsService(repo);

    const consultation = await service.createConsultation(clinicianA, SEED_IDS.APPOINTMENT_A_ID);

    await expect(
      service.mintJoinToken(
        {
          ...clinicianA,
          userId: SEED_IDS.PATIENT_A_ID,
          role: 'PATIENT',
          deviceId: 'lost-phone-device-id',
        },
        consultation.id,
      ),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('deduplicates asynchronous messages by client_message_id (TM-04)', async () => {
    const service = new ConsultationsService(new InMemoryConsultationsRepository());
    const consultation = await service.createConsultation(clinicianA, SEED_IDS.APPOINTMENT_A_ID);

    const msgId = '66666666-6666-4666-8666-666666666666';
    const first = await service.createMessage(clinicianA, consultation.id, {
      client_message_id: msgId,
      body: 'Network dropped; switching to fallback chat.',
    });
    const replay = await service.createMessage(clinicianA, consultation.id, {
      client_message_id: msgId,
      body: 'Network dropped; switching to fallback chat.',
    });

    expect(replay.id).toBe(first.id);
    expect(await service.listMessages(clinicianA, consultation.id)).toHaveLength(1);
  });

  it('verifies valid signed LiveKit webhooks and rejects tampered bodies', async () => {
    const service = new ConsultationsService(new InMemoryConsultationsRepository());
    const rawPayload = JSON.stringify({
      event: 'participant_joined',
      id: 'EV_TEST_1',
      createdAt: Math.floor(Date.now() / 1000),
      room: { name: '71263aa3-c8b3-4bb8-b2f7-ec3317625dcc' },
      participant: { identity: `clinician:${SEED_IDS.CLINICIAN_A_ID}` },
    });

    const sha256 = createHash('sha256').update(rawPayload).digest('base64');
    const signer = new AccessToken(
      process.env.LIVEKIT_API_KEY ?? 'devkey',
      process.env.LIVEKIT_API_SECRET ?? 'secret',
      { ttl: 300 },
    );
    signer.sha256 = sha256;
    const authJwt = await signer.toJwt();

    const audit = await service.handleLiveKitWebhook(rawPayload, authJwt);
    expect(audit.event).toBe('participant_joined');
    expect(audit.room_name).toBe('71263aa3-c8b3-4bb8-b2f7-ec3317625dcc');
    expect(await service.getAuditEvents()).toHaveLength(1);

    // Tampered payload with same signature MUST be rejected
    await expect(
      service.handleLiveKitWebhook(rawPayload.replace('participant_joined', 'room_finished'), authJwt),
    ).rejects.toBeInstanceOf(BadRequestException);
  });
});
