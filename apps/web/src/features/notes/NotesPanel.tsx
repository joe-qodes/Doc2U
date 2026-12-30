import { NOTE_BODY_MAX_LENGTH } from '@doc2u/contracts';
import { useEffect, useState, useSyncExternalStore, type FormEvent } from 'react';
import { ConflictView } from './ConflictView';
import type { NoteSummary, NoteSyncStatus } from './note-store';
import type { EditorState, NotesWorkspace, WorkspaceState } from './notes-workspace';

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
      else void workspace.syncNow();
    };
    window.addEventListener('online', onOnline);
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => {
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
        <PinForm
          key="unlock"
          hint="Enter your PIN to open the notes on this device."
          action="Unlock"
          autoComplete="current-password"
          onSubmit={(pin) => workspace.unlock(pin)}
        />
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
            <SyncBadge status={note.sync} />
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
  return (
    <div>
      <label>
        Draft for consultation {editor.consultationId.slice(0, 8)}
        <textarea
          value={editor.text}
          rows={8}
          maxLength={NOTE_BODY_MAX_LENGTH}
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
    </div>
  );
}

function SyncBadge({ status }: { status: NoteSyncStatus }) {
  const { label, color } = STATUS[status];
  return <strong style={{ color }}>{label}</strong>;
}

/** Stored in UTC, shown in Ghana time whatever the device is set to. */
function formatTime(ms: number): string {
  return new Date(ms).toLocaleString('en-GH', {
    timeZone: 'Africa/Accra',
    dateStyle: 'medium',
    timeStyle: 'short',
  });
}
