import { SYNC_LIMITS, type SyncOperationRequest, type SyncOperationType } from '@doc2u/contracts';

// Outbox rules shared by web, Android and the Tier 3 message fallback.
// Pure functions only: no storage, network, clock or UI, so every rule is testable on its own.

export type OutboxItemStatus = 'PENDING' | 'IN_FLIGHT' | 'ACKNOWLEDGED' | 'CONFLICT' | 'REJECTED';

export interface OutboxRecord {
  operation_id: string;
  resource_type: SyncOperationType;
  resource_id: string;
  base_version: number;
  payload: Record<string, unknown>;
  status: OutboxItemStatus;
  attempts: number;
  created_at_ms: number;
  next_retry_at_ms: number;
}

/** An outbox entry without its payload, which stores keep encrypted. */
export type OutboxEntry = Omit<OutboxRecord, 'payload'>;

export function computeBackoffWithJitterMs(
  attempt: number,
  baseMs = 1_000,
  maxMs = 60_000,
  random = Math.random,
): number {
  const clampedRandom = Math.min(1, Math.max(0, random()));
  const exp = Math.min(maxMs, baseMs * 2 ** Math.max(0, attempt));
  const jitter = exp * 0.25 * clampedRandom;
  return Math.min(maxMs, Math.round(exp + jitter));
}

/** Once sent, an operation may already be applied on the server even if no reply arrived. */
export function isSealed(entry: OutboxEntry): boolean {
  return entry.attempts > 0 || entry.status === 'IN_FLIGHT';
}

export interface EditPlan {
  entry: OutboxEntry;
  /** Entries for the same resource that `entry` replaces. */
  removeOperationIds: string[];
}

/**
 * Decides which outbox entry a new local edit goes into.
 *
 * Keeps one waiting operation per resource and overwrites it on each edit. An operation that
 * was already sent is never changed: the edit goes into a follow-up that waits behind it.
 */
export function planEdit(
  existing: readonly OutboxEntry[],
  edit: {
    operation_id: string;
    resource_type: SyncOperationType;
    resource_id: string;
    base_version: number;
    now_ms: number;
  },
): EditPlan {
  const own = existing.filter((e) => e.resource_id === edit.resource_id);
  const waiting = own.find((e) => e.status === 'PENDING' && !isSealed(e));
  if (waiting) {
    return { entry: waiting, removeOperationIds: [] };
  }

  const active = own.filter((e) => e.status !== 'REJECTED');
  const lastCreated = Math.max(0, ...active.map((e) => e.created_at_ms));
  return {
    entry: {
      operation_id: edit.operation_id,
      resource_type: edit.resource_type,
      resource_id: edit.resource_id,
      base_version: edit.base_version,
      status: 'PENDING',
      attempts: 0,
      // Strictly increasing per resource, so a follow-up always sorts after its predecessor.
      created_at_ms: Math.max(edit.now_ms, lastCreated + 1),
      next_retry_at_ms: 0,
    },
    removeOperationIds: own.filter((e) => e.status === 'REJECTED').map((e) => e.operation_id),
  };
}

/**
 * Picks the operations to send now: only the oldest one per resource, because a follow-up
 * needs the version its predecessor produces.
 *
 * Call only while holding the sync lock. An IN_FLIGHT entry found then belongs to a run that
 * died, so it is sent again with its original operation_id.
 */
export function selectDispatchable<T extends OutboxEntry>(
  entries: readonly T[],
  nowMs: number,
  limit: number = SYNC_LIMITS.maxOperations,
): T[] {
  const heads = new Map<string, T>();
  for (const entry of entries) {
    if (entry.status !== 'PENDING' && entry.status !== 'IN_FLIGHT') continue;
    const head = heads.get(entry.resource_id);
    if (!head || entry.created_at_ms < head.created_at_ms) heads.set(entry.resource_id, entry);
  }
  return [...heads.values()]
    .filter((e) => e.status === 'IN_FLIGHT' || e.next_retry_at_ms <= nowMs)
    .sort((a, b) => a.created_at_ms - b.created_at_ms)
    .slice(0, limit);
}

export function toOperationRequest(record: OutboxRecord): SyncOperationRequest {
  return {
    operation_id: record.operation_id,
    resource_type: record.resource_type,
    resource_id: record.resource_id,
    base_version: record.base_version,
    payload: record.payload,
  };
}

/** Splits operations into requests that respect the operation and byte limits. */
export function splitIntoBatches(
  records: readonly OutboxRecord[],
  maxBytes: number = SYNC_LIMITS.maxBatchBytes,
  maxOperations: number = SYNC_LIMITS.maxOperations,
): OutboxRecord[][] {
  const envelopeBytes = utf8Length('{"operations":[]}');
  const batches: OutboxRecord[][] = [];
  let current: OutboxRecord[] = [];
  let bytes = envelopeBytes;
  for (const record of records) {
    const size = utf8Length(JSON.stringify(toOperationRequest(record))) + 1;
    if (current.length > 0 && (bytes + size > maxBytes || current.length >= maxOperations)) {
      batches.push(current);
      current = [];
      bytes = envelopeBytes;
    }
    current.push(record);
    bytes += size;
  }
  if (current.length > 0) batches.push(current);
  return batches;
}

/** Counted by hand because React Native and older runtimes may lack TextEncoder. */
function utf8Length(text: string): number {
  let bytes = 0;
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0;
    bytes += code < 0x80 ? 1 : code < 0x800 ? 2 : code < 0x10000 ? 3 : 4;
  }
  return bytes;
}
