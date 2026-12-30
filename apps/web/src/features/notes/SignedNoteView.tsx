import { NOTE_BODY_MAX_LENGTH, type NoteAddendum } from '@doc2u/contracts';
import type { ReactNode } from 'react';
import { formatTime } from './format-time';

interface SignedNoteProps {
  text: string;
  signedAtMs: number;
  addenda: readonly NoteAddendum[];
  addendumText: string;
  busy: boolean;
  status: ReactNode;
  onEditAddendum: (text: string) => void;
  onBlur: () => void;
  onSend: () => void;
}

/** A signed note is read-only. The only thing left to write is an addendum. */
export function SignedNoteView(props: SignedNoteProps) {
  return (
    <article aria-label="Signed note">
      <p>
        <strong>Signed</strong> {formatTime(props.signedAtMs)}. This note can no longer be changed.
      </p>
      <NoteText>{props.text}</NoteText>

      {props.addenda.length > 0 && (
        <>
          <h3>Addenda</h3>
          <ol aria-label="Addenda" style={{ paddingLeft: '1.25rem' }}>
            {props.addenda.map((addendum) => (
              <li key={addendum.id}>
                {formatTime(Date.parse(addendum.created_at))}
                <NoteText>{addendum.body}</NoteText>
              </li>
            ))}
          </ol>
        </>
      )}

      <label>
        New addendum
        <textarea
          value={props.addendumText}
          rows={4}
          maxLength={NOTE_BODY_MAX_LENGTH}
          disabled={props.busy}
          onChange={(e) => props.onEditAddendum(e.target.value)}
          onBlur={props.onBlur}
          style={{ width: '100%', boxSizing: 'border-box', padding: 8, marginTop: 4 }}
        />
      </label>
      {props.status}
      <button
        type="button"
        disabled={props.busy || props.addendumText.trim() === ''}
        onClick={props.onSend}
      >
        {props.busy ? 'Please wait…' : 'Add to signed note'}
      </button>
    </article>
  );
}

/** Someone signed the note while this device still had unsent edits. */
export function SignedConflictView(props: { mine: string; signed: string; onKeep: () => void }) {
  return (
    <div role="group" aria-label="Note signed on another device">
      <p>
        This note was signed on another device before your changes arrived, so it can no longer be
        edited. Your version can be kept as an addendum draft, which you can shorten before adding.
      </p>
      <h3>Signed version</h3>
      <NoteText>{props.signed}</NoteText>
      <h3>Your version</h3>
      <NoteText>{props.mine}</NoteText>
      <button type="button" onClick={props.onKeep}>
        Keep mine as an addendum draft
      </button>
    </div>
  );
}

function NoteText({ children }: { children: string }) {
  return (
    <p
      style={{
        whiteSpace: 'pre-wrap',
        overflowWrap: 'anywhere',
        border: '1px solid #cbd5e1',
        borderRadius: 6,
        padding: 8,
      }}
    >
      {children || '(empty)'}
    </p>
  );
}
