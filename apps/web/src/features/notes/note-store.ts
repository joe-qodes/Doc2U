import type {
  Note,
  NoteAddendum,
  NoteDraftPayload,
  SyncChange,
  SyncOperationResult,
} from '@doc2u/contracts';
import { planEdit, selectDispatchable, type OutboxRecord, type SyncStore } from '@doc2u/sync-core';
import type { NoteDb, NoteRow, OutboxRow, SignedPart } from './note-db';
import type { Sealed, Vault } from './vault';

export type NoteSyncStatus = 'SAVED_ON_DEVICE' | 'SYNCING' | 'SYNCED' | 'CONFLICT' | 'REJECTED';

/** List data only. Bodies stay encrypted until a note is opened. */
export interface NoteSummary {
  id: string;
  consultationId: string;
  revision: number;
  updatedAtMs: number;
  sync: NoteSyncStatus;
  signed: boolean;
  hasAddendumDraft: boolean;
  conflictVersion: number | null;
  error: string | null;
}

export interface SignedContent {
  atMs: number;
  addenda: NoteAddendum[];
}

export interface AddendumDraft {
  id: string;
  text: string;
}

export interface OpenedNote {
  id: string;
  consultationId: string;
  body: string;
  version: number;
  revision: number;
  signed: SignedContent | null;
  addendum: AddendumDraft | null;
  conflict: { version: number; body: string; signed: boolean } | null;
}

export interface SaveDraftInput {
  id: string;
  consultationId: string;
  body: string;
  /** Revision the text was based on. 0 for a new note. */
  basedOnRevision: number;
}

/** The stored draft moved on, for example in another tab. Nothing was written. */
export class StaleDraftError extends Error {
  constructor() {
    super('This draft was changed somewhere else');
    this.name = 'StaleDraftError';
  }
}

export class SignedNoteError extends Error {
  constructor() {
    super('This note is signed and can no longer be edited');
    this.name = 'SignedNoteError';
  }
}

interface SealedServerCopy {
  note: Note;
  body: Sealed;
  signed?: SignedPart;
}

/**
 * Encrypted notes and their outbox. The outbox rules live in sync-core; this class only makes
 * them durable. All encryption happens before a transaction opens, because IndexedDB commits
 * as soon as it waits for anything else.
 */
export class NoteStore implements SyncStore {
  constructor(
    private readonly db: NoteDb,
    private readonly vault: Vault,
    private readonly now: () => number = Date.now,
  ) {}

  async listSummaries(): Promise<NoteSummary[]> {
    const { notes, outbox } = this.db;
    const [rows, operations] = await this.db.transaction('r', notes, outbox, () =>
      Promise.all([notes.toArray(), outbox.toArray()]),
    );
    return rows
      .map((row) => summarise(row, operations))
      .sort((a, b) => b.updatedAtMs - a.updatedAtMs);
  }

  async openNote(id: string): Promise<OpenedNote | null> {
    const row = await this.db.notes.get(id);
    if (!row) return null;
    return {
      id,
      consultationId: row.consultation_id,
      body: await this.vault.open(noteContext(id), row.body),
      version: row.version,
      revision: row.revision,
      signed: row.signed
        ? {
            atMs: row.signed.at_ms,
            addenda: JSON.parse(
              await this.vault.open(addendaContext(id), row.signed.addenda),
            ) as NoteAddendum[],
          }
        : null,
      addendum: row.addendum
        ? {
            id: row.addendum.id,
            text: await this.vault.open(addendumDraftContext(id), row.addendum.body),
          }
        : null,
      conflict: row.conflict
        ? {
            version: row.conflict.version,
            body: await this.vault.open(noteContext(id), row.conflict.body),
            signed: row.conflict.signed !== undefined,
          }
        : null,
    };
  }

  /** Saves the draft and its outbox entry together. Returns the new revision. */
  async saveDraft(input: SaveDraftInput): Promise<number> {
    return this.write(input, (row) => {
      if ((row?.revision ?? 0) !== input.basedOnRevision) throw new StaleDraftError();
      // During a conflict, keep the user's text safe but send nothing until they merge.
      return { baseVersion: row?.version ?? 0, conflict: row?.conflict };
    });
  }

  /** Saves the merged text as a new operation on top of the server version the user saw. */
  async resolveConflict(input: SaveDraftInput & { seenVersion: number }): Promise<number> {
    return this.write(input, (row) => {
      if (row?.revision !== input.basedOnRevision || row.conflict?.version !== input.seenVersion) {
        throw new StaleDraftError();
      }
      if (row.conflict.signed) throw new SignedNoteError();
      return { baseVersion: input.seenVersion, conflict: undefined };
    });
  }

  /**
   * Saves the unsent addendum, or removes it when `text` is blank. Returns the new draft's id.
   * `basedOnId` is the draft the text was typed on, so two tabs cannot overwrite each other.
   */
  async saveAddendumDraft(
    noteId: string,
    text: string,
    basedOnId: string | null,
  ): Promise<string | null> {
    const next = await this.sealAddendumDraft(noteId, text);
    const { notes } = this.db;
    await this.db.transaction('rw', notes, async () => {
      const row = await notes.get(noteId);
      if (!row || (row.addendum?.id ?? null) !== basedOnId) throw new StaleDraftError();
      await notes.update(noteId, { addendum: next });
    });
    return next?.id ?? null;
  }

  /** Takes the signed server copy and keeps the user's own text as an addendum draft. */
  async acceptSignedCopy(noteId: string, seenVersion: number): Promise<void> {
    const mine = await this.openNote(noteId);
    if (!mine) return;
    const { notes } = this.db;
    const kept = [mine.addendum?.text, mine.body].filter((text) => text?.trim()).join('\n\n');
    const draft = await this.sealAddendumDraft(noteId, kept);
    await this.db.transaction('rw', notes, async () => {
      const row = await notes.get(noteId);
      if (!row?.conflict?.signed) throw new StaleDraftError();
      if (row.revision !== mine.revision || row.conflict.version !== seenVersion) {
        throw new StaleDraftError();
      }
      if ((row.addendum?.id ?? null) !== (mine.addendum?.id ?? null)) throw new StaleDraftError();
      const { conflict, addendum: _old, ...rest } = row;
      await notes.put({
        ...rest,
        ...conflict,
        status: 'SIGNED',
        revision: row.revision + 1,
        ...(draft && { addendum: draft }),
      });
    });
  }

  private async sealAddendumDraft(noteId: string, text: string): Promise<NoteRow['addendum']> {
    if (text.trim() === '') return undefined;
    return {
      id: crypto.randomUUID(),
      body: await this.vault.seal(addendumDraftContext(noteId), text),
    };
  }

  private async write(
    input: SaveDraftInput,
    decide: (row: NoteRow | undefined) => {
      baseVersion: number;
      conflict: NoteRow['conflict'];
    },
  ): Promise<number> {
    const payload: NoteDraftPayload = {
      consultation_id: input.consultationId,
      body: input.body,
    };
    const [sealedBody, sealedPayload] = await Promise.all([
      this.vault.seal(noteContext(input.id), input.body),
      this.vault.seal(outboxContext(input.id), JSON.stringify(payload)),
    ]);
    const now = this.now();
    const { notes, outbox } = this.db;

    return this.db.transaction('rw', notes, outbox, async () => {
      const row = await notes.get(input.id);
      if (row?.signed) throw new SignedNoteError();
      const { baseVersion, conflict } = decide(row);
      const revision = (row?.revision ?? 0) + 1;
      await notes.put({
        id: input.id,
        consultation_id: input.consultationId,
        status: 'DRAFT',
        version: baseVersion,
        revision,
        updated_at_ms: now,
        body: sealedBody,
        ...(conflict && { conflict }),
        ...(row?.addendum && { addendum: row.addendum }),
      });
      if (!conflict) {
        const plan = planEdit(await outbox.where('resource_id').equals(input.id).toArray(), {
          operation_id: crypto.randomUUID(),
          resource_type: 'NOTE_DRAFT_UPSERT',
          resource_id: input.id,
          base_version: baseVersion,
          now_ms: now,
        });
        await outbox.bulkDelete(plan.removeOperationIds);
        await outbox.put({ ...plan.entry, payload: sealedPayload });
      }
      return revision;
    });
  }

  /** Clears retry delays, for when the network is known to be back. */
  async retryNow(): Promise<void> {
    await this.db.outbox.toCollection().modify({ next_retry_at_ms: 0 });
  }

  // --- SyncStore ---------------------------------------------------------------------------

  async claimDispatchable(nowMs: number): Promise<OutboxRecord[]> {
    const { outbox } = this.db;
    const claimed = await this.db.transaction('rw', outbox, async () => {
      const rows = selectDispatchable(await outbox.toArray(), nowMs).map((row): OutboxRow => ({
        ...row,
        status: 'IN_FLIGHT',
        attempts: row.attempts + 1,
      }));
      await outbox.bulkPut(rows);
      return rows;
    });
    return Promise.all(
      claimed.map(async ({ payload, error: _error, ...entry }) => ({
        ...entry,
        payload: JSON.parse(
          await this.vault.open(outboxContext(entry.resource_id), payload),
        ) as Record<string, unknown>,
      })),
    );
  }

  async settle(operation: OutboxRecord, result: SyncOperationResult): Promise<void> {
    const { notes, outbox } = this.db;
    const noteId = operation.resource_id;
    const theirs = result.outcome === 'CONFLICT' ? await this.sealServerCopy(result.current) : null;

    await this.db.transaction('rw', notes, outbox, async () => {
      const sameNote = outbox.where('resource_id').equals(noteId);
      switch (result.outcome) {
        case 'APPLIED':
          await outbox.delete(operation.operation_id);
          await sameNote.filter((row) => row.status === 'REJECTED').delete();
          // A waiting follow-up was typed on top of this edit, so it builds on its version.
          await outbox.where('resource_id').equals(noteId).modify({ base_version: result.version });
          await notes.update(noteId, { version: result.version });
          break;
        case 'CONFLICT':
          // The note row still holds the user's newest text, so no operation is needed.
          await sameNote.delete();
          await notes.update(noteId, { conflict: asConflict(theirs!) });
          break;
        case 'REJECTED':
          await outbox.update(operation.operation_id, {
            status: 'REJECTED',
            error: result.message,
          });
          break;
      }
    });
  }

  async release(operation: OutboxRecord, nextRetryAtMs: number): Promise<void> {
    await this.db.outbox.update(operation.operation_id, {
      status: 'PENDING',
      next_retry_at_ms: nextRetryAtMs,
    });
  }

  readCursor(): Promise<string | null> {
    return this.db.readMeta('cursor');
  }

  async resetCursor(): Promise<void> {
    await this.db.meta.delete('cursor');
  }

  async applyChanges(changes: SyncChange[], nextCursor: string): Promise<void> {
    const incoming = await Promise.all(changes.map(({ note }) => this.sealServerCopy(note)));
    const { notes, outbox, meta } = this.db;
    await this.db.transaction('rw', notes, outbox, meta, async () => {
      for (const copy of incoming) await this.takeServerCopy(copy);
      await meta.put({ key: 'cursor', value: nextCursor });
    });
  }

  /** Stores the server's reply to a direct request, by the same rules as a pull. */
  async applyServerNote(note: Note): Promise<void> {
    const copy = await this.sealServerCopy(note);
    const { notes, outbox } = this.db;
    await this.db.transaction('rw', notes, outbox, () => this.takeServerCopy(copy));
  }

  /** Runs inside the caller's transaction. */
  private async takeServerCopy(copy: SealedServerCopy): Promise<void> {
    const { notes, outbox } = this.db;
    const { note } = copy;
    const local = await notes.get(note.id);
    if (local?.conflict) {
      if (note.version > local.conflict.version) {
        await notes.update(note.id, { conflict: asConflict(copy) });
      }
      return;
    }
    // Unsent edits win locally. Sending them will report the conflict.
    if ((await outbox.where('resource_id').equals(note.id).count()) > 0) return;
    if (local && local.version >= note.version) return;
    const draft = local?.addendum;
    const delivered = note.addenda.some((addendum) => addendum.id === draft?.id);
    await notes.put({
      id: note.id,
      consultation_id: note.consultation_id,
      status: note.status,
      version: note.version,
      revision: (local?.revision ?? 0) + 1,
      updated_at_ms: Date.parse(note.updated_at),
      body: copy.body,
      ...(copy.signed && { signed: copy.signed }),
      ...(draft && !delivered && { addendum: draft }),
    });
  }

  private async sealServerCopy(note: Note): Promise<SealedServerCopy> {
    const body = await this.vault.seal(noteContext(note.id), note.body);
    if (note.signed_at === null) return { note, body };
    const addenda = await this.vault.seal(addendaContext(note.id), JSON.stringify(note.addenda));
    return { note, body, signed: { at_ms: Date.parse(note.signed_at), addenda } };
  }

  async recordSuccessfulSync(nowMs: number): Promise<void> {
    await this.db.meta.put({ key: 'lastSyncAt', value: nowMs });
  }
}

function asConflict({ note, body, signed }: SealedServerCopy): NonNullable<NoteRow['conflict']> {
  return { version: note.version, body, ...(signed && { signed }) };
}

function summarise(row: NoteRow, operations: readonly OutboxRow[]): NoteSummary {
  const own = operations.filter((op) => op.resource_id === row.id);
  const rejected = own.find((op) => op.status === 'REJECTED');
  let sync: NoteSyncStatus = 'SYNCED';
  if (row.conflict) sync = 'CONFLICT';
  else if (rejected) sync = 'REJECTED';
  else if (own.some((op) => op.status === 'IN_FLIGHT')) sync = 'SYNCING';
  else if (own.length > 0) sync = 'SAVED_ON_DEVICE';
  return {
    id: row.id,
    consultationId: row.consultation_id,
    revision: row.revision,
    updatedAtMs: row.updated_at_ms,
    sync,
    signed: row.signed !== undefined,
    hasAddendumDraft: row.addendum !== undefined,
    conflictVersion: row.conflict?.version ?? null,
    error: rejected?.error ?? null,
  };
}

const noteContext = (id: string) => `note:${id}`;
const addendaContext = (id: string) => `addenda:${id}`;
const addendumDraftContext = (id: string) => `addendum-draft:${id}`;
const outboxContext = (id: string) => `outbox:${id}`;
