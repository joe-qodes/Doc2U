import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { App } from '../../App';
import { API_BASE_URL, setSignedIn } from '../../dev-session';
import { createPharmacistDesk } from '../prescriptions/compose';
import { PharmacistScreen } from '../prescriptions/PharmacistScreen';

// The token lives in memory only: a reload signs the user out, and nothing is written to storage.
type Session = { token: string; role: string; userId: string };
type Row = {
  id: string;
  start_at: string;
  status?: string;
  version?: number;
  patient_number?: string;
};

const when = (s: string) =>
  new Date(s.replace(' ', 'T').replace(/\+00$/, '+00:00')).toLocaleString('en-GH', {
    timeZone: 'Africa/Accra',
    dateStyle: 'medium',
    timeStyle: 'short',
  });

async function call<T>(path: string, token?: string, init: RequestInit = {}): Promise<T> {
  const res = await fetch(`${API_BASE_URL}/${path}`, {
    ...init,
    headers: {
      'content-type': 'application/json',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...init.headers,
    },
  });
  const body = res.status === 204 ? null : await res.json();
  if (!res.ok) throw new Error(body?.code ?? `HTTP ${res.status}`);
  return body as T;
}

export function Portal() {
  const [session, setSession] = useState<Session | null>(null);
  const [error, setError] = useState('');
  const [inCall, setInCall] = useState(false);

  function join(appointmentId: string) {
    if (!session) return;
    const role = session.role === 'CLINICIAN' ? 'CLINICIAN' : 'PATIENT';
    setSignedIn({ token: session.token, role, userId: session.userId, appointmentId });
    setInCall(true);
  }

  function leave() {
    setSignedIn(null);
    setInCall(false);
  }

  async function signIn(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    try {
      const r = await call<{ access_token: string; role: string; user_id: string }>(
        'auth/login',
        undefined,
        {
          method: 'POST',
          body: JSON.stringify({
            email: form.get('email'),
            password: form.get('password'),
            code: form.get('code') || undefined,
          }),
        },
      );
      setError('');
      setSession({ token: r.access_token, role: r.role, userId: r.user_id });
    } catch (e) {
      setError((e as Error).message);
    }
  }

  async function signOut() {
    await call('auth/logout', session?.token, { method: 'POST' }).catch(() => undefined);
    setSession(null);
  }

  if (inCall) {
    return (
      <>
        <button onClick={leave}>Back to appointments</button>
        <App />
      </>
    );
  }

  return (
    <main style={{ maxWidth: 560, margin: '0 auto', padding: 16, fontFamily: 'system-ui' }}>
      <h1>Doc2U</h1>
      {!session ? (
        <form onSubmit={signIn} style={{ display: 'grid', gap: 12 }}>
          <label>
            Email <input name="email" type="email" required autoComplete="username" />
          </label>
          <label>
            Password{' '}
            <input name="password" type="password" required autoComplete="current-password" />
          </label>
          <label>
            Authenticator code (if turned on){' '}
            <input name="code" inputMode="numeric" autoComplete="one-time-code" />
          </label>
          <button type="submit">Sign in</button>
          {error && <p role="alert">{error}</p>}
        </form>
      ) : (
        <>
          <button onClick={signOut}>Sign out</button>
          {session.role !== 'PATIENT' && <Mfa token={session.token} />}
          {session.role === 'PATIENT' && <Patient token={session.token} onJoin={join} />}
          {session.role === 'CLINICIAN' && <Queue token={session.token} onJoin={join} />}
          {session.role === 'PHARMACIST' && <Pharmacist token={session.token} />}
          {!['PATIENT', 'CLINICIAN', 'PHARMACIST'].includes(session.role) && (
            <p>No screens for this role yet.</p>
          )}
        </>
      )}
    </main>
  );
}

function Pharmacist({ token }: { token: string }) {
  const [desk] = useState(() => createPharmacistDesk(token));
  return <PharmacistScreen desk={desk} />;
}

type Join = (appointmentId: string) => void;

function Patient({ token, onJoin }: { token: string; onJoin: Join }) {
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
      <p role="status">{message}</p>
      <h2>Available times</h2>
      {slots.length === 0 && <p>No open times.</p>}
      <ul>
        {slots.map((s) => (
          <li key={s.id}>
            {when(s.start_at)}{' '}
            <button
              disabled={busy}
              onClick={() =>
                act('Booked.', 'appointments', {
                  method: 'POST',
                  headers: { 'idempotency-key': crypto.randomUUID() },
                  body: JSON.stringify({ slot_id: s.id }),
                })
              }
            >
              Book
            </button>
          </li>
        ))}
      </ul>
      <h2>My appointments</h2>
      {mine.length === 0 && <p>No appointments yet.</p>}
      <ul>
        {mine.map((a) => (
          <li key={a.id}>
            {when(a.start_at)} ({a.status}){' '}
            {a.status === 'BOOKED' && <button onClick={() => onJoin(a.id)}>Join call</button>}{' '}
            {a.status === 'BOOKED' && (
              <button
                disabled={busy}
                onClick={() =>
                  act('Cancelled.', `appointments/${a.id}`, {
                    method: 'PATCH',
                    headers: { 'if-match': `"${a.version}"` },
                  })
                }
              >
                Cancel
              </button>
            )}
          </li>
        ))}
      </ul>
    </>
  );
}

function Queue({ token, onJoin }: { token: string; onJoin: Join }) {
  const [date, setDate] = useState(() => new Date().toISOString().slice(0, 10));
  const [rows, setRows] = useState<Row[]>([]);
  const [message, setMessage] = useState('');

  useEffect(() => {
    let current = true;
    setRows([]);
    call<Row[]>(`queue?date=${date}`, token).then(
      (r) => {
        if (!current) return;
        setRows(r);
        setMessage(r.length ? '' : 'No patients booked.');
      },
      (e: Error) => current && setMessage(e.message),
    );
    return () => {
      current = false;
    };
  }, [date, token]);

  return (
    <>
      <h2>Patient queue</h2>
      <input
        type="date"
        aria-label="Queue date"
        value={date}
        onChange={(e) => setDate(e.target.value)}
      />
      <p role="status">{message}</p>
      <ul>
        {rows.map((r) => (
          <li key={r.id}>
            {when(r.start_at)}: patient {r.patient_number}{' '}
            <button onClick={() => onJoin(r.id)}>Join call</button>
          </li>
        ))}
      </ul>
    </>
  );
}

function Mfa({ token }: { token: string }) {
  const [secret, setSecret] = useState('');
  const [code, setCode] = useState('');
  const [message, setMessage] = useState('');
  const run = (work: () => Promise<void>) => work().catch((e: Error) => setMessage(e.message));

  return (
    <section>
      <button
        onClick={() =>
          run(async () => {
            const r = await call<{ secret: string }>('auth/mfa/setup', token, { method: 'POST' });
            setSecret(r.secret);
          })
        }
      >
        Set up two-step sign-in
      </button>
      {secret && (
        <p>
          Add this key to your authenticator app: <code>{secret}</code>
          <br />
          <input
            aria-label="Code from app"
            value={code}
            onChange={(e) => setCode(e.target.value)}
          />
          <button
            onClick={() =>
              run(async () => {
                await call('auth/mfa/enable', token, {
                  method: 'POST',
                  body: JSON.stringify({ code }),
                });
                setSecret('');
                setMessage('Two-step sign-in is on.');
              })
            }
          >
            Turn on
          </button>
        </p>
      )}
      <p role="status">{message}</p>
    </section>
  );
}
