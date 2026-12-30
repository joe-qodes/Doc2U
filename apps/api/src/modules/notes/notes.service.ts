import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import type { Note, NoteAddendum } from '@doc2u/contracts';
import type { AuthActor } from '../../common/auth-context';
import { AuditLog } from '../../platform/audit-log';
import type { TenantTransaction } from '../../platform/tenant-transactions';
import { ChangeLogService } from '../change-log/change-log.service';
import { ConsultationsService } from '../consultations/consultations.service';
import { NOTES_REPOSITORY, type NotesRepository } from './notes.repository';

export interface SaveDraftCommand {
  noteId: string;
  /** The version the edit was based on. 0 creates the note. */
  baseVersion: number;
  body: string;
  /** Required to create a note. */
  consultationId?: string;
}

export interface AddAddendumCommand {
  noteId: string;
  /** Chosen by the client, so a repeated request adds the addendum once. */
  addendumId: string;
  body: string;
}

export type SaveDraftResult =
  { outcome: 'SAVED'; note: Note } | { outcome: 'CONFLICT'; current: Note };

/**
 * Rules for clinical notes: DRAFT (one author) -> SIGNED (never changes) -> addenda.
 * A stale edit is reported, never merged or overwritten (ADR-002).
 * PATCH /notes/{id} and /sync/operations both save through `saveDraft`.
 */
@Injectable()
export class NotesService {
  constructor(
    @Inject(NOTES_REPOSITORY) private readonly notes: NotesRepository,
    @Inject(ConsultationsService) private readonly consultations: ConsultationsService,
    @Inject(ChangeLogService) private readonly changeLog: ChangeLogService,
    @Inject(AuditLog) private readonly audit: AuditLog,
  ) {}

  async getNote(tx: TenantTransaction, actor: AuthActor, noteId: string): Promise<Note> {
    const note = await this.notes.findById(tx, noteId);
    if (!note || !this.canRead(actor, note)) throw noteNotFound();
    return note;
  }

  /** Loads the notes this actor may read and leaves out the rest. */
  async findReadable(
    tx: TenantTransaction,
    actor: AuthActor,
    noteIds: readonly string[],
  ): Promise<Note[]> {
    const found = await Promise.all(noteIds.map((id) => this.notes.findById(tx, id)));
    return found.filter((note): note is Note => note !== undefined && this.canRead(actor, note));
  }

  async saveDraft(
    tx: TenantTransaction,
    actor: AuthActor,
    command: SaveDraftCommand,
  ): Promise<SaveDraftResult> {
    assertClinician(actor);

    const existing = await this.notes.findById(tx, command.noteId);
    if (!existing) return this.createDraft(tx, actor, command);
    if (!this.canRead(actor, existing)) throw noteNotFound();

    if (
      command.consultationId !== undefined &&
      command.consultationId !== existing.consultation_id
    ) {
      throw new BadRequestException({
        code: 'VALIDATION_ERROR',
        message: 'A note cannot move to another consultation',
      });
    }
    // An edit made before the signature is a conflict, so its author gets the signed copy back
    // and can keep their text as an addendum. Only an edit of the signed version is refused.
    if (existing.status !== 'DRAFT' && existing.version === command.baseVersion) {
      throw invalidState('A signed note cannot be edited');
    }

    const updated: Note = {
      ...existing,
      body: command.body,
      version: existing.version + 1,
      updated_at: new Date().toISOString(),
    };
    return this.replace(tx, actor, 'NOTE_UPDATED', existing, updated, command.baseVersion);
  }

  /** Signs exactly the version the clinician read. There is no way back to a draft. */
  async sign(
    tx: TenantTransaction,
    actor: AuthActor,
    noteId: string,
    baseVersion: number,
  ): Promise<SaveDraftResult> {
    assertClinician(actor);
    const existing = await this.getNote(tx, actor, noteId);
    if (existing.status !== 'DRAFT') throw invalidState('This note is already signed');
    if (existing.version === baseVersion && existing.body.trim() === '') {
      throw new BadRequestException({
        code: 'VALIDATION_ERROR',
        message: 'An empty note cannot be signed',
      });
    }
    const now = new Date().toISOString();
    const signed: Note = {
      ...existing,
      status: 'SIGNED',
      version: existing.version + 1,
      updated_at: now,
      signed_at: now,
    };
    return this.replace(tx, actor, 'NOTE_SIGNED', existing, signed, baseVersion);
  }

  async addAddendum(
    tx: TenantTransaction,
    actor: AuthActor,
    command: AddAddendumCommand,
  ): Promise<Note> {
    assertClinician(actor);
    const existing = await this.getNote(tx, actor, command.noteId);
    if (existing.status !== 'SIGNED') {
      throw invalidState('Sign the note before adding an addendum');
    }
    const earlier = existing.addenda.find((a) => a.id === command.addendumId);
    if (earlier) {
      if (earlier.body === command.body) return existing;
      throw new BadRequestException({
        code: 'VALIDATION_ERROR',
        message: 'Idempotency-Key was already used for different content',
      });
    }

    const now = new Date().toISOString();
    const addendum: NoteAddendum = {
      id: command.addendumId,
      author_id: actor.userId,
      body: command.body,
      created_at: now,
    };
    const extended: Note = {
      ...existing,
      // The version also counts addenda, so other devices see that there is something to pull.
      version: existing.version + 1,
      updated_at: now,
      addenda: [...existing.addenda, addendum],
    };
    const result = await this.replace(
      tx,
      actor,
      'NOTE_ADDENDUM_ADDED',
      existing,
      extended,
      existing.version,
    );
    if (result.outcome === 'SAVED') return result.note;
    throw new ConflictException({
      code: 'VERSION_CONFLICT',
      message: 'The note changed at the same moment. Please try again',
    });
  }

  private async replace(
    tx: TenantTransaction,
    actor: AuthActor,
    action: 'NOTE_UPDATED' | 'NOTE_SIGNED' | 'NOTE_ADDENDUM_ADDED',
    existing: Note,
    next: Note,
    baseVersion: number,
  ): Promise<SaveDraftResult> {
    if (!(await this.notes.replaceIfVersion(tx, next, baseVersion))) {
      await this.audit.append(tx, actor, {
        action: 'NOTE_UPDATE_CONFLICT',
        resource_id: existing.id,
        resource_version: existing.version,
      });
      return { outcome: 'CONFLICT', current: existing };
    }
    await this.recordChange(tx, actor, action, next);
    return { outcome: 'SAVED', note: next };
  }

  private async createDraft(
    tx: TenantTransaction,
    actor: AuthActor,
    command: SaveDraftCommand,
  ): Promise<SaveDraftResult> {
    if (command.baseVersion !== 0 || command.consultationId === undefined) throw noteNotFound();
    // Throws the non-disclosing 404 when the consultation belongs to another hospital.
    await this.consultations.getConsultationForActor(actor, command.consultationId);

    const note: Note = {
      id: command.noteId,
      hospital_id: tx.hospitalId,
      consultation_id: command.consultationId,
      author_id: actor.userId,
      status: 'DRAFT',
      body: command.body,
      version: 1,
      updated_at: new Date().toISOString(),
      signed_at: null,
      addenda: [],
    };
    await this.notes.insert(tx, note);
    await this.recordChange(tx, actor, 'NOTE_CREATED', note);
    return { outcome: 'SAVED', note };
  }

  /** Author only. Signed notes open to the care team once Godfred's CareAssignment is merged. */
  private canRead(actor: AuthActor, note: Note): boolean {
    return actor.role === 'CLINICIAN' && note.author_id === actor.userId;
  }

  private async recordChange(
    tx: TenantTransaction,
    actor: AuthActor,
    action: 'NOTE_CREATED' | 'NOTE_UPDATED' | 'NOTE_SIGNED' | 'NOTE_ADDENDUM_ADDED',
    note: Note,
  ): Promise<void> {
    await this.changeLog.append(tx, { resource_type: 'NOTE', resource_id: note.id });
    await this.audit.append(tx, actor, {
      action,
      resource_id: note.id,
      resource_version: note.version,
    });
  }
}

function assertClinician(actor: AuthActor): void {
  if (actor.role !== 'CLINICIAN') {
    throw new ForbiddenException({
      code: 'FORBIDDEN',
      message: 'Only clinicians can write clinical notes',
    });
  }
}

function invalidState(message: string): ConflictException {
  return new ConflictException({ code: 'INVALID_STATE', message });
}

/** The same answer for "missing" and "not yours", so existence never leaks (QA-04). */
function noteNotFound(): NotFoundException {
  return new NotFoundException({ code: 'NOT_FOUND', message: 'Note not found' });
}
