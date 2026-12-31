import type { NoteStatus } from '@doc2u/contracts';
import type { OutboxEntry } from '@doc2u/sync-core';
import { Dexie, type Table } from 'dexie';
import type { Sealed, VaultRecord } from './vault';

/** Set once the note is signed. Its text can no longer change. */
export interface SignedPart {
  at_ms: number;
  /** NoteAddendum[] as JSON. */
  addenda: Sealed;
}

export interface NoteRow {
  id: string;
  consultation_id: string;
  status: NoteStatus;
  /** Latest server version this device knows. 0 until the first sync. */
  version: number;
  /** Counts local body changes, so an editor can tell its text is out of date. */
  revision: number;
  updated_at_ms: number;
  body: Sealed;
  /** The server's copy, kept beside ours until the user merges them. */
  conflict?: { version: number; body: Sealed; signed?: SignedPart };
  signed?: SignedPart;
  /** Unsent addendum. The id changes with the text and becomes the request's Idempotency-Key. */
  addendum?: { id: string; body: Sealed };
}

export type OutboxRow = OutboxEntry & { payload: Sealed; error?: string };

export interface MetaValues {
  vault: VaultRecord;
  cursor: string;
  lastSyncAt: number;
}

export type MetaRow = {
  [K in keyof MetaValues]: { key: K; value: MetaValues[K] };
}[keyof MetaValues];

export class NoteDb extends Dexie {
  notes!: Table<NoteRow, string>;
  outbox!: Table<OutboxRow, string>;
  meta!: Table<MetaRow, MetaRow['key']>;

  constructor(name: string) {
    super(name);
    this.version(1).stores({
      notes: 'id',
      outbox: 'operation_id, resource_id',
      meta: 'key',
    });
  }

  async readMeta<K extends keyof MetaValues>(key: K): Promise<MetaValues[K] | null> {
    const row = await this.meta.get(key);
    return (row?.value as MetaValues[K] | undefined) ?? null;
  }
}
