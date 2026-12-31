import type { QueueEntry } from '@doc2u/contracts';
import { computeBackoffWithJitterMs, SyncEngine, type SyncTransport } from '@doc2u/sync-core';
import { StateHolder } from '../state-holder';
import type { LocalNote, NoteSummary, ServerCopy, SqlNoteStore } from './sql-note-store';

const AUTOSAVE_DELAY_MS = 300; // QA-05 allows 1 second.
const SYNC_AFTER_SAVE_MS = 1_500;

export interface EditorState {
  noteId: string;
  consultationId: string;
  text: string;
  revision: number;
  save: 'SAVED' | 'SAVING' | 'FAILED';
  signed: Pick<LocalNote, 'signedAt' | 'addenda'> | null;
  conflict: ServerCopy | null;
}

export interface NotesState {
  notes: NoteSummary[];
  editor: EditorState | null;
  /** Today's patients. Null when they could not be loaded, for example offline. */
  queue: QueueEntry[] | null;
  /** Whether the last sync attempt reached the server. Null before the first attempt. */
  connected: boolean | null;
  lastSyncAtMs: number | null;
  message: string | null;
}

export interface NotesDependencies {
  store: SqlNoteStore;
  transport: SyncTransport;
  newId: () => string;
  /** The parts that need the server. */
  online: {
    listQueue(): Promise<QueueEntry[]>;
    /** Returns the consultation's id. Opening the same appointment again gives the same one. */
    openConsultation(appointmentId: string): Promise<string>;
  };
}

/** State of the clinician's notes on the phone. Writing works offline; signing stays on web. */
export class NotesModel extends StateHolder<NotesState> {
  private readonly engine: SyncEngine;
  private active = false;
  private autosaveTimer: ReturnType<typeof setTimeout> | undefined;
  private syncTimer: ReturnType<typeof setTimeout> | undefined;
  private saving: Promise<void> = Promise.resolve();
  private syncing: Promise<void> | null = null;
  private syncAgain = false;
  private failedSyncs = 0;

  constructor(private readonly deps: NotesDependencies) {
    super({
      notes: [],
      editor: null,
      queue: null,
      connected: null,
      lastSyncAtMs: null,
      message: null,
    });
    // One app and one connection, and `sync` below never runs twice at once.
    this.engine = new SyncEngine({ ...deps, runExclusive: (work) => work() });
  }

  async start(): Promise<void> {
    this.active = true;
    await this.report(async () => {
      this.update({ lastSyncAtMs: await this.deps.store.lastSyncedAt() });
      await this.refreshList();
    });
    await this.syncNow();
  }

  /** Saves what is on screen and stops the timers. */
  async stop(): Promise<void> {
    this.active = false;
    clearTimeout(this.syncTimer);
    await this.flush();
  }

  async writeNoteFor(appointmentId: string): Promise<void> {
    await this.report(async () => {
      let consultationId: string;
      try {
        consultationId = await this.deps.online.openConsultation(appointmentId);
      } catch (error) {
        throw new Error('Could not open this consultation. Check the connection and try again.', {
          cause: error,
        });
      }
      if (!(await this.leaveEditor())) return;
      this.update({
        editor: {
          noteId: this.deps.newId(),
          consultationId,
          text: '',
          revision: 0,
          save: 'SAVED',
          signed: null,
          conflict: null,
        },
      });
    });
  }

  async openNote(noteId: string): Promise<void> {
    if (await this.leaveEditor()) await this.report(() => this.loadEditor(noteId));
  }

  async closeNote(): Promise<void> {
    if (await this.leaveEditor()) this.update({ editor: null });
  }

  edit(text: string): void {
    const { editor } = this.getState();
    if (!editor || editor.conflict || editor.signed) return;
    this.update({ editor: { ...editor, text, save: 'SAVING' } });
    clearTimeout(this.autosaveTimer);
    this.autosaveTimer = setTimeout(() => void this.flush(), AUTOSAVE_DELAY_MS);
  }

  /** Writes any unsaved text now. Saves run one at a time, each with the newest text. */
  flush(): Promise<void> {
    clearTimeout(this.autosaveTimer);
    this.saving = this.saving.then(() => this.saveEditor());
    return this.saving;
  }

  resolveConflict(mergedText: string): Promise<void> {
    return this.decide((id, seen) => this.deps.store.resolveConflict(id, seen, mergedText));
  }

  acceptSignedCopy(): Promise<void> {
    return this.decide((id, seen) => this.deps.store.acceptSignedCopy(id, seen));
  }

  countUnsent(): Promise<number> {
    return this.deps.store.countUnsent();
  }

  /** Call when the network may be back. Skips any retry delay. */
  async syncNow(): Promise<void> {
    if (!this.active) return;
    await this.guard(() => this.deps.store.retryNow());
    await Promise.all([this.sync(), this.loadQueue()]);
  }

  private async decide(action: (noteId: string, seenVersion: number) => Promise<void>) {
    const { editor } = this.getState();
    if (!editor?.conflict) return;
    const { noteId, conflict } = editor;
    await this.report(async () => {
      try {
        await action(noteId, conflict.version);
      } finally {
        await this.loadEditor(noteId);
        await this.refreshList();
      }
    });
    this.scheduleSync(0);
  }

  private async loadQueue(): Promise<void> {
    try {
      this.update({ queue: await this.deps.online.listQueue() });
    } catch {
      // Keep the list from earlier. Notes that are already open do not need it.
    }
  }

  private async refreshList(): Promise<void> {
    const notes = await this.deps.store.listSummaries();
    this.update({ notes });
    const { editor } = this.getState();
    const summary = notes.find((n) => n.id === editor?.noteId);
    if (!editor || !summary || editor.save !== 'SAVED') return;
    const changed =
      summary.revision !== editor.revision ||
      summary.conflictVersion !== (editor.conflict?.version ?? null);
    // Only reached with no unsaved text, so reloading cannot lose anything.
    if (changed) await this.loadEditor(editor.noteId);
  }

  private async loadEditor(noteId: string): Promise<void> {
    const before = this.getState().editor;
    const note = await this.deps.store.openNote(noteId);
    // Drop the result if the user typed or moved to another note meanwhile.
    if (note && this.getState().editor === before) this.update({ editor: toEditor(note) });
  }

  private async saveEditor(): Promise<void> {
    const { editor } = this.getState();
    if (!editor || editor.save === 'SAVED' || editor.conflict || editor.signed) return;
    try {
      const saved = await this.deps.store.saveDraft({
        id: editor.noteId,
        consultationId: editor.consultationId,
        body: editor.text,
        basedOnRevision: editor.revision,
      });
      const now = this.getState().editor;
      if (now?.noteId === editor.noteId) {
        const save = now.text === editor.text ? 'SAVED' : 'SAVING';
        // Text typed during the save is kept: it is saved next, before any conflict is shown.
        this.update({
          editor: save === 'SAVED' ? toEditor(saved) : { ...now, revision: saved.revision, save },
        });
      }
      await this.refreshList();
      this.scheduleSync(SYNC_AFTER_SAVE_MS);
    } catch {
      const now = this.getState().editor;
      if (now?.noteId === editor.noteId) this.update({ editor: { ...now, save: 'FAILED' } });
      this.update({ message: 'Could not save on this phone. Keep this note open.' });
    }
  }

  /** False when the open note could not be saved, so leaving it would lose text. */
  private async leaveEditor(): Promise<boolean> {
    await this.flush();
    return this.getState().editor?.save !== 'FAILED';
  }

  private scheduleSync(delayMs: number): void {
    clearTimeout(this.syncTimer);
    if (this.active) this.syncTimer = setTimeout(() => void this.sync(), delayMs);
  }

  private async sync(): Promise<void> {
    // A request made during a run gets one more run, so edits saved meanwhile are included.
    this.syncAgain = true;
    this.syncing ??= this.syncLoop();
    await this.syncing;
  }

  private async syncLoop(): Promise<void> {
    while (this.syncAgain && this.active) {
      this.syncAgain = false;
      await this.runSync();
    }
    this.syncing = null;
  }

  private async runSync(): Promise<void> {
    let connected = true;
    try {
      await this.engine.sync();
      this.failedSyncs = 0;
    } catch {
      // Offline is normal. The outbox keeps everything until a request succeeds.
      connected = false;
      this.failedSyncs += 1;
    }
    if (!this.active) return;
    await this.guard(async () => {
      this.update({ connected, lastSyncAtMs: await this.deps.store.lastSyncedAt() });
      await this.refreshList();
    });
    // Poll only while something is waiting, to spare battery and data.
    const waiting = this.getState().notes.some(
      (n) => n.sync === 'SAVED_ON_DEVICE' || n.sync === 'SYNCING',
    );
    if (waiting) this.scheduleSync(computeBackoffWithJitterMs(this.failedSyncs));
  }

  /** For what the user asked for: replaces the message on screen. */
  private report(action: () => Promise<void>): Promise<void> {
    this.update({ message: null });
    return this.guard(action);
  }

  /** For background work, which must not wipe a message the user has not read. */
  private async guard(action: () => Promise<void>): Promise<void> {
    try {
      await action();
    } catch (error) {
      this.update({ message: error instanceof Error ? error.message : 'Something went wrong' });
    }
  }
}

const toEditor = (note: LocalNote): EditorState => ({
  noteId: note.id,
  consultationId: note.consultationId,
  text: note.body,
  revision: note.revision,
  save: 'SAVED',
  signed: note.signedAt ? { signedAt: note.signedAt, addenda: note.addenda } : null,
  conflict: note.conflict,
});
