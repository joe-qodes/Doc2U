import { isDeepStrictEqual } from 'node:util';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import type { IssuePrescriptionRequest, Prescription, Role } from '@doc2u/contracts';
import type { AuthActor } from '../../common/auth-context';
import { AuditLog } from '../../platform/audit-log';
import type { TenantTransaction } from '../../platform/tenant-transactions';
import { ConsultationsService } from '../consultations/consultations.service';
import { PRESCRIPTIONS_REPOSITORY, type PrescriptionsRepository } from './prescriptions.repository';

const PAGE_SIZE = 50;

/** Each step has one starting status, so nothing can be skipped or done twice. */
const STEPS = {
  verify: { from: 'ISSUED', to: 'VERIFIED', action: 'PRESCRIPTION_VERIFIED' },
  dispense: { from: 'VERIFIED', to: 'DISPENSED', action: 'PRESCRIPTION_DISPENSED' },
} as const;

/** Rules for prescriptions: a clinician issues, then a pharmacist verifies and dispenses. */
@Injectable()
export class PrescriptionsService {
  constructor(
    @Inject(PRESCRIPTIONS_REPOSITORY) private readonly prescriptions: PrescriptionsRepository,
    @Inject(AuditLog) private readonly audit: AuditLog,
    @Inject(ConsultationsService) private readonly consultations: ConsultationsService,
  ) {}

  /** `id` is chosen by the client, so a retry after a lost reply does not issue a second one. */
  async issue(
    tx: TenantTransaction,
    actor: AuthActor,
    id: string,
    input: IssuePrescriptionRequest,
  ): Promise<Prescription> {
    assertRole(actor, 'CLINICIAN');
    await this.consultations.getConsultationForActor(actor, input.consultation_id);

    const earlier = await this.prescriptions.findById(tx, id);
    if (earlier) {
      if (isSameRequest(earlier, actor, input)) return earlier;
      throw keyAlreadyUsed();
    }

    const prescription: Prescription = {
      id,
      hospital_id: actor.hospitalId,
      consultation_id: input.consultation_id,
      prescriber_id: actor.userId,
      items: input.items,
      status: 'ISSUED',
      version: 1,
      issued_at: new Date().toISOString(),
    };
    if (!(await this.prescriptions.insert(tx, prescription))) throw keyAlreadyUsed();
    await this.record(tx, actor, 'PRESCRIPTION_ISSUED', prescription);
    return prescription;
  }

  async listPending(tx: TenantTransaction, actor: AuthActor): Promise<Prescription[]> {
    assertRole(actor, 'PHARMACIST');
    return this.prescriptions.listPending(tx, PAGE_SIZE);
  }

  async advance(
    tx: TenantTransaction,
    actor: AuthActor,
    id: string,
    step: keyof typeof STEPS,
  ): Promise<Prescription> {
    assertRole(actor, 'PHARMACIST');
    const { from, to, action } = STEPS[step];
    const existing = await this.prescriptions.findById(tx, id);
    if (!existing) {
      throw new NotFoundException({ code: 'NOT_FOUND', message: 'Prescription not found' });
    }
    if (existing.status !== from) {
      throw new ConflictException({
        code: 'INVALID_STATE',
        message: `This prescription is ${existing.status.toLowerCase()}, so it cannot be ${to.toLowerCase()}`,
      });
    }
    const next: Prescription = { ...existing, status: to, version: existing.version + 1 };
    await this.prescriptions.updateStatus(tx, next);
    await this.record(tx, actor, action, next);
    return next;
  }

  private async record(
    tx: TenantTransaction,
    actor: AuthActor,
    action: 'PRESCRIPTION_ISSUED' | (typeof STEPS)[keyof typeof STEPS]['action'],
    prescription: Prescription,
  ): Promise<void> {
    await this.audit.append(tx, actor, {
      action,
      resource_id: prescription.id,
      resource_version: prescription.version,
    });
  }
}

function assertRole(actor: AuthActor, role: Role): void {
  if (actor.role === role) return;
  throw new ForbiddenException({
    code: 'FORBIDDEN',
    message: `Only a ${role.toLowerCase()} can do this`,
  });
}

function keyAlreadyUsed(): BadRequestException {
  return new BadRequestException({
    code: 'VALIDATION_ERROR',
    message: 'Idempotency-Key was already used for different content',
  });
}

function isSameRequest(
  earlier: Prescription,
  actor: AuthActor,
  input: IssuePrescriptionRequest,
): boolean {
  return (
    earlier.prescriber_id === actor.userId &&
    earlier.consultation_id === input.consultation_id &&
    // Not JSON.stringify: jsonb does not keep the order of the keys.
    isDeepStrictEqual(earlier.items, input.items)
  );
}
