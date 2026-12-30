import type { SyncOperationRequest } from '@doc2u/contracts';
import { computeBackoffWithJitterMs, type OutboxRecord } from './outbox';

/**
 * Shared Outbox interface (SOLID Dependency Inversion):
 * - Alfred's Tier 3 fallback chat programs against OutboxQueue using InMemoryOutboxQueue in dev.
 * - Jonathan's encrypted Dexie (web) and SQLCipher (Android) outboxes implement OutboxQueue.
 */
export interface OutboxQueue {
  enqueue(
    input: Omit<SyncOperationRequest, 'operation_id'> & { operation_id?: string },
  ): Promise<OutboxRecord>;
  listPending(nowMs?: number): Promise<OutboxRecord[]>;
  markInFlight(operationId: string): Promise<void>;
  markAcknowledged(operationId: string): Promise<void>;
  markFailed(operationId: string, status?: 'PENDING' | 'CONFLICT' | 'REJECTED'): Promise<void>;
}

export class InMemoryOutboxQueue implements OutboxQueue {
  private readonly records = new Map<string, OutboxRecord>();
  private counter = 0;

  async enqueue(
    input: Omit<SyncOperationRequest, 'operation_id'> & { operation_id?: string },
  ): Promise<OutboxRecord> {
    // Never overwrite an operation that already exists and is IN_FLIGHT or ACKNOWLEDGED
    if (input.operation_id) {
      const existingById = this.records.get(input.operation_id);
      if (existingById) {
        if (existingById.status === 'IN_FLIGHT' || existingById.status === 'ACKNOWLEDGED') {
          return { ...existingById, payload: { ...existingById.payload } };
        }
        existingById.base_version = input.base_version;
        existingById.payload = { ...input.payload };
        existingById.status = 'PENDING';
        return { ...existingById, payload: { ...existingById.payload } };
      }
    }

    // Build Plan p. 10: Keep one waiting (PENDING) operation per draft and update it;
    // NEVER mutate an operation that is already IN_FLIGHT.
    if (input.resource_type === 'NOTE_DRAFT_UPSERT') {
      for (const existing of this.records.values()) {
        if (
          existing.resource_type === input.resource_type &&
          existing.resource_id === input.resource_id &&
          existing.status === 'PENDING'
        ) {
          existing.base_version = input.base_version;
          existing.payload = { ...input.payload };
          return { ...existing, payload: { ...existing.payload } };
        }
      }
    }

    this.counter += 1;
    const now = Date.now();
    const opId =
      input.operation_id ??
      `00000000-0000-4000-8000-${String(this.counter).padStart(12, '0')}`;
    const record: OutboxRecord = {
      operation_id: opId,
      resource_type: input.resource_type,
      resource_id: input.resource_id,
      base_version: input.base_version,
      payload: { ...input.payload },
      status: 'PENDING',
      attempts: 0,
      created_at_ms: now,
      next_retry_at_ms: now,
    };
    this.records.set(opId, record);
    return { ...record, payload: { ...record.payload } };
  }

  async listPending(nowMs = Date.now()): Promise<OutboxRecord[]> {
    return [...this.records.values()]
      .filter((r) => r.status === 'PENDING' && r.next_retry_at_ms <= nowMs)
      .sort((a, b) => a.created_at_ms - b.created_at_ms)
      .map((r) => ({ ...r, payload: { ...r.payload } }));
  }

  async markInFlight(operationId: string): Promise<void> {
    const rec = this.records.get(operationId);
    if (rec && rec.status === 'PENDING') {
      rec.status = 'IN_FLIGHT';
      rec.attempts += 1;
    }
  }

  async markAcknowledged(operationId: string): Promise<void> {
    const rec = this.records.get(operationId);
    if (rec) {
      rec.status = 'ACKNOWLEDGED';
    }
  }

  async markFailed(
    operationId: string,
    status: 'PENDING' | 'CONFLICT' | 'REJECTED' = 'PENDING',
    nowMs = Date.now(),
  ): Promise<void> {
    const rec = this.records.get(operationId);
    if (rec) {
      rec.status = status;
      if (status === 'PENDING') {
        rec.next_retry_at_ms = nowMs + computeBackoffWithJitterMs(rec.attempts);
      }
    }
  }
}
