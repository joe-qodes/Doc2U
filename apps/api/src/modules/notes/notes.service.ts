import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import type { Note } from '@doc2u/contracts';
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

export type SaveDraftResult =
  { outcome: 'SAVED'; note: Note } | { outcome: 'CONFLICT'; current: Note };

/**
 * Rules for clinical notes. A stale edit is reported, never merged or overwritten (ADR-002).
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
    if (actor.role !== 'CLINICIAN') {
      throw new ForbiddenException({
        code: 'FORBIDDEN',
        message: 'Only clinicians can write clinical notes',
      });
    }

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
    if (existing.status !== 'DRAFT') {
      throw new ConflictException({
        code: 'INVALID_STATE',
        message: 'A signed note cannot be edited',
      });
    }

    const updated: Note = {
      ...existing,
      body: command.body,
      version: existing.version + 1,
      updated_at: new Date().toISOString(),
    };
    if (!(await this.notes.replaceIfVersion(tx, updated, command.baseVersion))) {
      await this.audit.append(tx, actor, {
        action: 'NOTE_UPDATE_CONFLICT',
        resource_id: existing.id,
        resource_version: existing.version,
      });
      return { outcome: 'CONFLICT', current: existing };
    }
    await this.recordChange(tx, actor, 'NOTE_UPDATED', updated);
    return { outcome: 'SAVED', note: updated };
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
    };
    await this.notes.insert(tx, note);
    await this.recordChange(tx, actor, 'NOTE_CREATED', note);
    return { outcome: 'SAVED', note };
  }

  /** Drafts are private to their author. Signing will widen this through CareAssignment. */
  private canRead(actor: AuthActor, note: Note): boolean {
    return actor.role === 'CLINICIAN' && note.author_id === actor.userId;
  }

  private async recordChange(
    tx: TenantTransaction,
    actor: AuthActor,
    action: 'NOTE_CREATED' | 'NOTE_UPDATED',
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

/** The same answer for "missing" and "not yours", so existence never leaks (QA-04). */
function noteNotFound(): NotFoundException {
  return new NotFoundException({ code: 'NOT_FOUND', message: 'Note not found' });
}
