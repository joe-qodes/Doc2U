import type {
  SyncBatchRequest,
  SyncBatchResponse,
  SyncChange,
  SyncChangesResponse,
  SyncOperationResult,
} from '@doc2u/contracts';
import {
  computeBackoffWithJitterMs,
  splitIntoBatches,
  toOperationRequest,
  type OutboxRecord,
} from './outbox';

/** Local persistence the engine needs. Dexie implements it on web, SQLCipher on Android. */
export interface SyncStore {
  /** Atomically marks the dispatchable operations IN_FLIGHT, counts the attempt, returns them. */
  claimDispatchable(nowMs: number): Promise<OutboxRecord[]>;
  /** Applies the server's answer to one operation in a single local transaction. */
  settle(operation: OutboxRecord, result: SyncOperationResult): Promise<void>;
  /** Puts an unanswered operation back, keeping its operation_id. */
  release(operation: OutboxRecord, nextRetryAtMs: number): Promise<void>;
  readCursor(): Promise<string | null>;
  /** Saves pulled changes and the cursor together. Must not touch records with unsent edits. */
  applyChanges(changes: SyncChange[], nextCursor: string): Promise<void>;
  /** Forgets the cursor only. Local drafts and the outbox stay. */
  resetCursor(): Promise<void>;
  recordSuccessfulSync(nowMs: number): Promise<void>;
}

export interface SyncTransport {
  submit(batch: SyncBatchRequest): Promise<SyncBatchResponse>;
  pull(cursor: string | null): Promise<SyncChangesResponse>;
  /** True when the server says the cursor is unusable (410 SYNC_RESYNC_REQUIRED). */
  isResyncRequired(error: unknown): boolean;
}

/** Runs `work` while no other tab or task is syncing the same store. */
export type ExclusiveRunner = <T>(work: () => Promise<T>) => Promise<T>;

export interface SyncEngineDependencies {
  store: SyncStore;
  transport: SyncTransport;
  runExclusive: ExclusiveRunner;
  now?: () => number;
  random?: () => number;
}

/** Push, then pull. Push goes first so the pull already reflects this device's edits. */
export class SyncEngine {
  private readonly store: SyncStore;
  private readonly transport: SyncTransport;
  private readonly runExclusive: ExclusiveRunner;
  private readonly now: () => number;
  private readonly random: () => number;

  constructor(dependencies: SyncEngineDependencies) {
    this.store = dependencies.store;
    this.transport = dependencies.transport;
    this.runExclusive = dependencies.runExclusive;
    this.now = dependencies.now ?? Date.now;
    this.random = dependencies.random ?? Math.random;
  }

  /** Rejects if the server could not be reached. Local data is safe either way. */
  sync(): Promise<void> {
    return this.runExclusive(async () => {
      await this.push();
      await this.pull();
      await this.store.recordSuccessfulSync(this.now());
    });
  }

  private async push(): Promise<void> {
    for (;;) {
      const claimed = await this.store.claimDispatchable(this.now());
      if (claimed.length === 0) return;

      const unanswered = new Map(claimed.map((op) => [op.operation_id, op]));
      try {
        for (const batch of splitIntoBatches(claimed)) {
          const { results } = await this.transport.submit({
            operations: batch.map(toOperationRequest),
          });
          for (const result of results) {
            const operation = unanswered.get(result.operation_id);
            if (!operation) continue;
            await this.store.settle(operation, result);
            unanswered.delete(result.operation_id);
          }
        }
      } finally {
        for (const operation of unanswered.values()) {
          const delay = computeBackoffWithJitterMs(
            operation.attempts - 1,
            undefined,
            undefined,
            this.random,
          );
          await this.store.release(operation, this.now() + delay);
        }
      }
    }
  }

  private async pull(): Promise<void> {
    let cursor = await this.store.readCursor();
    let hasReset = false;
    for (;;) {
      let page: SyncChangesResponse;
      try {
        page = await this.transport.pull(cursor);
      } catch (error) {
        if (hasReset || !this.transport.isResyncRequired(error)) throw error;
        hasReset = true;
        cursor = null;
        await this.store.resetCursor();
        continue;
      }
      await this.store.applyChanges(page.changes, page.next_cursor);
      cursor = page.next_cursor;
      if (!page.has_more) return;
    }
  }
}
