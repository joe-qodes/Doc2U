import type { Note } from '@doc2u/contracts';
import type { TenantTransaction } from '../../platform/tenant-transactions';

/** Port used by the notes rules. Bound to an implementation in NotesModule. */
export interface NotesRepository {
  /** Leaves out ids that do not exist in this hospital. */
  findByIds(tx: TenantTransaction, ids: readonly string[]): Promise<Note[]>;
  /** Returns false when the id is already taken, which can also be by another hospital. */
  insert(tx: TenantTransaction, note: Note): Promise<boolean>;
  /** Writes only if the stored version is still `expectedVersion`. Returns whether it did. */
  replaceIfVersion(tx: TenantTransaction, note: Note, expectedVersion: number): Promise<boolean>;
}

export const NOTES_REPOSITORY = Symbol('NotesRepository');

export class InMemoryNotesRepository implements NotesRepository {
  private readonly notes = new Map<string, Note>();

  async findByIds(tx: TenantTransaction, ids: readonly string[]): Promise<Note[]> {
    return ids.flatMap((id) => {
      const note = this.notes.get(this.key(tx, id));
      return note ? [{ ...note }] : [];
    });
  }

  async insert(tx: TenantTransaction, note: Note): Promise<boolean> {
    if (this.notes.has(this.key(tx, note.id))) return false;
    this.notes.set(this.key(tx, note.id), { ...note });
    return true;
  }

  async replaceIfVersion(
    tx: TenantTransaction,
    note: Note,
    expectedVersion: number,
  ): Promise<boolean> {
    const stored = this.notes.get(this.key(tx, note.id));
    if (stored?.version !== expectedVersion) return false;
    this.notes.set(this.key(tx, note.id), { ...note });
    return true;
  }

  private key(tx: TenantTransaction, id: string): string {
    return `${tx.hospitalId}/${id}`;
  }
}
