import { useState } from 'react';
import { Button, Text, TextInput, View } from 'react-native';
import { ui } from '../ui/styles';
import type { SessionManager, SessionState } from './session-manager';

/** Signs in, or renews the session of the account whose data is on this phone. */
export function SignInForm({ session, state }: { session: SessionManager; state: SessionState }) {
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const renewing = state.phase === 'SIGNED_IN';

  async function submit() {
    setBusy(true);
    await session.signIn(email, password);
    setPassword('');
    setBusy(false);
  }

  return (
    <View style={{ gap: 8 }}>
      {!renewing && (
        <TextInput
          style={ui.input}
          accessibilityLabel="Email"
          placeholder="Email"
          value={email}
          onChangeText={setEmail}
          autoCapitalize="none"
          autoComplete="email"
          keyboardType="email-address"
        />
      )}
      <TextInput
        style={ui.input}
        accessibilityLabel="Password"
        placeholder="Password"
        value={password}
        onChangeText={setPassword}
        autoComplete="current-password"
        secureTextEntry
      />
      <Button
        title={busy ? 'Please wait…' : renewing ? 'Sign in again' : 'Sign in'}
        onPress={() => void submit()}
        disabled={busy || password === '' || (!renewing && email.trim() === '')}
      />
      {state.message && (
        <Text accessibilityRole="alert" style={ui.alert}>
          {state.message}
        </Text>
      )}
    </View>
  );
}
