import type { TenantTransaction } from '../../platform/tenant-transactions';

export interface OperationKey {
  userId: string;
  operationId: string;
}

export interface AppliedOutcome {
  /** Hash of the request, so a reused ID with different content is caught. */
  fingerprint: string;
  version: number;
}

export interface AppliedOperation extends AppliedOutcome {
  resourceType: string;
  resourceId: string;
}

/** Remembers applied operations so that a repeated one takes effect once (TM-04). */
export interface AppliedOperationsRepository {
  find(tx: TenantTransaction, key: OperationKey): Promise<AppliedOutcome | undefined>;
  record(tx: TenantTransaction, key: OperationKey, applied: AppliedOperation): Promise<void>;
}

export const APPLIED_OPERATIONS_REPOSITORY = Symbol('AppliedOperationsRepository');

export class InMemoryAppliedOperationsRepository implements AppliedOperationsRepository {
  private readonly applied = new Map<string, AppliedOperation>();

  async find(tx: TenantTransaction, key: OperationKey): Promise<AppliedOutcome | undefined> {
    return this.applied.get(this.key(tx, key));
  }

  async record(tx: TenantTransaction, key: OperationKey, applied: AppliedOperation): Promise<void> {
    this.applied.set(this.key(tx, key), applied);
  }

  private key(tx: TenantTransaction, { userId, operationId }: OperationKey): string {
    return `${tx.hospitalId}/${userId}/${operationId}`;
  }
}
