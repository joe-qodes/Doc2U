import { Injectable } from '@nestjs/common';
import type { Note } from '@doc2u/contracts';
import type { TenantTransaction } from '../../platform/tenant-transactions';

/** Port used by the notes rules. Bound to an implementation in NotesModule. */
export interface NotesRepository {
  findById(tx: TenantTransaction, id: string): Promise<Note | undefined>;
  insert(tx: TenantTransaction, note: Note): Promise<void>;
  /** Writes only if the stored version is still `expectedVersion`. Returns whether it did. */
  replaceIfVersion(tx: TenantTransaction, note: Note, expectedVersion: number): Promise<boolean>;
}

export const NOTES_REPOSITORY = Symbol('NotesRepository');

/** Temporary until Godfred's Drizzle schema has a notes table. */
@Injectable()
export class InMemoryNotesRepository implements NotesRepository {
  private readonly notes = new Map<string, Note>();

  async findById(tx: TenantTransaction, id: string): Promise<Note | undefined> {
    const note = this.notes.get(this.key(tx, id));
    return note && { ...note };
  }

  async insert(tx: TenantTransaction, note: Note): Promise<void> {
    this.notes.set(this.key(tx, note.id), { ...note });
  }

  async replaceIfVersion(
    tx: TenantTransaction,
    note: Note,
    expectedVersion: number,
  ): Promise<boolean> {
    const stored = await this.findById(tx, note.id);
    if (stored?.version !== expectedVersion) return false;
    this.notes.set(this.key(tx, note.id), { ...note });
    return true;
  }

  private key(tx: TenantTransaction, id: string): string {
    return `${tx.hospitalId}/${id}`;
  }
}
