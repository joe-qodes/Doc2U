import { createHash } from 'node:crypto';
import { HttpException, Inject, Injectable } from '@nestjs/common';
import {
  ErrorCodeSchema,
  type SyncBatchRequest,
  type SyncBatchResponse,
  type SyncChangesResponse,
  type SyncOperationRequest,
  type SyncOperationResult,
} from '@doc2u/contracts';
import type { AuthActor } from '../../common/auth-context';
import { type TenantTransaction, TenantTransactions } from '../../platform/tenant-transactions';
import { ChangeLogService } from '../change-log/change-log.service';
import { NotesService } from '../notes/notes.service';
import {
  APPLIED_OPERATIONS_REPOSITORY,
  type AppliedOperationsRepository,
} from './applied-operations.repository';
import { SYNC_OPERATION_HANDLERS, type SyncOperationHandler } from './sync-operation-handler';

@Injectable()
export class SyncService {
  constructor(
    @Inject(TenantTransactions) private readonly transactions: TenantTransactions,
    @Inject(APPLIED_OPERATIONS_REPOSITORY)
    private readonly appliedOperations: AppliedOperationsRepository,
    @Inject(SYNC_OPERATION_HANDLERS) private readonly handlers: readonly SyncOperationHandler[],
    @Inject(ChangeLogService) private readonly changeLog: ChangeLogService,
    @Inject(NotesService) private readonly notes: NotesService,
  ) {}

  /** Each operation has its own transaction, so one conflict does not undo the others. */
  async submit(actor: AuthActor, batch: SyncBatchRequest): Promise<SyncBatchResponse> {
    const results: SyncOperationResult[] = [];
    for (const operation of batch.operations) {
      results.push(await this.process(actor, operation));
    }
    return { results };
  }

  readChanges(actor: AuthActor, cursor: string | undefined): Promise<SyncChangesResponse> {
    return this.transactions.read(actor, async (tx) => {
      const page = await this.changeLog.readAfter(tx, cursor);
      // A note edited five times is sent once, in its latest state.
      const noteIds = [...new Set(page.entries.map((e) => e.resource_id))];
      const notes = await this.notes.findReadable(tx, actor, noteIds);
      return {
        changes: notes.map((note) => ({ resource_type: 'NOTE' as const, note })),
        next_cursor: page.nextCursor,
        has_more: page.hasMore,
      };
    });
  }

  private async process(
    actor: AuthActor,
    operation: SyncOperationRequest,
  ): Promise<SyncOperationResult> {
    const { operation_id } = operation;
    try {
      return await this.transactions.run(actor, (tx) => this.applyOnce(tx, actor, operation));
    } catch (error) {
      // Unexpected faults fail the request, and the client retries with the same IDs.
      if (!(error instanceof HttpException) || error.getStatus() >= 500) throw error;
      const { code, message } = error.getResponse() as { code?: unknown; message?: unknown };
      return {
        outcome: 'REJECTED',
        operation_id,
        code: ErrorCodeSchema.catch('INTERNAL_ERROR').parse(code),
        message: typeof message === 'string' ? message : 'Operation rejected',
      };
    }
  }

  private async applyOnce(
    tx: TenantTransaction,
    actor: AuthActor,
    operation: SyncOperationRequest,
  ): Promise<SyncOperationResult> {
    const { operation_id } = operation;
    const fingerprint = fingerprintOf(operation);

    const key = { userId: actor.userId, operationId: operation_id };
    const earlier = await this.appliedOperations.find(tx, key);
    if (earlier) {
      if (earlier.fingerprint === fingerprint) {
        return { outcome: 'APPLIED', operation_id, version: earlier.version };
      }
      // Answering APPLIED here would silently drop the new content.
      return {
        outcome: 'REJECTED',
        operation_id,
        code: 'VALIDATION_ERROR',
        message: 'operation_id was already used for different content',
      };
    }

    const handler = this.handlers.find((h) => h.type === operation.resource_type);
    if (!handler) {
      return {
        outcome: 'REJECTED',
        operation_id,
        code: 'VALIDATION_ERROR',
        message: `${operation.resource_type} is not supported by sync yet`,
      };
    }

    const result = await handler.apply(tx, actor, operation);
    if (result.outcome === 'APPLIED') {
      await this.appliedOperations.record(tx, key, {
        resourceType: operation.resource_type,
        resourceId: operation.resource_id,
        fingerprint,
        version: result.version,
      });
    }
    return { operation_id, ...result };
  }
}

function fingerprintOf(operation: SyncOperationRequest): string {
  const { resource_type, resource_id, base_version, payload } = operation;
  return createHash('sha256')
    .update(JSON.stringify([resource_type, resource_id, base_version, payload]))
    .digest('hex');
}
