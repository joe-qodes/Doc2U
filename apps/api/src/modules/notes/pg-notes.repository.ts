/* eslint-disable @typescript-eslint/no-explicit-any -- untyped SQL rows */
import { BadRequestException } from '@nestjs/common';
import type { Note, NoteAddendum } from '@doc2u/contracts';
import { sql } from 'drizzle-orm';
import { rows } from '../../platform/database';
import { dbOf, isUuid, toIso } from '../../platform/pg-tenant-transactions';
import type { TenantTransaction } from '../../platform/tenant-transactions';
import type { NotesRepository } from './notes.repository';

const toNote = (row: any): Note => ({
  ...row,
  updated_at: toIso(row.updated_at),
  signed_at: row.signed_at && toIso(row.signed_at),
  addenda: row.addenda.map((a: NoteAddendum) => ({ ...a, created_at: toIso(a.created_at) })),
});

export class PgNotesRepository implements NotesRepository {
  async findByIds(tx: TenantTransaction, ids: readonly string[]): Promise<Note[]> {
    const wanted = ids.filter(isUuid);
    if (wanted.length === 0) return [];
    // One statement, so a note is never paired with addenda from a different version.
    const found = await rows(
      dbOf(tx),
      sql`select n.id,n.hospital_id,n.consultation_id,n.author_id,n.status,n.body,n.version,
          n.updated_at,n.signed_at,
          (select coalesce(jsonb_agg(jsonb_build_object('id',a.id,'author_id',a.author_id,
              'body',a.body,'created_at',a.created_at) order by a.created_at,a.id),'[]')
            from note_addenda a where a.note_id=n.id) addenda
        from clinical_notes n where n.id in ${wanted}`,
    );
    return found.map(toNote);
  }

  async insert(tx: TenantTransaction, note: Note): Promise<boolean> {
    const added = await rows(
      dbOf(tx),
      sql`insert into clinical_notes
          (id,hospital_id,consultation_id,author_id,status,body,version,updated_at,signed_at)
        values (${note.id},${tx.hospitalId},${note.consultation_id},${note.author_id},
          ${note.status},${note.body},${note.version},${note.updated_at},${note.signed_at})
        on conflict (id) do nothing returning id`,
    );
    return added.length > 0;
  }

  async replaceIfVersion(
    tx: TenantTransaction,
    note: Note,
    expectedVersion: number,
  ): Promise<boolean> {
    const db = dbOf(tx);
    const updated = await rows(
      db,
      sql`update clinical_notes set status=${note.status},body=${note.body},
          version=${note.version},updated_at=${note.updated_at},signed_at=${note.signed_at}
        where id=${note.id} and version=${expectedVersion} returning id`,
    );
    if (updated.length === 0) return false;

    const stored = await rows(db, sql`select id from note_addenda where note_id=${note.id}`);
    const known = new Set(stored.map((a) => a.id));
    for (const addendum of note.addenda.filter((a) => !known.has(a.id))) {
      await this.insertAddendum(tx, note.id, addendum);
    }
    return true;
  }

  private async insertAddendum(
    tx: TenantTransaction,
    noteId: string,
    addendum: NoteAddendum,
  ): Promise<void> {
    const added = await rows(
      dbOf(tx),
      sql`insert into note_addenda(id,hospital_id,note_id,author_id,body,created_at)
        values (${addendum.id},${tx.hospitalId},${noteId},${addendum.author_id},
          ${addendum.body},${addendum.created_at})
        on conflict (id) do nothing returning id`,
    );
    if (added.length > 0) return;
    // Rolls back the version bump as well.
    throw new BadRequestException({
      code: 'VALIDATION_ERROR',
      message: 'Idempotency-Key was already used for another note',
    });
  }
}
