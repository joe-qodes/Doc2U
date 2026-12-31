import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AppLock, type UnlockResult } from './app-lock';

const MINUTE = 60_000;

function setup(answer: UnlockResult = 'UNLOCKED') {
  const askForScreenLock = vi.fn(async () => answer);
  return { askForScreenLock, lock: new AppLock({ askForScreenLock }) };
}

describe('AppLock', () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  it('starts locked, so reopening the app is not a way around it', async () => {
    const { lock } = setup();
    expect(lock.getState().locked).toBe(true);
    await lock.unlock();
    expect(lock.getState().locked).toBe(false);
  });

  it('locks after 5 minutes without use, counted from the last touch', () => {
    const { lock } = setup();
    lock.open();
    vi.advanceTimersByTime(4 * MINUTE);
    lock.touch();
    vi.advanceTimersByTime(4 * MINUTE);
    expect(lock.getState().locked).toBe(false);
    vi.advanceTimersByTime(MINUTE);
    expect(lock.getState()).toMatchObject({ locked: true, message: expect.any(String) });
  });

  it('locks on return when the timer stood still in the background', () => {
    const { lock } = setup();
    lock.open();
    vi.setSystemTime(Date.now() + 5 * MINUTE);
    lock.checkIdle();
    expect(lock.getState().locked).toBe(true);
  });

  it('locks when the clock of the phone was set back', () => {
    const { lock } = setup();
    lock.open();
    vi.setSystemTime(Date.now() - 60 * MINUTE);
    lock.checkIdle();
    expect(lock.getState().locked).toBe(true);
  });

  it('stays locked when the fingerprint or PIN is refused', async () => {
    const { lock } = setup('REFUSED');
    await lock.unlock();
    expect(lock.getState()).toMatchObject({ locked: true, needsPassword: false });
  });

  it('asks for the password on a phone without a screen lock', async () => {
    const { lock } = setup('NO_SCREEN_LOCK');
    await lock.unlock();
    expect(lock.getState()).toMatchObject({ locked: true, needsPassword: true });
    lock.open(); // what a correct password does
    expect(lock.getState()).toMatchObject({ locked: false, needsPassword: false });
  });

  it('shows one prompt at a time', async () => {
    const { lock, askForScreenLock } = setup();
    await Promise.all([lock.unlock(), lock.unlock()]);
    expect(askForScreenLock).toHaveBeenCalledTimes(1);
  });
});
