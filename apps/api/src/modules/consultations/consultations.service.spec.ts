import { NotFoundException } from '@nestjs/common';
import { describe, expect, it } from 'vitest';
import type { AuthActor } from '../../common/auth-context';
import { ConsultationsService } from './consultations.service';

const hospitalA = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const hospitalB = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

const clinicianA: AuthActor = {
  userId: '11111111-1111-4111-8111-111111111111',
  hospitalId: hospitalA,
  role: 'CLINICIAN',
};

const clinicianB: AuthActor = {
  userId: '22222222-2222-4222-8222-222222222222',
  hospitalId: hospitalB,
  role: 'CLINICIAN',
};

describe('ConsultationsService (Alfred track)', () => {
  it('creates an audio-first consultation and mints a <=10 min room-scoped LiveKit JWT', async () => {
    const service = new ConsultationsService();
    const appointmentId = '33333333-3333-4333-8333-333333333333';

    const consultation = service.createConsultation(clinicianA, appointmentId);
    expect(consultation.current_tier).toBe('TIER_2_AUDIO_ONLY');
    expect(consultation.hospital_id).toBe(hospitalA);

    const join = await service.mintJoinToken(clinicianA, consultation.id);
    expect(join.room_name).toBe(consultation.room_name);
    expect(join.token.split('.')).toHaveLength(3); // Valid JWT format

    const ttlMs = new Date(join.expires_at).getTime() - Date.now();
    expect(ttlMs).toBeGreaterThan(0);
    expect(ttlMs).toBeLessThanOrEqual(600_000 + 2_000);
  });

  it('denies cross-hospital access with non-disclosing 404 (QA-04 / TM-02)', async () => {
    const service = new ConsultationsService();
    const consultation = service.createConsultation(
      clinicianA,
      '44444444-4444-4444-8444-444444444444',
    );

    await expect(service.mintJoinToken(clinicianB, consultation.id)).rejects.toBeInstanceOf(
      NotFoundException,
    );
  });

  it('deduplicates asynchronous messages by client_message_id (TM-04)', () => {
    const service = new ConsultationsService();
    const consultation = service.createConsultation(
      clinicianA,
      '55555555-5555-4555-8555-555555555555',
    );

    const msgId = '66666666-6666-4666-8666-666666666666';
    const first = service.createMessage(clinicianA, consultation.id, {
      client_message_id: msgId,
      body: 'Network dropped; switching to fallback chat.',
    });
    const replay = service.createMessage(clinicianA, consultation.id, {
      client_message_id: msgId,
      body: 'Network dropped; switching to fallback chat.',
    });

    expect(replay.id).toBe(first.id);
    expect(service.listMessages(clinicianA, consultation.id)).toHaveLength(1);
  });
});
