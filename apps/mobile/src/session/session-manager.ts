import { ApiError } from '@doc2u/api-client';
import { RoleSchema, type Role, type SignInResponse } from '@doc2u/contracts';
import { StateHolder } from '../state-holder';

interface Account {
  email: string;
  role: Role;
  /** Null once the server stopped accepting it. The data on the phone stays. */
  token: string | null;
}

function parseAccount(stored: string | null): Account | null {
  if (stored === null) return null;
  const { email, role, token } = JSON.parse(stored) as Record<string, unknown>;
  const known = RoleSchema.safeParse(role);
  if (typeof email !== 'string' || !known.success) return null;
  return { email, role: known.data, token: typeof token === 'string' ? token : null };
}

export interface SessionDependencies {
  /** Encrypted storage of the phone, not the database. */
  secrets: {
    read(): Promise<string | null>;
    save(value: string): Promise<void>;
    remove(): Promise<void>;
  };
  signIn(email: string, password: string, code?: string): Promise<SignInResponse>;
  /** Tells the server. Allowed to fail, because signing out must also work offline. */
  revoke(): Promise<void>;
  purgeLocalData(): Promise<void>;
}

export interface SessionState {
  phase: 'LOADING' | 'SIGNED_OUT' | 'SIGNED_IN';
  email: string;
  role: Role | null;
  expired: boolean;
  message: string | null;
}

const SIGNED_OUT: SessionState = {
  phase: 'SIGNED_OUT',
  email: '',
  role: null,
  expired: false,
  message: null,
};

/**
 * Who uses this phone. Survives a restart without a network, so cached data stays readable.
 * The local database only ever holds one account: another one can sign in after a sign out.
 */
export class SessionManager extends StateHolder<SessionState> {
  private account: Account | null = null;

  constructor(private readonly deps: SessionDependencies) {
    super({ ...SIGNED_OUT, phase: 'LOADING' });
  }

  async start(): Promise<void> {
    if (this.getState().phase !== 'LOADING') return;
    try {
      this.show(parseAccount(await this.deps.secrets.read()));
    } catch {
      this.show(null);
    }
  }

  authHeaders(): Record<string, string> {
    return this.account?.token ? { authorization: `Bearer ${this.account.token}` } : {};
  }

  /** Also renews an expired session, which keeps the data on the phone. */
  async signIn(email: string, password: string, code?: string): Promise<void> {
    const previous = this.account;
    const name = previous?.email ?? email.trim().toLowerCase();
    this.update({ message: null });
    try {
      const { access_token, role } = await this.deps.signIn(name, password, code);
      // Left over only if an earlier sign out was interrupted.
      if (!previous) await this.deps.purgeLocalData();
      const account = { email: name, role, token: access_token };
      await this.deps.secrets.save(JSON.stringify(account));
      this.show(account);
    } catch (error) {
      this.update({ message: explain(error) });
    }
  }

  /** Call when the server answers 401. */
  async expire(rejected: Record<string, string>): Promise<void> {
    const { account } = this;
    // A slow reply to the old token must not end a session that was just renewed.
    if (!account?.token || rejected.authorization !== `Bearer ${account.token}`) return;
    const expired = { ...account, token: null };
    this.show(expired);
    await this.deps.secrets.save(JSON.stringify(expired));
  }

  /** Removes all data and keys from the phone (TM-06). */
  async signOut(): Promise<void> {
    // Not awaited: without a network it could take a minute, and the data must go now.
    void this.deps.revoke().catch(() => undefined);
    try {
      await this.deps.purgeLocalData();
      await this.deps.secrets.remove();
      this.show(null);
    } catch {
      this.update({ message: 'Could not remove the data from this phone. Please try again.' });
    }
  }

  private show(account: Account | null): void {
    this.account = account;
    this.update(
      account
        ? {
            phase: 'SIGNED_IN',
            email: account.email,
            role: account.role,
            expired: account.token === null,
            message: null,
          }
        : SIGNED_OUT,
    );
  }
}

function explain(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.status === 0) return 'Signing in needs a connection.';
    if (error.envelope.code === 'MFA_REQUIRED')
      return 'Enter the code from your authenticator app.';
    if (error.status === 401) return 'The email or password is not correct.';
    if (error.status === 429) return 'Too many attempts. Try again in a minute.';
  }
  return 'Could not sign in. Please try again.';
}
