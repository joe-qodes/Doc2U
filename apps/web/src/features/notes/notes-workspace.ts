import {
  computeBackoffWithJitterMs,
  SyncEngine,
  type ExclusiveRunner,
  type SyncTransport,
} from '@doc2u/sync-core';
import { liveQuery, type Subscription } from 'dexie';
import type { NoteDb } from './note-db';
import type { NoteSigning } from './note-signing';
import {
  NoteStore,
  StaleDraftError,
  type AddendumDraft,
  type NoteSummary,
  type SaveDraftInput,
  type SignedContent,
} from './note-store';
import { MIN_PIN_LENGTH, Vault } from './vault';

const AUTOSAVE_DELAY_MS = 300; // QA-05 allows 1 second.
const SYNC_AFTER_SAVE_MS = 1_500;
const AUTO_LOCK_MS = 5 * 60_000;
const AUTO_LOCK_RETRY_MS = 30_000;

export interface EditorConflict {
  /** SERVER: another device synced first. LOCAL: another tab saved this draft. */
  source: 'SERVER' | 'LOCAL';
  theirs: string;
  /** Server version or local revision that `theirs` belongs to. */
  marker: number;
  /** The other version is signed, so the two can no longer be merged. */
  signed: boolean;
}

export interface EditorState {
  noteId: string;
  consultationId: string;
  text: string;
  revision: number;
  /** State of whatever can be typed: the draft, or the addendum once the note is signed. */
  save: 'SAVED' | 'SAVING' | 'FAILED';
  conflict: EditorConflict | null;
  signed: SignedContent | null;
  addendum: AddendumDraft | null;
  /** Signing, or sending an addendum. Typing is blocked meanwhile. */
  busy: boolean;
}

export interface WorkspaceState {
  /** CLOSED: the database is gone or was upgraded, so the page must be reloaded. */
  phase: 'LOADING' | 'UNSUPPORTED' | 'SETUP' | 'LOCKED' | 'UNLOCKED' | 'CLOSED';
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
  signing: NoteSigning;
  autoLockMs?: number;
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
  private idleTimer: ReturnType<typeof setTimeout> | undefined;
  private lastActiveMs = 0;

  constructor(private readonly deps: WorkspaceDependencies) {
    // Another tab signed out or upgraded the database. Dexie closes it; forget the key as well.
    deps.db.on('versionchange', (event) =>
      this.close(
        event.newVersion === null
          ? 'Signed out in another tab. The notes were removed from this device.'
          : 'Doc2U was updated in another tab.',
      ),
    );
  }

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
    this.endSession();
    this.update({ ...INITIAL_STATE, phase: 'LOCKED' });
  }

  /** Call when the user does something. */
  noteActivity(): void {
    this.lastActiveMs = Date.now();
  }

  /** Locks if the user has been away too long. Call when the page becomes visible again. */
  async checkIdle(): Promise<void> {
    clearTimeout(this.idleTimer);
    if (!this.session) return;
    const limit = this.deps.autoLockMs ?? AUTO_LOCK_MS;
    let waitMs = this.lastActiveMs + limit - Date.now();
    if (waitMs <= 0) {
      await this.lock();
      if (this.state.phase === 'LOCKED') {
        this.update({ message: 'Locked because the page was not used for a while.' });
        return;
      }
      waitMs = AUTO_LOCK_RETRY_MS; // Unsaved text is still on screen.
    }
    clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => void this.checkIdle(), waitMs);
  }

  /** Notes on this device that the server does not have yet. Works while locked. */
  async countUnsent(): Promise<number> {
    const { notes, outbox } = this.deps.db;
    const waiting = new Set((await outbox.toArray()).map((operation) => operation.resource_id));
    for (const row of await notes.toArray()) {
      if (row.conflict || row.addendum) waiting.add(row.id);
    }
    return waiting.size;
  }

  /** Deletes every note, the outbox and the key from this device (TM-06). */
  async signOut(): Promise<void> {
    this.endSession();
    this.update({ ...INITIAL_STATE });
    try {
      await this.deps.db.delete();
      this.close('Signed out. The notes were removed from this device.');
    } catch {
      this.update({ phase: 'LOCKED', message: 'Could not remove the notes. Please try again.' });
    }
  }

  async createNote(consultationId: string): Promise<void> {
    const noteId = crypto.randomUUID();
    await this.leaveEditor(() =>
      this.update({
        editor: {
          noteId,
          consultationId,
          text: '',
          revision: 0,
          save: 'SAVED',
          conflict: null,
          signed: null,
          addendum: null,
          busy: false,
        },
      }),
    );
  }

  async openNote(noteId: string): Promise<void> {
    await this.leaveEditor(() => this.loadEditor(noteId));
  }

  edit(text: string): void {
    const { editor } = this.state;
    if (!editor || editor.conflict || editor.signed || editor.busy) return;
    this.update({ editor: { ...editor, text, save: 'SAVING' } });
    this.scheduleAutosave();
  }

  editAddendum(text: string): void {
    const { editor } = this.state;
    if (!editor?.signed || editor.conflict || editor.busy) return;
    const addendum = { id: editor.addendum?.id ?? '', text };
    this.update({ editor: { ...editor, addendum, save: 'SAVING' } });
    this.scheduleAutosave();
  }

  /** Signs the draft on screen, once the server has exactly that text. Online only. */
  async signNote(): Promise<void> {
    await this.runOnline(async (editor, { store }) => {
      if (editor.signed) return;
      await this.syncNow();
      const [note, summaries] = await Promise.all([
        store.openNote(editor.noteId),
        store.listSummaries(),
      ]);
      const sync = summaries.find((n) => n.id === editor.noteId)?.sync;
      if (sync === 'CONFLICT') return; // The conflict view explains what to do.
      if (sync === 'REJECTED') {
        throw new Error('The server did not accept this draft, so it cannot be signed yet.');
      }
      if (!this.state.connected || !note || sync !== 'SYNCED') {
        throw new Error('Signing needs a connection. Your draft is saved on this device.');
      }
      if (note.body !== editor.text) {
        throw new Error('This note just changed. Check it, then sign again.');
      }
      await store.applyServerNote(await this.deps.signing.sign(editor.noteId, note.version));
    });
  }

  async sendAddendum(): Promise<void> {
    await this.runOnline(async (editor, { store }) => {
      const { noteId, addendum } = editor;
      if (!editor.signed || !addendum) return;
      const note = await this.deps.signing.addAddendum(noteId, addendum.id, addendum.text);
      await store.applyServerNote(note);
    });
  }

  /** For a note that was signed elsewhere: takes that version, keeps ours as an addendum. */
  async keepMineAsAddendum(): Promise<void> {
    const { editor } = this.state;
    const store = this.session?.store;
    if (!editor?.conflict?.signed || !store) return;
    const { marker } = editor.conflict;
    await this.report(async () => {
      try {
        await store.acceptSignedCopy(editor.noteId, marker);
      } finally {
        await this.loadEditor(editor.noteId);
      }
    });
  }

  private scheduleAutosave(): void {
    clearTimeout(this.autosaveTimer);
    this.autosaveTimer = setTimeout(() => void this.flush(), AUTOSAVE_DELAY_MS);
  }

  /** Saves, then runs a step that needs the server, and shows the result either way. */
  private async runOnline(
    action: (editor: EditorState, session: Session) => Promise<void>,
  ): Promise<void> {
    if (this.state.editor?.busy) return;
    await this.flush();
    const { session } = this;
    const { editor } = this.state;
    if (!session || !editor || editor.busy || editor.conflict || editor.save !== 'SAVED') return;
    this.patchEditor(editor.noteId, (now) => ({ ...now, busy: true }));
    await this.report(() => action(editor, session));
    if (this.session !== session) return;
    this.patchEditor(editor.noteId, (now) => ({ ...now, busy: false }));
    await this.loadEditor(editor.noteId);
    this.scheduleSync(0); // Brings the latest copy if the server refused.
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
    this.noteActivity();
    void this.checkIdle();
    void this.syncNow();
  }

  private endSession(): void {
    this.session?.summaries.unsubscribe();
    this.session = null;
    clearTimeout(this.autosaveTimer);
    clearTimeout(this.syncTimer);
    clearTimeout(this.idleTimer);
  }

  private close(message: string): void {
    this.endSession();
    this.update({ ...INITIAL_STATE, phase: 'CLOSED', message });
  }

  private onNotesChanged(notes: NoteSummary[]): void {
    this.update({ notes });
    const { editor } = this.state;
    const summary = notes.find((n) => n.id === editor?.noteId);
    if (!editor || !summary || editor.save !== 'SAVED' || editor.busy) return;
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
          signed: note.conflict.signed,
        },
        signed: note.signed,
        addendum: note.addendum,
        busy: false,
      },
    });
  }

  private async saveEditor(): Promise<void> {
    const { editor } = this.state;
    if (!editor || editor.save === 'SAVED' || editor.conflict || !this.session) return;
    if (editor.signed) {
      await this.saveAddendum(editor, this.session.store);
      return;
    }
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

  private async saveAddendum(editor: EditorState, store: NoteStore): Promise<void> {
    const text = editor.addendum?.text ?? '';
    try {
      const id = await store.saveAddendumDraft(editor.noteId, text, editor.addendum?.id || null);
      this.patchEditor(editor.noteId, (now) => {
        const current = now.addendum?.text ?? '';
        return {
          ...now,
          addendum: { id: id ?? '', text: current },
          save: current === text ? 'SAVED' : 'SAVING',
        };
      });
    } catch (error) {
      this.patchEditor(editor.noteId, (now) => ({ ...now, save: 'FAILED' }));
      this.update({
        message:
          error instanceof StaleDraftError
            ? 'This addendum was also changed in another tab. Copy your text, then reload the page.'
            : 'Could not save on this device. Keep this page open.',
      });
    }
  }

  private async showLocalConflict(noteId: string): Promise<void> {
    const store = this.session?.store;
    const stored = await store?.openNote(noteId);
    if (!store || !stored) return;
    const mine = this.state.editor?.text ?? '';
    if (stored.signed) {
      // Another tab signed the note. Nothing can be merged, so keep this text as an addendum.
      const kept = [stored.addendum?.text, mine].filter((text) => text?.trim()).join('\n\n');
      await store.saveAddendumDraft(noteId, kept, stored.addendum?.id ?? null);
      await this.loadEditor(noteId);
      this.update({
        message: 'This note was signed in another tab. Your text was kept as an addendum draft.',
      });
      return;
    }
    this.patchEditor(noteId, (now) => ({
      ...now,
      conflict: { source: 'LOCAL', theirs: stored.body, marker: stored.revision, signed: false },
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
    if (this.session !== session) return; // Locked or signed out meanwhile.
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
