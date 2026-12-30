import { Injectable } from '@nestjs/common';
import type { TenantTransaction } from '../../platform/tenant-transactions';

export interface AppliedOperation {
  /** Hash of the request, so a reused ID with different content is caught. */
  fingerprint: string;
  version: number;
}

/** Remembers applied operations so that a repeated one takes effect once (TM-04). */
export interface AppliedOperationsRepository {
  find(
    tx: TenantTransaction,
    userId: string,
    operationId: string,
  ): Promise<AppliedOperation | undefined>;
  record(
    tx: TenantTransaction,
    userId: string,
    operationId: string,
    applied: AppliedOperation,
  ): Promise<void>;
}

export const APPLIED_OPERATIONS_REPOSITORY = Symbol('AppliedOperationsRepository');

/** Temporary until Godfred's Drizzle schema has a sync_operation table. */
@Injectable()
export class InMemoryAppliedOperationsRepository implements AppliedOperationsRepository {
  private readonly applied = new Map<string, AppliedOperation>();

  async find(tx: TenantTransaction, userId: string, operationId: string) {
    return this.applied.get(this.key(tx, userId, operationId));
  }

  async record(
    tx: TenantTransaction,
    userId: string,
    operationId: string,
    applied: AppliedOperation,
  ) {
    this.applied.set(this.key(tx, userId, operationId), applied);
  }

  private key(tx: TenantTransaction, userId: string, operationId: string): string {
    return `${tx.hospitalId}/${userId}/${operationId}`;
  }
}
