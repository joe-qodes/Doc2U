import { NOTE_BODY_MAX_LENGTH } from '@doc2u/contracts';
import { useState, useSyncExternalStore } from 'react';
import { Alert, Button, Pressable, Text, TextInput, View } from 'react-native';
import { formatTime, ui } from '../ui/styles';
import type { EditorState, NotesModel, NotesState } from './notes-model';
import type { NoteSummary, NoteSyncStatus, ServerCopy } from './sql-note-store';

const STATUS: Record<NoteSyncStatus, { label: string; color: string }> = {
  SAVED_ON_DEVICE: { label: 'Saved on device', color: '#92400e' },
  SYNCING: { label: 'Syncing', color: '#1d4ed8' },
  SYNCED: { label: 'Synced', color: '#166534' },
  CONFLICT: { label: 'Conflict', color: '#b91c1c' },
  REJECTED: { label: 'Not accepted by the server', color: '#b91c1c' },
};

interface Props {
  model: NotesModel;
  /** Keys on the on-screen keyboard are not touches in the app. */
  onTyping: () => void;
}

export function NotesScreen({ model, onTyping }: Props) {
  const state = useSyncExternalStore(model.subscribe, model.getState);
  const { editor } = state;
  return (
    <View style={{ gap: 12 }}>
      <Text style={ui.title}>Clinical notes</Text>
      <Text style={ui.meta}>
        {state.connected === false && 'Cannot reach the server. Notes are kept on this phone. '}
        {state.lastSyncAtMs === null
          ? 'Not synced yet.'
          : `Last synced ${formatTime(state.lastSyncAtMs)}.`}
      </Text>
      {state.message && (
        <Text accessibilityRole="alert" style={ui.alert}>
          {state.message}
        </Text>
      )}
      {editor ? (
        <>
          <Button title="Back to all notes" onPress={() => void model.closeNote()} />
          <NoteEditor
            key={editor.noteId}
            editor={editor}
            summary={state.notes.find((n) => n.id === editor.noteId)}
            model={model}
            onTyping={onTyping}
          />
        </>
      ) : (
        <Overview state={state} model={model} />
      )}
    </View>
  );
}

function Overview({ state, model }: { state: NotesState; model: NotesModel }) {
  return (
    <>
      <Text style={ui.heading}>Today&apos;s patients</Text>
      {state.queue === null && (
        <Text style={ui.meta}>Connect to load today&apos;s patients and start a new note.</Text>
      )}
      {state.queue?.length === 0 && <Text style={ui.meta}>No patients booked today.</Text>}
      {state.queue?.map((entry) => (
        <View key={entry.id} style={ui.card}>
          <Text style={ui.text}>
            {formatTime(entry.start_at)}, patient {entry.patient_number}
          </Text>
          <Button title="Write a note" onPress={() => void model.writeNoteFor(entry.id)} />
        </View>
      ))}
      <Text style={ui.heading}>Notes on this phone</Text>
      {state.notes.length === 0 && <Text style={ui.meta}>No notes yet.</Text>}
      {state.notes.map((note) => (
        <Pressable
          key={note.id}
          accessibilityRole="button"
          style={ui.card}
          onPress={() => void model.openNote(note.id)}
        >
          <Text style={ui.text}>
            Note {note.id.slice(0, 8)}, {formatTime(note.updatedAtMs)}
          </Text>
          <Text style={ui.meta}>
            {note.signed && 'Signed. '}
            <SyncBadge status={note.sync} />
          </Text>
        </Pressable>
      ))}
      <Button title="Sync now" onPress={() => void model.syncNow()} />
    </>
  );
}

function NoteEditor(props: {
  editor: EditorState;
  summary: NoteSummary | undefined;
  model: NotesModel;
  onTyping: () => void;
}) {
  const { editor, summary, model, onTyping } = props;
  if (editor.conflict?.signedAt) {
    return <SignedConflict mine={editor.text} theirs={editor.conflict} model={model} />;
  }
  if (editor.conflict) {
    return (
      <MergeConflict
        // A newer server version restarts the merge from what is now on screen.
        key={editor.conflict.version}
        mine={editor.text}
        theirs={editor.conflict}
        model={model}
        onTyping={onTyping}
      />
    );
  }
  if (editor.signed) {
    return (
      <View style={ui.card}>
        <Text style={ui.meta}>
          Signed {formatTime(editor.signed.signedAt!)}. It can only be added to, on the web app.
        </Text>
        <Text selectable style={ui.text}>
          {editor.text}
        </Text>
        {editor.signed.addenda.map((addendum) => (
          <View key={addendum.id}>
            <Text style={ui.heading}>Addendum, {formatTime(addendum.created_at)}</Text>
            <Text selectable style={ui.text}>
              {addendum.body}
            </Text>
          </View>
        ))}
      </View>
    );
  }
  return (
    <View style={{ gap: 8 }}>
      <Text style={ui.meta}>Draft for consultation {editor.consultationId.slice(0, 8)}</Text>
      <TextInput
        style={[ui.input, ui.editor]}
        accessibilityLabel="Note text"
        value={editor.text}
        multiline
        maxLength={NOTE_BODY_MAX_LENGTH}
        onChangeText={(text) => {
          onTyping();
          model.edit(text);
        }}
        onBlur={() => void model.flush()}
      />
      <Text accessibilityLiveRegion="polite" style={ui.meta}>
        {editor.save === 'SAVING' && 'Saving…'}
        {editor.save === 'FAILED' && 'Not saved'}
        {editor.save === 'SAVED' && summary && <SyncBadge status={summary.sync} />}
        {summary?.error && ` ${summary.error}. Your text is still on this phone.`}
      </Text>
    </View>
  );
}

/** Shows both versions. Nothing is chosen for the user (ADR-002: no last-write-wins). */
function MergeConflict(props: {
  mine: string;
  theirs: ServerCopy;
  model: NotesModel;
  onTyping: () => void;
}) {
  const { mine, theirs, model, onTyping } = props;
  const [merged, setMerged] = useState(mine);
  return (
    <View style={{ gap: 12 }}>
      <Text style={ui.warningText}>
        This note was also changed on another device. Combine the two versions, then save.
      </Text>
      <Version title="Your version" text={mine} onUse={setMerged} />
      <Version title="Version from another device" text={theirs.body} onUse={setMerged} />
      <Text style={ui.heading}>Merged note</Text>
      <TextInput
        style={[ui.input, ui.editor]}
        accessibilityLabel="Merged note"
        value={merged}
        multiline
        maxLength={NOTE_BODY_MAX_LENGTH}
        onChangeText={(text) => {
          onTyping();
          setMerged(text);
        }}
      />
      <Button title="Save merged note" onPress={() => void model.resolveConflict(merged)} />
    </View>
  );
}

function Version(props: { title: string; text: string; onUse: (text: string) => void }) {
  return (
    <View style={ui.card}>
      <Text style={ui.heading}>{props.title}</Text>
      <Text selectable style={ui.text}>
        {props.text || '(empty)'}
      </Text>
      <Button title="Start from this" onPress={() => props.onUse(props.text)} />
    </View>
  );
}

/** A signed note cannot be merged, so the user's own text stays until they let it go. */
function SignedConflict(props: { mine: string; theirs: ServerCopy; model: NotesModel }) {
  const { mine, theirs, model } = props;
  const confirm = () =>
    Alert.alert('Remove your version?', 'Your text on this phone will be deleted.', [
      { text: 'Cancel', style: 'cancel' },
      {
        text: 'Remove my version',
        style: 'destructive',
        onPress: () => void model.acceptSignedCopy(),
      },
    ]);
  return (
    <View style={{ gap: 12 }}>
      <Text style={ui.warningText}>
        This note was signed on another device. Copy anything you still need from your version and
        add it as an addendum on the web app.
      </Text>
      <View style={ui.card}>
        <Text style={ui.heading}>Your version</Text>
        <Text selectable style={ui.text}>
          {mine || '(empty)'}
        </Text>
      </View>
      <View style={ui.card}>
        <Text style={ui.heading}>Signed version</Text>
        <Text selectable style={ui.text}>
          {theirs.body}
        </Text>
      </View>
      <Button title="Use the signed version" onPress={confirm} />
    </View>
  );
}

function SyncBadge({ status }: { status: NoteSyncStatus }) {
  const { label, color } = STATUS[status];
  return <Text style={{ color, fontWeight: '700' }}>{label}</Text>;
}
