import { describe, expect, it } from 'vitest';
import {
  AppointmentSchema,
  ClientWsEventSchema,
  CreateConsultationMessageRequestSchema,
  CreateConsultationRequestSchema,
  DEFAULT_TIER_POLICY,
  ErrorEnvelopeSchema,
  JoinTokenResponseSchema,
  SEED_IDS,
  SyncBatchRequestSchema,
} from './index';

describe('@doc2u/contracts', () => {
  it('validates consultation creation payloads and rejects non-UUIDs', () => {
    const parsed = CreateConsultationRequestSchema.parse({
      appointment_id: SEED_IDS.APPOINTMENT_A_ID,
    });
    expect(parsed.appointment_id).toBe(SEED_IDS.APPOINTMENT_A_ID);

    expect(() =>
      CreateConsultationRequestSchema.parse({ appointment_id: 'not-a-uuid' }),
    ).toThrow();
  });

  it('trims message body and rejects empty/whitespace-only or >2000 char bodies', () => {
    const ok = CreateConsultationMessageRequestSchema.parse({
      client_message_id: '11111111-1111-4111-8111-111111111111',
      body: '  Patient audio dropped, continuing via text.  ',
    });
    expect(ok.body).toBe('Patient audio dropped, continuing via text.');

    expect(() =>
      CreateConsultationMessageRequestSchema.parse({
        client_message_id: '11111111-1111-4111-8111-111111111111',
        body: '     ',
      }),
    ).toThrow();

    expect(() =>
      CreateConsultationMessageRequestSchema.parse({
        client_message_id: '11111111-1111-4111-8111-111111111111',
        body: 'x'.repeat(2001),
      }),
    ).toThrow();
  });

  it('accepts ws:// and wss:// LiveKit URLs in JoinTokenResponseSchema', () => {
    for (const url of [
      'ws://127.0.0.1:7880',
      'ws://10.117.50.216:7880',
      'wss://doc2u.livekit.cloud',
    ]) {
      const res = JoinTokenResponseSchema.parse({
        token: 'jwt',
        livekit_url: url,
        room_name: '33333333-3333-4333-8333-333333333333',
        expires_at: '2026-12-24T14:00:00.000Z',
        initial_tier: 'TIER_2_AUDIO_ONLY',
      });
      expect(res.livekit_url).toBe(url);
    }
  });

  it('enforces sync batch cap of <= 50 operations', () => {
    const op = {
      operation_id: '11111111-1111-4111-8111-111111111111',
      resource_type: 'NOTE_DRAFT_UPSERT' as const,
      resource_id: '22222222-2222-4222-8222-222222222222',
      base_version: 0,
      payload: {},
    };
    expect(() => SyncBatchRequestSchema.parse({ operations: [] })).toThrow();
    expect(() =>
      SyncBatchRequestSchema.parse({ operations: Array.from({ length: 51 }, () => op) }),
    ).toThrow();
  });

  it('validates WebSocket events without clinical payload', () => {
    const evt = ClientWsEventSchema.parse({
      type: 'consultation.ready',
      consultation_id: '22222222-2222-4222-8222-222222222222',
    });
    expect(evt.type).toBe('consultation.ready');
  });

  it('validates standard error envelope and QA-06 thresholds', () => {
    const err = ErrorEnvelopeSchema.parse({
      code: 'NOT_FOUND',
      message: 'Resource not found',
      request_id: 'req-123',
    });
    expect(err.code).toBe('NOT_FOUND');
    expect(DEFAULT_TIER_POLICY.sampleIntervalMs).toBe(2000);
    expect(DEFAULT_TIER_POLICY.degradeConsecutiveBadSamples).toBe(3);
  });
});

describe('AppointmentSchema', () => {
  it.each(['2027-01-04 09:00:00+00', '2027-01-04T09:00:00.000Z', '2027-01-04 10:00:00.5+01'])(
    'reads the time %s from the database as UTC',
    (start_at) => {
      const parsed = AppointmentSchema.parse({
        id: SEED_IDS.APPOINTMENT_A_ID,
        status: 'BOOKED',
        version: 1,
        start_at,
      });
      expect(parsed.start_at).toMatch(/^2027-01-04T09:00:00\.\d00Z$/);
    },
  );
});
