import { ApiError } from '@doc2u/api-client';
import type { ErrorCode, Prescription } from '@doc2u/contracts';
import { describe, expect, it, vi } from 'vitest';
import { PharmacistDesk } from './pharmacist-desk';
import { PrescriptionComposer } from './prescription-composer';

const consultationId = '44444444-4444-4444-8444-444444444444';
const failure = (status: number, message: string, code: ErrorCode = 'INTERNAL_ERROR') =>
  new ApiError(status, { code, message, request_id: 'test' });

const prescription = (status: Prescription['status'] = 'ISSUED'): Prescription => ({
  id: '55555555-5555-4555-8555-555555555555',
  hospital_id: consultationId,
  consultation_id: consultationId,
  prescriber_id: consultationId,
  items: [{ medicine: 'Amoxicillin', dose: '500 mg', frequency: 'Daily', duration_days: 7 }],
  status,
  version: 1,
  issued_at: '2026-12-30T10:00:00.000Z',
});

describe('PrescriptionComposer', () => {
  function filled(issuePrescription = vi.fn().mockResolvedValue(prescription())) {
    const composer = new PrescriptionComposer({ issuePrescription });
    composer.edit(0, { medicine: 'Amoxicillin', dose: '500 mg', frequency: 'Daily', days: '7' });
    return { composer, issuePrescription };
  }

  it('does not send an incomplete prescription', async () => {
    const { composer, issuePrescription } = filled();
    composer.edit(0, { days: '1.5' });
    await composer.issue(consultationId);
    expect(issuePrescription).not.toHaveBeenCalled();
    expect(composer.getState()).toMatchObject({ phase: 'EDITING' });
    expect(composer.getState().message).toContain('Fill in every field');
  });

  it('repeats the same request after a lost reply, and blocks edits until it is settled', async () => {
    const { composer, issuePrescription } = filled();
    issuePrescription.mockRejectedValueOnce(failure(0, 'Failed to fetch'));
    await composer.issue(consultationId);
    expect(composer.getState().phase).toBe('UNCERTAIN');
    composer.edit(0, { dose: '1 g' });
    await composer.issue(consultationId);
    expect(issuePrescription).toHaveBeenCalledTimes(1);

    await composer.retry();
    expect(issuePrescription.mock.calls[1]).toEqual(issuePrescription.mock.calls[0]);
    expect(composer.getState()).toMatchObject({ phase: 'EDITING', rows: [{ medicine: '' }] });
  });

  it('keeps the text when the server refuses it', async () => {
    const { composer } = filled(
      vi.fn().mockRejectedValue(failure(404, 'Consultation not found', 'NOT_FOUND')),
    );
    await composer.issue(consultationId);
    expect(composer.getState()).toMatchObject({
      phase: 'EDITING',
      rows: [{ medicine: 'Amoxicillin' }],
      message: 'Not issued. Consultation not found',
    });
  });
});

describe('PharmacistDesk', () => {
  it('reloads after a refused step, so the list shows what really happened', async () => {
    const api = {
      listPendingPrescriptions: vi.fn().mockResolvedValue([prescription('VERIFIED')]),
      verifyPrescription: vi
        .fn()
        .mockRejectedValue(failure(409, 'This prescription is verified', 'INVALID_STATE')),
      dispensePrescription: vi.fn(),
    };
    const desk = new PharmacistDesk(api);
    await desk.verify(prescription().id);
    expect(desk.getState()).toMatchObject({
      busy: false,
      message: 'This prescription is verified',
      prescriptions: [{ status: 'VERIFIED' }],
    });
  });

  it('says the list may be old when it cannot reload, and keeps showing it', async () => {
    const api = {
      listPendingPrescriptions: vi.fn().mockResolvedValueOnce([prescription()]),
      verifyPrescription: vi.fn(),
      dispensePrescription: vi.fn(),
    };
    const desk = new PharmacistDesk(api);
    await desk.load();
    api.listPendingPrescriptions.mockRejectedValue(failure(0, 'Failed to fetch'));
    await desk.load();
    expect(desk.getState().prescriptions).toHaveLength(1);
    expect(desk.getState().message).toContain('may be out of date');
  });
});
