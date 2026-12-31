import { StateHolder } from '../state-holder';

const AUTO_LOCK_MS = 5 * 60_000; // Same as the web app.

/** NO_SCREEN_LOCK: the phone has no PIN, pattern or fingerprint to ask for. */
export type UnlockResult = 'UNLOCKED' | 'REFUSED' | 'NO_SCREEN_LOCK';

export interface AppLockDependencies {
  /** Asks for the phone's own fingerprint or PIN. Works offline. */
  askForScreenLock(): Promise<UnlockResult>;
  now?: () => number;
  autoLockMs?: number;
}

export interface AppLockState {
  locked: boolean;
  /** Set when only the account's password can unlock. */
  needsPassword: boolean;
  message: string | null;
}

/**
 * Hides the records when nobody uses the app. Starts locked, or closing and reopening the app
 * would be a way around it.
 */
export class AppLock extends StateHolder<AppLockState> {
  private lastUsedAt = 0;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private asking = false;

  constructor(private readonly deps: AppLockDependencies) {
    super({ locked: true, needsPassword: false, message: null });
  }

  /** Call after the user proved who they are, also by signing in. */
  open(): void {
    this.update({ locked: false, needsPassword: false, message: null });
    this.touch();
    this.checkIdle();
  }

  lock(message: string | null = null): void {
    clearTimeout(this.timer);
    this.update({ locked: true, needsPassword: false, message });
  }

  /** Call when the user touches the screen or types. */
  touch(): void {
    this.lastUsedAt = this.now();
  }

  /** Call when the app is shown again too, because timers stand still in the background. */
  checkIdle(): void {
    clearTimeout(this.timer);
    if (this.getState().locked) return;
    const idleMs = this.now() - this.lastUsedAt;
    const limit = this.deps.autoLockMs ?? AUTO_LOCK_MS;
    // Negative when the phone's clock was set back: the real idle time is unknown.
    if (idleMs < 0 || idleMs >= limit) {
      this.lock('Locked because the app was not used for a while.');
    } else {
      this.timer = setTimeout(() => this.checkIdle(), limit - idleMs);
    }
  }

  async unlock(): Promise<void> {
    if (this.asking || !this.getState().locked) return;
    this.asking = true;
    try {
      const result = await this.deps.askForScreenLock();
      if (result === 'UNLOCKED') this.open();
      else if (result === 'REFUSED') this.update({ message: 'Not unlocked. Please try again.' });
      else {
        this.update({
          needsPassword: true,
          message:
            'This phone has no screen lock. Set one in the phone settings to open your records offline, or enter your password.',
        });
      }
    } catch {
      this.update({ message: 'Could not unlock. Please try again.' });
    } finally {
      this.asking = false;
    }
  }

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }
}
