import { describe, expect, it } from 'vitest';
import {
  ClientWsEventSchema,
  CreateConsultationRequestSchema,
  DEFAULT_TIER_POLICY,
  ErrorEnvelopeSchema,
} from './index';

describe('@doc2u/contracts', () => {
  it('validates consultation creation payloads', () => {
    const parsed = CreateConsultationRequestSchema.parse({
      appointment_id: '11111111-1111-4111-8111-111111111111',
    });
    expect(parsed.appointment_id).toBe('11111111-1111-4111-8111-111111111111');
  });

  it('validates WebSocket events without clinical payload', () => {
    const evt = ClientWsEventSchema.parse({
      type: 'consultation.ready',
      consultation_id: '22222222-2222-4222-8222-222222222222',
    });
    expect(evt.type).toBe('consultation.ready');
  });

  it('validates standard error envelope', () => {
    const err = ErrorEnvelopeSchema.parse({
      code: 'NOT_FOUND',
      message: 'Resource not found',
      request_id: 'req-123',
    });
    expect(err.code).toBe('NOT_FOUND');
  });

  it('exports QA-06 starting tier policy thresholds', () => {
    expect(DEFAULT_TIER_POLICY.sampleIntervalMs).toBe(2000);
    expect(DEFAULT_TIER_POLICY.degradeConsecutiveBadSamples).toBe(3);
  });
});
