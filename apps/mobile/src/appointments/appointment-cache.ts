import type { Appointment } from '@doc2u/contracts';
import { readMeta, writeMeta, type LocalStore } from '../storage/local-store';

/** Nothing stays on a phone longer than this without a new sync (Build Plan p. 10). */
export const MAX_CACHE_AGE_MS = 7 * 24 * 60 * 60_000;

export interface CachedAppointments {
  appointments: Appointment[];
  syncedAtMs: number;
}

export class AppointmentCache {
  constructor(private readonly store: LocalStore) {}

  /** Null when nothing was synced yet, or too long ago to keep. */
  read(nowMs: number): Promise<CachedAppointments | null> {
    return this.store.write(async (db) => {
      const syncedAt = await readMeta(db, 'appointmentsSyncedAt');
      if (syncedAt === null) return null;
      if (nowMs - Number(syncedAt) > MAX_CACHE_AGE_MS) {
        await db.runAsync('DELETE FROM appointments', []);
        await db.runAsync('DELETE FROM meta WHERE key = ?', ['appointmentsSyncedAt']);
        return null;
      }
      const appointments = await db.getAllAsync<Appointment>(
        'SELECT id, status, version, start_at FROM appointments ORDER BY start_at DESC',
        [],
      );
      return { appointments, syncedAtMs: Number(syncedAt) };
    });
  }

  /** Replaces the list, so an appointment the server no longer returns disappears here too. */
  replace(appointments: readonly Appointment[], syncedAtMs: number): Promise<void> {
    return this.store.write(async (db) => {
      await db.runAsync('DELETE FROM appointments', []);
      for (const a of appointments) {
        await db.runAsync(
          'INSERT INTO appointments (id, status, version, start_at) VALUES (?, ?, ?, ?)',
          [a.id, a.status, a.version, a.start_at],
        );
      }
      await writeMeta(db, 'appointmentsSyncedAt', String(syncedAtMs));
    });
  }
}
