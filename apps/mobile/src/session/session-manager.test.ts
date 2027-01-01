import { ApiError } from '@doc2u/api-client';
import { describe, expect, it, vi } from 'vitest';
import { SessionManager, type SessionDependencies } from './session-manager';

const apiError = (status: number) =>
  new ApiError(status, { code: 'UNAUTHORIZED', message: 'x', request_id: 'x' });

function setup(stored: string | null = null) {
  const phone = { secret: stored };
  const deps = {
    secrets: {
      read: async () => phone.secret,
      save: async (value: string) => void (phone.secret = value),
      remove: async () => void (phone.secret = null),
    },
    signIn: vi.fn<SessionDependencies['signIn']>(async () => ({
      access_token: 'token-1',
      role: 'CLINICIAN',
    })),
    revoke: vi.fn(async () => undefined),
    purgeLocalData: vi.fn(async () => undefined),
  };
  return { phone, deps, session: new SessionManager(deps) };
}

describe('SessionManager', () => {
  it('stays signed in after a restart without asking the server', async () => {
    const { phone, session } = setup();
    await session.start();
    await session.signIn(' Doctor@A.test ', 'pw');
    const restarted = setup(phone.secret);
    await restarted.session.start();
    expect(restarted.session.getState()).toMatchObject({
      phase: 'SIGNED_IN',
      email: 'doctor@a.test',
      role: 'CLINICIAN',
    });
    expect(restarted.session.authHeaders()).toEqual({ authorization: 'Bearer token-1' });
    expect(restarted.deps.signIn).not.toHaveBeenCalled();
  });

  it('keeps the local data when an expired session is renewed, and only for that account', async () => {
    const { deps, session } = setup();
    await session.start();
    await session.signIn('doctor@a.test', 'pw');
    deps.purgeLocalData.mockClear();
    await session.expire({ authorization: 'Bearer token-1' });
    expect(session.getState()).toMatchObject({ phase: 'SIGNED_IN', expired: true });
    expect(session.authHeaders()).toEqual({});

    await session.signIn('someone-else@a.test', 'pw');
    expect(deps.signIn).toHaveBeenLastCalledWith('doctor@a.test', 'pw', undefined);
    expect(session.getState().expired).toBe(false);
    expect(deps.purgeLocalData).not.toHaveBeenCalled();
  });

  it('asks for the authenticator code and sends it on the next try', async () => {
    const { deps, session } = setup();
    await session.start();
    deps.signIn.mockRejectedValueOnce(
      new ApiError(401, { code: 'MFA_REQUIRED', message: 'x', request_id: 'x' }),
    );
    await session.signIn('doctor@a.test', 'pw');
    expect(session.getState().message).toContain('authenticator');
    await session.signIn('doctor@a.test', 'pw', '123456');
    expect(deps.signIn).toHaveBeenLastCalledWith('doctor@a.test', 'pw', '123456');
    expect(session.getState().phase).toBe('SIGNED_IN');
  });

  it('ignores a late 401 for a token that was already replaced', async () => {
    const { session } = setup();
    await session.start();
    await session.signIn('doctor@a.test', 'pw');
    await session.expire({ authorization: 'Bearer older' });
    expect(session.getState().expired).toBe(false);
  });

  it('TM-06: removes the data at once when signing out, even if the server never answers', async () => {
    const { phone, deps, session } = setup();
    await session.start();
    await session.signIn('doctor@a.test', 'pw');
    deps.purgeLocalData.mockClear();
    deps.revoke.mockReturnValue(new Promise(() => undefined));
    await session.signOut();
    expect(deps.purgeLocalData).toHaveBeenCalledOnce();
    expect(phone.secret).toBeNull();
    expect(session.getState().phase).toBe('SIGNED_OUT');
  });

  it('stays signed in when the data could not be removed', async () => {
    const { deps, session } = setup();
    await session.start();
    await session.signIn('doctor@a.test', 'pw');
    deps.purgeLocalData.mockRejectedValue(new Error('busy'));
    await session.signOut();
    expect(session.getState()).toMatchObject({ phase: 'SIGNED_IN' });
    expect(session.getState().message).toContain('try again');
  });

  it.each([
    [0, 'needs a connection'],
    [401, 'not correct'],
    [429, 'Too many attempts'],
  ])('explains a failed sign-in (%i)', async (status, text) => {
    const { deps, session } = setup();
    await session.start();
    deps.signIn.mockRejectedValue(apiError(status));
    await session.signIn('doctor@a.test', 'pw');
    expect(session.getState().phase).toBe('SIGNED_OUT');
    expect(session.getState().message).toContain(text);
  });
});
