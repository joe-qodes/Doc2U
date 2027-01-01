import { useState } from 'react';
import { Button, Text, TextInput, View } from 'react-native';
import { ui } from '../ui/styles';
import type { SessionManager, SessionState } from './session-manager';

/** Signs in, or renews the session of the account whose data is on this phone. */
export function SignInForm({ session, state }: { session: SessionManager; state: SessionState }) {
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const renewing = state.phase === 'SIGNED_IN';

  async function submit() {
    setBusy(true);
    await session.signIn(email, password, code.trim() || undefined);
    // Keep the password while the server is still asking for the code.
    if (!session.getState().message?.includes('authenticator')) setPassword('');
    setCode('');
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
      <TextInput
        style={ui.input}
        accessibilityLabel="Authenticator code"
        placeholder="Authenticator code (if turned on)"
        value={code}
        onChangeText={setCode}
        keyboardType="number-pad"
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
