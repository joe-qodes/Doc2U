import { NOTE_BODY_MAX_LENGTH } from '@doc2u/contracts';
import { useEffect, useState, useSyncExternalStore, type FormEvent } from 'react';
import { ConflictView } from './ConflictView';
import { formatTime } from './format-time';
import type { NoteSummary, NoteSyncStatus } from './note-store';
import type { EditorState, NotesWorkspace, WorkspaceState } from './notes-workspace';
import { SignedConflictView, SignedNoteView } from './SignedNoteView';

const STATUS: Record<NoteSyncStatus, { label: string; color: string }> = {
  SAVED_ON_DEVICE: { label: 'Saved on device', color: '#92400e' },
  SYNCING: { label: 'Syncing', color: '#1d4ed8' },
  SYNCED: { label: 'Synced', color: '#166534' },
  CONFLICT: { label: 'Conflict', color: '#b91c1c' },
  REJECTED: { label: 'Not accepted by the server', color: '#b91c1c' },
};

interface Props {
  workspace: NotesWorkspace;
  /** Consultation open in the call screen, or an empty string. */
  consultationId: string;
}

/** Draws the workspace state and reports what the user did. Holds no note data itself. */
export function NotesPanel({ workspace, consultationId }: Props) {
  const state = useSyncExternalStore(workspace.subscribe, workspace.getState);

  useEffect(() => {
    void workspace.start();
    const onOnline = () => void workspace.syncNow();
    const onVisibilityChange = () => {
      // Phones may end a hidden page without warning, so save first.
      if (document.visibilityState === 'hidden') void workspace.flush();
      // Timers may not run in a hidden page, so check the time away before showing anything.
      else void workspace.checkIdle().then(() => workspace.syncNow());
    };
    const onActivity = () => workspace.noteActivity();
    window.addEventListener('pointerdown', onActivity);
    window.addEventListener('keydown', onActivity);
    window.addEventListener('online', onOnline);
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => {
      window.removeEventListener('pointerdown', onActivity);
      window.removeEventListener('keydown', onActivity);
      window.removeEventListener('online', onOnline);
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, [workspace]);

  return (
    <section
      aria-labelledby="notes-heading"
      style={{ borderTop: '1px solid #cbd5e1', marginTop: '1.5rem', paddingTop: '0.5rem' }}
    >
      <h2 id="notes-heading">Clinical notes</h2>
      {state.message && <p role="alert">{state.message}</p>}
      <PanelBody workspace={workspace} state={state} consultationId={consultationId} />
    </section>
  );
}

function PanelBody({ workspace, state, consultationId }: Props & { state: WorkspaceState }) {
  switch (state.phase) {
    case 'LOADING':
      return <p>Loading…</p>;
    case 'UNSUPPORTED':
      return <p>Notes need encryption, which this browser allows only on HTTPS or localhost.</p>;
    case 'SETUP':
      return (
        <PinForm
          key="setup"
          hint="Choose a PIN to encrypt notes on this device. It cannot be recovered."
          action="Create PIN"
          autoComplete="new-password"
          onSubmit={(pin) => workspace.createPin(pin)}
        />
      );
    case 'LOCKED':
      return (
        <>
          <PinForm
            key="unlock"
            hint="Enter your PIN to open the notes on this device."
            action="Unlock"
            autoComplete="current-password"
            onSubmit={(pin) => workspace.unlock(pin)}
          />
          <SignOut workspace={workspace} label="Forgot PIN? Sign out" />
        </>
      );
    case 'CLOSED':
      return (
        <button type="button" onClick={() => window.location.reload()}>
          Reload
        </button>
      );
    case 'UNLOCKED':
      return (
        <>
          <Connection connected={state.connected} lastSyncAtMs={state.lastSyncAtMs} />
          <div style={{ display: 'flex', gap: 8, marginBottom: '0.75rem' }}>
            <button
              type="button"
              disabled={!consultationId}
              onClick={() => void workspace.createNote(consultationId)}
            >
              New note
            </button>
            <button type="button" onClick={() => void workspace.lock()}>
              Lock notes
            </button>
            <SignOut workspace={workspace} label="Sign out" />
          </div>
          <NoteList
            notes={state.notes}
            openId={state.editor?.noteId}
            onOpen={(id) => void workspace.openNote(id)}
          />
          {state.editor && (
            <NoteEditor
              key={state.editor.noteId}
              editor={state.editor}
              summary={state.notes.find((n) => n.id === state.editor?.noteId)}
              workspace={workspace}
            />
          )}
        </>
      );
  }
}

/** Asks first, because work the server does not have would be lost for good. */
function SignOut({ workspace, label }: { workspace: NotesWorkspace; label: string }) {
  const [unsent, setUnsent] = useState<number | null>(null);

  if (unsent === null) {
    return (
      <button type="button" onClick={() => void workspace.countUnsent().then(setUnsent)}>
        {label}
      </button>
    );
  }
  return (
    <div role="group" aria-label="Confirm sign out">
      <p>
        This removes all notes from this device.{' '}
        {unsent > 0 && (
          <strong>
            {unsent} {unsent === 1 ? 'note has' : 'notes have'} changes the server does not have.
            They will be lost.
          </strong>
        )}
      </p>
      <button type="button" onClick={() => void workspace.signOut()}>
        {unsent > 0 ? 'Sign out and lose changes' : 'Sign out and remove notes'}
      </button>{' '}
      <button type="button" onClick={() => setUnsent(null)}>
        Cancel
      </button>
    </div>
  );
}

function PinForm(props: {
  hint: string;
  action: string;
  autoComplete: string;
  onSubmit: (pin: string) => Promise<void>;
}) {
  const [pin, setPin] = useState('');
  const [busy, setBusy] = useState(false);

  async function handleSubmit(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    await props.onSubmit(pin);
    setBusy(false);
  }

  return (
    <form onSubmit={(e) => void handleSubmit(e)}>
      <label>
        {props.hint}
        <input
          type="password"
          value={pin}
          autoComplete={props.autoComplete}
          onChange={(e) => setPin(e.target.value)}
          style={{ display: 'block', padding: 8, margin: '4px 0' }}
        />
      </label>
      <button type="submit" disabled={busy || pin === ''}>
        {busy ? 'Please wait…' : props.action}
      </button>
    </form>
  );
}

function Connection(props: Pick<WorkspaceState, 'connected' | 'lastSyncAtMs'>) {
  const last = props.lastSyncAtMs
    ? `Last synced ${formatTime(props.lastSyncAtMs)}.`
    : 'Not synced yet.';
  return (
    <p style={{ color: '#475569' }}>
      {props.connected === false && 'Cannot reach the server. Notes are kept on this device. '}
      {last}
    </p>
  );
}

function NoteList(props: {
  notes: NoteSummary[];
  openId: string | undefined;
  onOpen: (id: string) => void;
}) {
  if (props.notes.length === 0) {
    return <p>No notes yet. Open a consultation above to write one.</p>;
  }
  return (
    <ul style={{ listStyle: 'none', padding: 0, display: 'grid', gap: 4 }}>
      {props.notes.map((note) => (
        <li key={note.id}>
          <button
            type="button"
            aria-current={note.id === props.openId}
            onClick={() => props.onOpen(note.id)}
            style={{ width: '100%', textAlign: 'left', padding: 8 }}
          >
            Note {note.id.slice(0, 8)}, {formatTime(note.updatedAtMs)}{' '}
            {note.signed && <strong>Signed </strong>}
            <SyncBadge status={note.sync} />
            {note.hasAddendumDraft && ' Addendum not sent'}
          </button>
        </li>
      ))}
    </ul>
  );
}

function NoteEditor(props: {
  editor: EditorState;
  summary: NoteSummary | undefined;
  workspace: NotesWorkspace;
}) {
  const { editor, summary, workspace } = props;
  const [confirming, setConfirming] = useState(false);

  if (editor.conflict?.signed) {
    return (
      <SignedConflictView
        mine={editor.text}
        signed={editor.conflict.theirs}
        onKeep={() => void workspace.keepMineAsAddendum()}
      />
    );
  }
  if (editor.conflict) {
    return (
      <ConflictView
        // A newer version of the other copy restarts the merge from what is now on screen.
        key={`${editor.conflict.source}-${editor.conflict.marker}`}
        mine={editor.text}
        conflict={editor.conflict}
        onResolve={(text) => workspace.resolveConflict(text)}
      />
    );
  }
  if (editor.signed) {
    return (
      <SignedNoteView
        text={editor.text}
        signedAtMs={editor.signed.atMs}
        addenda={editor.signed.addenda}
        addendumText={editor.addendum?.text ?? ''}
        busy={editor.busy}
        onEditAddendum={(text) => workspace.editAddendum(text)}
        onBlur={() => void workspace.flush()}
        onSend={() => void workspace.sendAddendum()}
        status={
          <p role="status" data-testid="editor-status">
            {editor.save === 'SAVING' && 'Saving…'}
            {editor.save === 'FAILED' && 'Not saved'}
            {editor.save === 'SAVED' &&
              editor.addendum?.text.trim() &&
              'Saved on device. Not added to the note yet.'}
          </p>
        }
      />
    );
  }
  return (
    <div>
      <label>
        Draft for consultation {editor.consultationId.slice(0, 8)}
        <textarea
          value={editor.text}
          rows={8}
          maxLength={NOTE_BODY_MAX_LENGTH}
          disabled={editor.busy}
          onChange={(e) => workspace.edit(e.target.value)}
          onBlur={() => void workspace.flush()}
          style={{ width: '100%', boxSizing: 'border-box', padding: 8, marginTop: 4 }}
        />
      </label>
      <p role="status" data-testid="editor-status">
        {editor.save === 'SAVING' && 'Saving…'}
        {editor.save === 'FAILED' && 'Not saved'}
        {editor.save === 'SAVED' && summary && <SyncBadge status={summary.sync} />}
        {summary?.error && ` ${summary.error}. Your text is still on this device.`}
      </p>
      {confirming ? (
        <div role="group" aria-label="Confirm signing">
          <p>A signed note cannot be changed. You can only add to it.</p>
          <button
            type="button"
            onClick={() => {
              setConfirming(false);
              void workspace.signNote();
            }}
          >
            Sign permanently
          </button>{' '}
          <button type="button" onClick={() => setConfirming(false)}>
            Cancel
          </button>
        </div>
      ) : (
        <button
          type="button"
          disabled={editor.busy || editor.text.trim() === ''}
          onClick={() => setConfirming(true)}
        >
          {editor.busy ? 'Please wait…' : 'Sign note'}
        </button>
      )}
    </div>
  );
}

function SyncBadge({ status }: { status: NoteSyncStatus }) {
  const { label, color } = STATUS[status];
  return <strong style={{ color }}>{label}</strong>;
}
