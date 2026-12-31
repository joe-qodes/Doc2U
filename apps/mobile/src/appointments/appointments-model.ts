import type { Appointment } from '@doc2u/contracts';
import { StateHolder } from '../state-holder';
import type { AppointmentCache } from './appointment-cache';

export interface AppointmentsState {
  /** Null until the phone's own copy was read, or when there is none. */
  appointments: Appointment[] | null;
  syncedAtMs: number | null;
  loading: boolean;
  /** Whether the last attempt reached the server. Null before the first attempt. */
  connected: boolean | null;
  /** How long the phone's own copy took to appear (QA-01). */
  openedInMs: number | null;
  message: string | null;
}

export interface AppointmentsDependencies {
  cache: AppointmentCache;
  fetchAppointments(): Promise<Appointment[]>;
  now?: () => number;
}

/** Shows the phone's copy first, then asks the server. A failed request never hides the copy. */
export class AppointmentsModel extends StateHolder<AppointmentsState> {
  private readonly now: () => number;
  private refreshing: Promise<void> | null = null;

  constructor(private readonly deps: AppointmentsDependencies) {
    super({
      appointments: null,
      syncedAtMs: null,
      loading: true,
      connected: null,
      openedInMs: null,
      message: null,
    });
    this.now = deps.now ?? Date.now;
  }

  async open(): Promise<void> {
    const startedAt = this.now();
    try {
      const cached = await this.deps.cache.read(startedAt);
      if (cached) this.update({ ...cached, openedInMs: this.now() - startedAt });
    } catch {
      this.update({ message: 'Could not read the appointments on this phone.' });
    }
    await this.refresh();
  }

  refresh(): Promise<void> {
    this.refreshing ??= this.load().finally(() => {
      this.refreshing = null;
    });
    return this.refreshing;
  }

  private async load(): Promise<void> {
    this.update({ loading: true });
    let appointments: Appointment[];
    try {
      appointments = await this.deps.fetchAppointments();
    } catch {
      this.update({ loading: false, connected: false });
      return;
    }
    const syncedAtMs = this.now();
    this.update({ appointments, syncedAtMs, loading: false, connected: true, message: null });
    try {
      await this.deps.cache.replace(appointments, syncedAtMs);
    } catch {
      this.update({ message: 'Could not keep a copy on this phone for offline use.' });
    }
  }
}
