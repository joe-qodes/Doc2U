import { Inject, Injectable } from '@nestjs/common';
import {
  type Note,
  NoteDraftPayloadSchema,
  type SyncOperationRequest,
  type SyncOperationType,
} from '@doc2u/contracts';
import type { AuthActor } from '../../common/auth-context';
import { parseRequest } from '../../common/parse-request';
import type { TenantTransaction } from '../../platform/tenant-transactions';
import { NotesService } from '../notes/notes.service';

export type SyncHandlerResult =
  { outcome: 'APPLIED'; version: number } | { outcome: 'CONFLICT'; current: Note };

/**
 * One handler per operation type (Strategy). To sync a new kind of record, such as Tier 3
 * messages, add a handler and register it in SyncModule; SyncService does not change.
 */
export interface SyncOperationHandler {
  readonly type: SyncOperationType;
  /** Throws an HttpException to reject. Must not write anything before it throws. */
  apply(
    tx: TenantTransaction,
    actor: AuthActor,
    operation: SyncOperationRequest,
  ): Promise<SyncHandlerResult>;
}

export const SYNC_OPERATION_HANDLERS = Symbol('SyncOperationHandlers');

@Injectable()
export class NoteDraftHandler implements SyncOperationHandler {
  readonly type = 'NOTE_DRAFT_UPSERT';

  constructor(@Inject(NotesService) private readonly notes: NotesService) {}

  async apply(
    tx: TenantTransaction,
    actor: AuthActor,
    operation: SyncOperationRequest,
  ): Promise<SyncHandlerResult> {
    const payload = parseRequest(NoteDraftPayloadSchema, operation.payload);
    const result = await this.notes.saveDraft(tx, actor, {
      noteId: operation.resource_id,
      baseVersion: operation.base_version,
      body: payload.body,
      consultationId: payload.consultation_id,
    });
    return result.outcome === 'SAVED'
      ? { outcome: 'APPLIED', version: result.note.version }
      : { outcome: 'CONFLICT', current: result.current };
  }
}
