import {
  computeBackoffWithJitterMs,
  SyncEngine,
  type ExclusiveRunner,
  type SyncTransport,
} from '@doc2u/sync-core';
import { liveQuery, type Subscription } from 'dexie';
import type { NoteDb } from './note-db';
import { NoteStore, StaleDraftError, type NoteSummary, type SaveDraftInput } from './note-store';
import { MIN_PIN_LENGTH, Vault } from './vault';

const AUTOSAVE_DELAY_MS = 300; // QA-05 allows 1 second.
const SYNC_AFTER_SAVE_MS = 1_500;

export interface EditorConflict {
  /** SERVER: another device synced first. LOCAL: another tab saved this draft. */
  source: 'SERVER' | 'LOCAL';
  theirs: string;
  /** Server version or local revision that `theirs` belongs to. */
  marker: number;
}

export interface EditorState {
  noteId: string;
  consultationId: string;
  text: string;
  revision: number;
  save: 'SAVED' | 'SAVING' | 'FAILED';
  conflict: EditorConflict | null;
}

export interface WorkspaceState {
  phase: 'LOADING' | 'UNSUPPORTED' | 'SETUP' | 'LOCKED' | 'UNLOCKED';
  notes: NoteSummary[];
  editor: EditorState | null;
  /** Whether the last sync attempt reached the server. Null before the first attempt. */
  connected: boolean | null;
  lastSyncAtMs: number | null;
  message: string | null;
}

const INITIAL_STATE: WorkspaceState = {
  phase: 'LOADING',
  notes: [],
  editor: null,
  connected: null,
  lastSyncAtMs: null,
  message: null,
};

export interface WorkspaceDependencies {
  db: NoteDb;
  transport: SyncTransport;
  runExclusive: ExclusiveRunner;
}

interface Session {
  store: NoteStore;
  engine: SyncEngine;
  summaries: Subscription;
}

/**
 * State holder (ViewModel) for the notes screen. State flows down through `getState`, user
 * actions come up through the methods, and it knows nothing about React.
 */
export class NotesWorkspace {
  private state = INITIAL_STATE;
  private readonly listeners = new Set<() => void>();
  private session: Session | null = null;
  private autosaveTimer: ReturnType<typeof setTimeout> | undefined;
  private syncTimer: ReturnType<typeof setTimeout> | undefined;
  private saving: Promise<void> = Promise.resolve();
  private syncing: Promise<void> | null = null;
  private syncAgain = false;
  private failedSyncs = 0;

  constructor(private readonly deps: WorkspaceDependencies) {}

  readonly getState = (): WorkspaceState => this.state;

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  async start(): Promise<void> {
    if (this.state.phase !== 'LOADING') return;
    if (!globalThis.crypto?.subtle) {
      this.update({ phase: 'UNSUPPORTED' });
      return;
    }
    const record = await this.deps.db.readMeta('vault');
    this.update({ phase: record ? 'LOCKED' : 'SETUP' });
  }

  async createPin(pin: string): Promise<void> {
    if (pin.length < MIN_PIN_LENGTH) {
      this.update({ message: `Use at least ${MIN_PIN_LENGTH} characters` });
      return;
    }
    await this.report(async () => {
      const { vault, record } = await Vault.create(pin);
      // `add` fails if another tab created a vault first; replacing it would orphan its data.
      await this.deps.db.meta.add({ key: 'vault', value: record });
      this.openSession(vault);
    });
  }

  async unlock(pin: string): Promise<void> {
    await this.report(async () => {
      const record = await this.deps.db.readMeta('vault');
      if (record) this.openSession(await Vault.unlock(pin, record));
    });
  }

  /** Saves pending text, then drops the key and all decrypted text from memory. */
  async lock(): Promise<void> {
    await this.flush();
    if (this.state.editor?.save === 'FAILED') return; // Locking now would lose the text.
    this.session?.summaries.unsubscribe();
    this.session = null;
    clearTimeout(this.syncTimer);
    this.update({ ...INITIAL_STATE, phase: 'LOCKED' });
  }

  async createNote(consultationId: string): Promise<void> {
    const noteId = crypto.randomUUID();
    await this.leaveEditor(() =>
      this.update({
        editor: { noteId, consultationId, text: '', revision: 0, save: 'SAVED', conflict: null },
      }),
    );
  }

  async openNote(noteId: string): Promise<void> {
    await this.leaveEditor(() => this.loadEditor(noteId));
  }

  edit(text: string): void {
    const { editor } = this.state;
    if (!editor || editor.conflict) return;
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

  async resolveConflict(mergedText: string): Promise<void> {
    const { editor } = this.state;
    const store = this.session?.store;
    if (!editor?.conflict || !store) return;
    const { source, marker } = editor.conflict;
    const input: SaveDraftInput = {
      id: editor.noteId,
      consultationId: editor.consultationId,
      body: mergedText,
      basedOnRevision: source === 'LOCAL' ? marker : editor.revision,
    };
    await this.report(async () => {
      try {
        if (source === 'LOCAL') await store.saveDraft(input);
        else await store.resolveConflict({ ...input, seenVersion: marker });
        await this.loadEditor(editor.noteId);
        this.scheduleSync(0);
      } catch (error) {
        if (!(error instanceof StaleDraftError)) throw error;
        // The other copy changed while the user was merging. Show the newest one.
        if (source === 'LOCAL') await this.showLocalConflict(editor.noteId);
        else await this.loadEditor(editor.noteId);
        this.update({ message: 'The other version changed again. Please check it once more.' });
      }
    });
  }

  /** Call when the network may be back. Skips any retry delay. */
  async syncNow(): Promise<void> {
    if (!this.session) return;
    await this.session.store.retryNow();
    await this.sync();
  }

  private openSession(vault: Vault): void {
    const { db, transport, runExclusive } = this.deps;
    const store = new NoteStore(db, vault);
    const engine = new SyncEngine({ store, transport, runExclusive });
    const summaries = liveQuery(() => store.listSummaries()).subscribe({
      next: (notes) => this.onNotesChanged(notes),
      error: () => this.update({ message: 'Could not read the notes on this device' }),
    });
    this.session = { store, engine, summaries };
    this.update({ phase: 'UNLOCKED', message: null });
    void this.syncNow();
  }

  private onNotesChanged(notes: NoteSummary[]): void {
    this.update({ notes });
    const { editor } = this.state;
    const summary = notes.find((n) => n.id === editor?.noteId);
    if (!editor || !summary || editor.save !== 'SAVED') return;
    const seenConflict = editor.conflict?.source === 'SERVER' ? editor.conflict.marker : null;
    // Only reached with no unsaved text, so reloading cannot lose anything.
    if (summary.revision > editor.revision || summary.conflictVersion !== seenConflict) {
      if (editor.conflict?.source !== 'LOCAL') void this.loadEditor(editor.noteId);
    }
  }

  private async loadEditor(noteId: string): Promise<void> {
    const before = this.state.editor;
    const note = await this.session?.store.openNote(noteId);
    // Drop the result if the user typed or moved to another note meanwhile.
    if (!note || this.state.editor !== before) return;
    this.update({
      editor: {
        noteId,
        consultationId: note.consultationId,
        text: note.body,
        revision: note.revision,
        save: 'SAVED',
        conflict: note.conflict && {
          source: 'SERVER',
          theirs: note.conflict.body,
          marker: note.conflict.version,
        },
      },
    });
  }

  private async saveEditor(): Promise<void> {
    const { editor } = this.state;
    if (!editor || editor.save === 'SAVED' || editor.conflict || !this.session) return;
    try {
      const revision = await this.session.store.saveDraft({
        id: editor.noteId,
        consultationId: editor.consultationId,
        body: editor.text,
        basedOnRevision: editor.revision,
      });
      this.patchEditor(editor.noteId, (now) => ({
        ...now,
        revision,
        save: now.text === editor.text ? 'SAVED' : 'SAVING',
      }));
      this.scheduleSync(SYNC_AFTER_SAVE_MS);
    } catch (error) {
      this.patchEditor(editor.noteId, (now) => ({ ...now, save: 'FAILED' }));
      if (error instanceof StaleDraftError) await this.showLocalConflict(editor.noteId);
      else this.update({ message: 'Could not save on this device. Keep this page open.' });
    }
  }

  private async showLocalConflict(noteId: string): Promise<void> {
    const stored = await this.session?.store.openNote(noteId);
    if (!stored) return;
    this.patchEditor(noteId, (now) => ({
      ...now,
      conflict: { source: 'LOCAL', theirs: stored.body, marker: stored.revision },
    }));
  }

  private async leaveEditor(next: () => void | Promise<void>): Promise<void> {
    await this.flush();
    if (this.state.editor?.save === 'FAILED') {
      this.update({ message: 'Finish saving this note before opening another.' });
      return;
    }
    await next();
  }

  private scheduleSync(delayMs: number): void {
    clearTimeout(this.syncTimer);
    this.syncTimer = setTimeout(() => void this.sync(), delayMs);
  }

  private async sync(): Promise<void> {
    if (!this.session) return;
    // A request made during a run gets one more run, so edits saved meanwhile are included.
    this.syncAgain = true;
    this.syncing ??= this.syncLoop();
    await this.syncing;
  }

  private async syncLoop(): Promise<void> {
    while (this.syncAgain && this.session) {
      this.syncAgain = false;
      await this.runSync(this.session);
    }
    this.syncing = null;
  }

  private async runSync(session: Session): Promise<void> {
    let connected = true;
    try {
      await session.engine.sync();
      this.failedSyncs = 0;
    } catch {
      // Offline is normal. The outbox keeps everything until a request succeeds.
      connected = false;
      this.failedSyncs += 1;
    }
    const [lastSyncAtMs, notes] = await Promise.all([
      this.deps.db.readMeta('lastSyncAt'),
      session.store.listSummaries(),
    ]);
    if (this.session !== session) return;
    this.update({ connected, lastSyncAtMs });
    // Poll only while something is waiting, to spare battery and data.
    if (notes.some((n) => n.sync === 'SAVED_ON_DEVICE' || n.sync === 'SYNCING')) {
      this.scheduleSync(computeBackoffWithJitterMs(this.failedSyncs));
    }
  }

  private async report(action: () => Promise<void>): Promise<void> {
    this.update({ message: null });
    try {
      await action();
    } catch (error) {
      this.update({ message: error instanceof Error ? error.message : 'Something went wrong' });
    }
  }

  private patchEditor(noteId: string, change: (editor: EditorState) => EditorState): void {
    const { editor } = this.state;
    if (editor?.noteId === noteId) this.update({ editor: change(editor) });
  }

  private update(patch: Partial<WorkspaceState>): void {
    this.state = { ...this.state, ...patch };
    for (const listener of this.listeners) listener();
  }
}
