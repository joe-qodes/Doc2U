import { useEffect, useSyncExternalStore } from 'react';
import { Button, Text, View } from 'react-native';
import { ui } from '../ui/styles';
import type { AppLock } from './app-lock';
import type { SessionManager, SessionState } from './session-manager';
import { SignInForm } from './SignInForm';
import { SignOutButton } from './SignOutButton';

interface Props {
  lock: AppLock;
  session: SessionManager;
  state: SessionState;
  countUnsent: () => Promise<number>;
}

/** Signing out stays possible, for someone who cannot unlock. */
export function LockScreen({ lock, session, state, countUnsent }: Props) {
  const { needsPassword, message } = useSyncExternalStore(lock.subscribe, lock.getState);
  // Asks straight away when the app was just opened, but not after an automatic lock.
  useEffect(() => {
    if (lock.getState().message === null) void lock.unlock();
  }, [lock]);
  return (
    <View style={{ gap: 12 }}>
      <Text style={ui.title}>Doc2U is locked</Text>
      {message && (
        <Text accessibilityRole="alert" style={ui.text}>
          {message}
        </Text>
      )}
      <Button title="Unlock" onPress={() => void lock.unlock()} />
      {needsPassword && <SignInForm session={session} state={state} />}
      <SignOutButton countUnsent={countUnsent} onSignOut={() => session.signOut()} />
    </View>
  );
}
