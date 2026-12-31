import type {
  Note,
  NoteAddendum,
  NoteDraftPayload,
  SyncChange,
  SyncOperationResult,
} from '@doc2u/contracts';
import {
  planEdit,
  selectDispatchable,
  type OutboxEntry,
  type OutboxRecord,
  type SyncStore,
} from '@doc2u/sync-core';
import { readMeta, writeMeta, type LocalStore, type SqlConnection } from '../storage/local-store';

export type NoteSyncStatus = 'SAVED_ON_DEVICE' | 'SYNCING' | 'SYNCED' | 'CONFLICT' | 'REJECTED';

/** What the server had when it differed from this phone. */
export interface ServerCopy {
  version: number;
  body: string;
  signedAt: string | null;
  addenda: NoteAddendum[];
}

export interface LocalNote {
  id: string;
  consultationId: string;
  body: string;
  /** Latest server version this phone knows. 0 until the first sync. */
  version: number;
  /** Counts local body changes, so an editor can tell its text is out of date. */
  revision: number;
  updatedAtMs: number;
  signedAt: string | null;
  addenda: NoteAddendum[];
  /** Kept beside our text until the user decides. */
  conflict: ServerCopy | null;
}

export interface NoteSummary {
  id: string;
  updatedAtMs: number;
  revision: number;
  sync: NoteSyncStatus;
  signed: boolean;
  conflictVersion: number | null;
  error: string | null;
}

/** The other version changed while the user was deciding. Nothing was written. */
export class StaleConflictError extends Error {
  constructor() {
    super('The other version changed again. Please check it once more.');
    this.name = 'StaleConflictError';
  }
}

interface NoteRow {
  id: string;
  consultation_id: string;
  body: string;
  version: number;
  revision: number;
  updated_at_ms: number;
  signed_at: string | null;
  addenda: string;
  conflict: string | null;
}
type OutboxRow = OutboxEntry & { payload: string; error: string | null };

/**
 * Notes and their outbox in the encrypted database. The outbox rules live in sync-core and are
 * the same as on web; this class only makes them durable.
 */
export class SqlNoteStore implements SyncStore {
  constructor(
    private readonly store: LocalStore,
    private readonly newId: () => string,
    private readonly now: () => number = Date.now,
  ) {}

  async listSummaries(): Promise<NoteSummary[]> {
    return this.store.read(async (db) => {
      const notes = await db.getAllAsync<Omit<NoteRow, 'body' | 'addenda'>>(
        `SELECT id, version, revision, updated_at_ms, signed_at, conflict
           FROM notes ORDER BY updated_at_ms DESC`,
        [],
      );
      const operations = await db.getAllAsync<Pick<OutboxRow, 'resource_id' | 'status' | 'error'>>(
        'SELECT resource_id, status, error FROM outbox',
        [],
      );
      return notes.map((row) => {
        const own = operations.filter((op) => op.resource_id === row.id);
        const rejected = own.find((op) => op.status === 'REJECTED');
        const conflict = parseConflict(row.conflict);
        let sync: NoteSyncStatus = 'SYNCED';
        if (conflict) sync = 'CONFLICT';
        else if (rejected) sync = 'REJECTED';
        else if (own.some((op) => op.status === 'IN_FLIGHT')) sync = 'SYNCING';
        else if (own.length > 0) sync = 'SAVED_ON_DEVICE';
        return {
          id: row.id,
          updatedAtMs: row.updated_at_ms,
          revision: row.revision,
          sync,
          signed: row.signed_at !== null,
          conflictVersion: conflict?.version ?? null,
          error: rejected?.error ?? null,
        };
      });
    });
  }

  openNote(id: string): Promise<LocalNote | null> {
    return this.store.read((db) => findNote(db, id));
  }

  /** Notes the server does not have in their latest form. */
  async countUnsent(): Promise<number> {
    return (await this.listSummaries()).filter((note) => note.sync !== 'SYNCED').length;
  }

  /**
   * Saves the draft and its outbox entry together. If a newer copy arrived from the server while
   * the user was typing, both are kept as a conflict instead.
   */
  saveDraft(input: {
    id: string;
    consultationId: string;
    body: string;
    /** Revision the text was typed on. 0 for a new note. */
    basedOnRevision: number;
  }): Promise<LocalNote> {
    return this.store.write(async (db) => {
      const stored = await findNote(db, input.id);
      const overtaken = stored !== null && stored.revision !== input.basedOnRevision;
      const next: LocalNote = {
        id: input.id,
        consultationId: input.consultationId,
        body: input.body,
        version: stored?.version ?? 0,
        revision: (stored?.revision ?? 0) + 1,
        updatedAtMs: this.now(),
        signedAt: null,
        addenda: [],
        conflict:
          stored?.conflict ?? (stored && (overtaken || stored.signedAt) ? copyOf(stored) : null),
      };
      await putNote(db, next);
      if (!next.conflict) await this.queueEdit(db, next);
      return next;
    });
  }

  /** Saves the merged text as a new operation on top of the server version the user saw. */
  resolveConflict(id: string, seenVersion: number, mergedBody: string): Promise<void> {
    return this.store.write(async (db) => {
      const note = await findNote(db, id);
      if (note?.conflict?.version !== seenVersion || note.conflict.signedAt) {
        throw new StaleConflictError();
      }
      const merged: LocalNote = {
        ...note,
        body: mergedBody,
        version: seenVersion,
        revision: note.revision + 1,
        updatedAtMs: this.now(),
        conflict: null,
      };
      await putNote(db, merged);
      await this.queueEdit(db, merged);
    });
  }

  /** Takes the signed copy from the server and drops this phone's text. */
  acceptSignedCopy(id: string, seenVersion: number): Promise<void> {
    return this.store.write(async (db) => {
      const note = await findNote(db, id);
      if (note?.conflict?.version !== seenVersion || !note.conflict.signedAt) {
        throw new StaleConflictError();
      }
      await putNote(db, { ...note, ...note.conflict, revision: note.revision + 1, conflict: null });
    });
  }

  /** Clears retry delays, for when the network is known to be back. */
  async retryNow(): Promise<void> {
    await this.store.write((db) => db.runAsync('UPDATE outbox SET next_retry_at_ms = 0', []));
  }

  lastSyncedAt(): Promise<number | null> {
    return this.store.read(async (db) => {
      const value = await readMeta(db, 'notesSyncedAt');
      return value === null ? null : Number(value);
    });
  }

  // --- SyncStore ---------------------------------------------------------------------------

  claimDispatchable(nowMs: number): Promise<OutboxRecord[]> {
    return this.store.write(async (db) => {
      const rows = await db.getAllAsync<OutboxRow>('SELECT * FROM outbox', []);
      const claimed: OutboxRecord[] = [];
      for (const { error: _error, payload, ...entry } of selectDispatchable(rows, nowMs)) {
        const attempts = entry.attempts + 1;
        await db.runAsync(
          `UPDATE outbox SET status = 'IN_FLIGHT', attempts = ? WHERE operation_id = ?`,
          [attempts, entry.operation_id],
        );
        claimed.push({
          ...entry,
          status: 'IN_FLIGHT',
          attempts,
          payload: JSON.parse(payload) as Record<string, unknown>,
        });
      }
      return claimed;
    });
  }

  settle(operation: OutboxRecord, result: SyncOperationResult): Promise<void> {
    const { operation_id: operationId, resource_id: noteId } = operation;
    return this.store.write(async (db) => {
      switch (result.outcome) {
        case 'APPLIED':
          await db.runAsync(
            `DELETE FROM outbox WHERE operation_id = ? OR (resource_id = ? AND status = 'REJECTED')`,
            [operationId, noteId],
          );
          // A waiting follow-up was typed on top of this edit, so it builds on its version.
          await db.runAsync('UPDATE outbox SET base_version = ? WHERE resource_id = ?', [
            result.version,
            noteId,
          ]);
          await db.runAsync('UPDATE notes SET version = ? WHERE id = ?', [result.version, noteId]);
          break;
        case 'CONFLICT':
          // The note row still holds the user's newest text, so no operation is needed.
          await db.runAsync('DELETE FROM outbox WHERE resource_id = ?', [noteId]);
          await setConflict(db, noteId, toServerCopy(result.current));
          break;
        case 'REJECTED':
          await db.runAsync(
            `UPDATE outbox SET status = 'REJECTED', error = ? WHERE operation_id = ?`,
            [result.message, operationId],
          );
          break;
      }
    });
  }

  async release(operation: OutboxRecord, nextRetryAtMs: number): Promise<void> {
    await this.store.write((db) =>
      db.runAsync(
        `UPDATE outbox SET status = 'PENDING', next_retry_at_ms = ? WHERE operation_id = ?`,
        [nextRetryAtMs, operation.operation_id],
      ),
    );
  }

  readCursor(): Promise<string | null> {
    return this.store.read((db) => readMeta(db, 'notesCursor'));
  }

  async resetCursor(): Promise<void> {
    await this.store.write((db) => db.runAsync('DELETE FROM meta WHERE key = ?', ['notesCursor']));
  }

  applyChanges(changes: SyncChange[], nextCursor: string): Promise<void> {
    return this.store.write(async (db) => {
      for (const { note } of changes) await takeServerNote(db, note);
      await writeMeta(db, 'notesCursor', nextCursor);
    });
  }

  recordSuccessfulSync(nowMs: number): Promise<void> {
    return this.store.write((db) => writeMeta(db, 'notesSyncedAt', String(nowMs)));
  }

  /** Runs inside the caller's transaction. */
  private async queueEdit(db: SqlConnection, note: LocalNote): Promise<void> {
    const payload: NoteDraftPayload = { consultation_id: note.consultationId, body: note.body };
    const own = await db.getAllAsync<OutboxRow>('SELECT * FROM outbox WHERE resource_id = ?', [
      note.id,
    ]);
    const { entry, removeOperationIds } = planEdit(own, {
      operation_id: this.newId(),
      resource_type: 'NOTE_DRAFT_UPSERT',
      resource_id: note.id,
      base_version: note.version,
      now_ms: this.now(),
    });
    for (const id of removeOperationIds) {
      await db.runAsync('DELETE FROM outbox WHERE operation_id = ?', [id]);
    }
    await db.runAsync(
      `INSERT OR REPLACE INTO outbox (operation_id, resource_type, resource_id, base_version,
         payload, status, attempts, created_at_ms, next_retry_at_ms, error)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
      [
        entry.operation_id,
        entry.resource_type,
        entry.resource_id,
        entry.base_version,
        JSON.stringify(payload),
        entry.status,
        entry.attempts,
        entry.created_at_ms,
        entry.next_retry_at_ms,
      ],
    );
  }
}

async function findNote(db: SqlConnection, id: string): Promise<LocalNote | null> {
  const row = await db.getFirstAsync<NoteRow>('SELECT * FROM notes WHERE id = ?', [id]);
  return (
    row && {
      id: row.id,
      consultationId: row.consultation_id,
      body: row.body,
      version: row.version,
      revision: row.revision,
      updatedAtMs: row.updated_at_ms,
      signedAt: row.signed_at,
      addenda: JSON.parse(row.addenda) as NoteAddendum[],
      conflict: parseConflict(row.conflict),
    }
  );
}

async function putNote(db: SqlConnection, note: LocalNote): Promise<void> {
  await db.runAsync(
    `INSERT OR REPLACE INTO notes (id, consultation_id, body, version, revision, updated_at_ms,
       signed_at, addenda, conflict) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      note.id,
      note.consultationId,
      note.body,
      note.version,
      note.revision,
      note.updatedAtMs,
      note.signedAt,
      JSON.stringify(note.addenda),
      note.conflict && JSON.stringify(note.conflict),
    ],
  );
}

async function setConflict(db: SqlConnection, id: string, copy: ServerCopy): Promise<void> {
  await db.runAsync('UPDATE notes SET conflict = ? WHERE id = ?', [JSON.stringify(copy), id]);
}

async function takeServerNote(db: SqlConnection, note: Note): Promise<void> {
  const local = await findNote(db, note.id);
  if (local?.conflict) {
    if (note.version > local.conflict.version) await setConflict(db, note.id, toServerCopy(note));
    return;
  }
  // Unsent edits win locally. Sending them will report the conflict.
  const unsent = await db.getFirstAsync('SELECT 1 FROM outbox WHERE resource_id = ?', [note.id]);
  if (unsent || (local && local.version >= note.version)) return;
  await putNote(db, {
    ...toServerCopy(note),
    id: note.id,
    consultationId: note.consultation_id,
    revision: (local?.revision ?? 0) + 1,
    updatedAtMs: Date.parse(note.updated_at),
    conflict: null,
  });
}

const toServerCopy = (note: Note): ServerCopy => ({
  version: note.version,
  body: note.body,
  signedAt: note.signed_at,
  addenda: note.addenda,
});

const copyOf = ({ version, body, signedAt, addenda }: LocalNote): ServerCopy => ({
  version,
  body,
  signedAt,
  addenda,
});

const parseConflict = (value: string | null): ServerCopy | null =>
  value === null ? null : (JSON.parse(value) as ServerCopy);
