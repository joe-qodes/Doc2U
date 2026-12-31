import { useEffect, useState, useSyncExternalStore } from 'react';
import { AppState, ScrollView, Text, View } from 'react-native';
import { AppointmentsScreen } from './appointments/AppointmentsScreen';
import { createAppointmentsModel, createNotesModel, session } from './compose';
import { NotesScreen } from './notes/NotesScreen';
import { SignInForm } from './session/SignInForm';
import { SignOutButton } from './session/SignOutButton';
import { ui } from './ui/styles';

/** What the signed-in person keeps on this phone: appointments, or clinical notes. */
export function RecordsScreen() {
  const state = useSyncExternalStore(session.subscribe, session.getState);
  useEffect(() => void session.start(), []);

  return (
    <ScrollView contentContainerStyle={ui.screen} keyboardShouldPersistTaps="handled">
      {state.phase === 'LOADING' && <Text style={ui.text}>Loading…</Text>}
      {state.phase === 'SIGNED_OUT' && (
        <>
          <Text style={ui.title}>Sign in to Doc2U</Text>
          <SignInForm session={session} state={state} />
        </>
      )}
      {state.phase === 'SIGNED_IN' && (
        <>
          <Text style={ui.meta}>Signed in as {state.email}</Text>
          {state.expired && (
            <View style={ui.warning}>
              <Text style={ui.warningText}>
                Your session ended. Sign in again to sync. Everything on this phone is still here.
              </Text>
              <SignInForm session={session} state={state} />
            </View>
          )}
          {!state.expired && state.message && <Text style={ui.alert}>{state.message}</Text>}
          {state.role === 'PATIENT' && <Appointments expired={state.expired} />}
          {state.role === 'CLINICIAN' && <Notes expired={state.expired} />}
          {state.role !== 'PATIENT' && state.role !== 'CLINICIAN' && (
            <>
              <Text style={ui.text}>This role works in the web app.</Text>
              <SignOutButton countUnsent={async () => 0} onSignOut={() => session.signOut()} />
            </>
          )}
        </>
      )}
    </ScrollView>
  );
}

function Appointments({ expired }: { expired: boolean }) {
  const [model] = useState(createAppointmentsModel);
  // Also with an expired session, because the copy on the phone must stay readable. Runs again
  // once the session is renewed.
  useEffect(() => void model.open(), [model, expired]);
  useForeground(() => void model.refresh());
  return (
    <>
      <AppointmentsScreen model={model} />
      <SignOutButton countUnsent={async () => 0} onSignOut={() => session.signOut()} />
    </>
  );
}

function Notes({ expired }: { expired: boolean }) {
  const [model] = useState(createNotesModel);
  useEffect(() => {
    void model.start();
    return () => void model.stop();
  }, [model]);
  useEffect(() => {
    if (!expired) void model.syncNow();
  }, [model, expired]);
  useForeground(
    () => void model.syncNow(),
    // Android may end a hidden app without warning, so save first.
    () => void model.flush(),
  );
  return (
    <>
      <NotesScreen model={model} />
      <SignOutButton countUnsent={() => model.countUnsent()} onSignOut={() => session.signOut()} />
    </>
  );
}

function useForeground(onShow: () => void, onHide?: () => void): void {
  useEffect(() => {
    const subscription = AppState.addEventListener('change', (next) => {
      if (next === 'active') onShow();
      else onHide?.();
    });
    return () => subscription.remove();
  });
}
