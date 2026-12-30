import { NOTE_BODY_MAX_LENGTH } from '@doc2u/contracts';
import { useState } from 'react';
import type { EditorConflict } from './notes-workspace';

interface Props {
  mine: string;
  conflict: EditorConflict;
  onResolve: (mergedText: string) => Promise<void>;
}

/** Shows both versions. Nothing is chosen for the user (ADR-002: no last-write-wins). */
export function ConflictView({ mine, conflict, onResolve }: Props) {
  const [merged, setMerged] = useState(mine);
  const where = conflict.source === 'SERVER' ? 'another device' : 'another tab';

  return (
    <div role="group" aria-label="Resolve conflict">
      <p>This note was also changed on {where}. Combine the two versions, then save.</p>
      <div
        style={{
          display: 'grid',
          gridTemplateColumns: 'repeat(auto-fit, minmax(16rem, 1fr))',
          gap: 12,
        }}
      >
        <Version title="Your version" text={mine} onUse={setMerged} />
        <Version title={`Version from ${where}`} text={conflict.theirs} onUse={setMerged} />
      </div>
      <label>
        Merged note
        <textarea
          value={merged}
          rows={8}
          maxLength={NOTE_BODY_MAX_LENGTH}
          onChange={(e) => setMerged(e.target.value)}
          style={{ width: '100%', boxSizing: 'border-box', padding: 8, marginTop: 4 }}
        />
      </label>
      <button type="button" onClick={() => void onResolve(merged)}>
        Save merged note
      </button>
    </div>
  );
}

function Version(props: { title: string; text: string; onUse: (text: string) => void }) {
  return (
    <div style={{ border: '1px solid #cbd5e1', borderRadius: 6, padding: 8 }}>
      <strong>{props.title}</strong>
      <p style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{props.text || '(empty)'}</p>
      <button type="button" onClick={() => props.onUse(props.text)}>
        Start from this
      </button>
    </div>
  );
}
