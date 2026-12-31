import { randomUUID } from 'expo-crypto';
import { useCallback, useEffect, useState } from 'react';
import { App } from './App';
import { setSignedIn } from './signed-in';
import { Button, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';

const API = process.env.EXPO_PUBLIC_API_BASE_URL ?? 'http://10.0.2.2:3000/api/v1';

// The token stays in memory only: closing the app signs the user out.
type Session = { token: string; role: string; userId: string };
type Row = {
  id: string;
  start_at: string;
  status?: string;
  version?: number;
  patient_number?: string;
};

// Ghana is UTC+0, so the server's date and time can be shown as they are.
const when = (s: string) => s.slice(0, 16).replace('T', ' ');

async function call<T>(path: string, token?: string, init: RequestInit = {}): Promise<T> {
  const res = await fetch(`${API}/${path}`, {
    ...init,
    headers: {
      'content-type': 'application/json',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(init.headers as Record<string, string> | undefined),
    },
  });
  const body = res.status === 204 ? null : await res.json();
  if (!res.ok) throw new Error(body?.code ?? `HTTP ${res.status}`);
  return body as T;
}

export function Portal() {
  const [session, setSession] = useState<Session | null>(null);
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  const [message, setMessage] = useState('');
  const [inCall, setInCall] = useState(false);

  function join(appointmentId: string) {
    if (!session) return;
    setSignedIn({ token: session.token, userId: session.userId, appointmentId });
    setInCall(true);
  }

  function leave() {
    setSignedIn(null);
    setInCall(false);
  }

  async function signIn() {
    try {
      const r = await call<{ access_token: string; role: string; user_id: string }>(
        'auth/login',
        undefined,
        {
          method: 'POST',
          body: JSON.stringify({
            email: email.trim(),
            password,
            platform: 'ANDROID',
            code: code || undefined,
          }),
        },
      );
      setPassword('');
      setMessage('');
      setSession({ token: r.access_token, role: r.role, userId: r.user_id });
    } catch (e) {
      setMessage((e as Error).message);
    }
  }

  async function signOut() {
    await call('auth/logout', session?.token, { method: 'POST' }).catch(() => undefined);
    setSession(null);
  }

  if (inCall) {
    return (
      <View style={{ flex: 1 }}>
        <Button title="Back to appointments" onPress={leave} />
        <App />
      </View>
    );
  }

  return (
    <ScrollView contentContainerStyle={styles.page} keyboardShouldPersistTaps="handled">
      {!session ? (
        <>
          <TextInput
            style={styles.input}
            placeholder="Email"
            value={email}
            onChangeText={setEmail}
            autoCapitalize="none"
            keyboardType="email-address"
          />
          <TextInput
            style={styles.input}
            placeholder="Password"
            value={password}
            onChangeText={setPassword}
            secureTextEntry
          />
          <TextInput
            style={styles.input}
            placeholder="Authenticator code (if turned on)"
            value={code}
            onChangeText={setCode}
            keyboardType="number-pad"
          />
          <Button title="Sign in" onPress={signIn} />
          <Text>{message}</Text>
        </>
      ) : (
        <>
          <Button title="Sign out" onPress={signOut} />
          {session.role === 'PATIENT' && <Patient token={session.token} onJoin={join} />}
          {session.role === 'CLINICIAN' && <Queue token={session.token} />}
          {!['PATIENT', 'CLINICIAN'].includes(session.role) && (
            <Text>No screens for this role yet.</Text>
          )}
        </>
      )}
    </ScrollView>
  );
}

function Patient({ token, onJoin }: { token: string; onJoin: (id: string) => void }) {
  const [slots, setSlots] = useState<Row[]>([]);
  const [mine, setMine] = useState<Row[]>([]);
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      setSlots(await call<Row[]>('slots', token));
      setMine(await call<Row[]>('appointments', token));
    } catch (e) {
      setMessage((e as Error).message);
    }
  }, [token]);
  useEffect(() => {
    void load();
  }, [load]);

  async function act(done: string, path: string, init: RequestInit) {
    setBusy(true);
    try {
      await call(path, token, init);
      setMessage(done);
    } catch (e) {
      setMessage((e as Error).message);
    }
    await load();
    setBusy(false);
  }

  return (
    <>
      <Text>{message}</Text>
      <Text style={styles.title}>Available times</Text>
      {slots.length === 0 && <Text>No open times.</Text>}
      {slots.map((s) => (
        <View key={s.id} style={styles.row}>
          <Text>{when(s.start_at)}</Text>
          <Button
            title="Book"
            disabled={busy}
            onPress={() =>
              act('Booked.', 'appointments', {
                method: 'POST',
                headers: { 'idempotency-key': randomUUID() },
                body: JSON.stringify({ slot_id: s.id }),
              })
            }
          />
        </View>
      ))}
      <Text style={styles.title}>My appointments</Text>
      {mine.length === 0 && <Text>No appointments yet.</Text>}
      {mine.map((a) => (
        <View key={a.id} style={styles.row}>
          <Text>
            {when(a.start_at)} ({a.status})
          </Text>
          {a.status === 'BOOKED' && <Button title="Join call" onPress={() => onJoin(a.id)} />}
          {a.status === 'BOOKED' && (
            <Button
              title="Cancel"
              disabled={busy}
              onPress={() =>
                act('Cancelled.', `appointments/${a.id}`, {
                  method: 'PATCH',
                  headers: { 'if-match': `"${a.version}"` },
                })
              }
            />
          )}
        </View>
      ))}
    </>
  );
}

function Queue({ token }: { token: string }) {
  const [date, setDate] = useState(() => new Date().toISOString().slice(0, 10));
  const [rows, setRows] = useState<Row[]>([]);
  const [message, setMessage] = useState('');

  const load = useCallback(async () => {
    try {
      const r = await call<Row[]>(`queue?date=${date}`, token);
      setRows(r);
      setMessage(r.length ? '' : 'No patients booked.');
    } catch (e) {
      setRows([]);
      setMessage((e as Error).message);
    }
  }, [date, token]);

  return (
    <>
      <Text style={styles.title}>Patient queue</Text>
      <TextInput
        style={styles.input}
        value={date}
        onChangeText={setDate}
        placeholder="YYYY-MM-DD"
      />
      <Button title="Show queue" onPress={load} />
      <Text>{message}</Text>
      {rows.map((r) => (
        <Text key={r.id}>
          {when(r.start_at)}: patient {r.patient_number}
        </Text>
      ))}
    </>
  );
}

const styles = StyleSheet.create({
  page: { padding: 16, paddingTop: 48, gap: 12 },
  input: { borderWidth: 1, borderColor: '#888', borderRadius: 6, padding: 10 },
  title: { fontSize: 18, fontWeight: '600' },
  row: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', gap: 8 },
});
