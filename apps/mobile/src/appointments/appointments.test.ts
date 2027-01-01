import type { Appointment } from '@doc2u/contracts';
import { describe, expect, it } from 'vitest';
import { createTestStore } from '../testing/sqlite-store';
import { AppointmentCache, MAX_CACHE_AGE_MS } from './appointment-cache';
import { AppointmentsModel } from './appointments-model';

const appointment = (id: string, start_at: string): Appointment => ({
  id,
  status: 'BOOKED',
  version: 1,
  start_at,
});
const later = appointment('b', '2027-01-05T09:00:00.000Z');
const sooner = appointment('a', '2027-01-04T09:00:00.000Z');
const offline = async (): Promise<Appointment[]> => {
  throw new Error('offline');
};

describe('offline appointments', () => {
  it('QA-01: shows the copy and its sync time after a restart without a network', async () => {
    const { store, reopen } = createTestStore();
    const online = new AppointmentsModel({
      cache: new AppointmentCache(store),
      fetchAppointments: async () => [later, sooner],
      now: () => 1_000,
    });
    await online.open();
    const restarted = new AppointmentsModel({
      cache: new AppointmentCache(reopen()),
      fetchAppointments: offline,
      now: () => 5_000,
    });
    await restarted.open();
    expect(restarted.getState()).toMatchObject({
      appointments: [later, sooner],
      syncedAtMs: 1_000,
      connected: false,
      loading: false,
    });
  });

  it('shows the copy while the server is still slow to answer', async () => {
    const { store } = createTestStore();
    const cache = new AppointmentCache(store);
    await cache.replace([sooner], Date.now());
    let answer!: (list: Appointment[]) => void;
    const model = new AppointmentsModel({
      cache,
      fetchAppointments: () => new Promise((done) => (answer = done)),
    });
    const opened = model.open();
    await expect.poll(() => model.getState().appointments).toEqual([sooner]);
    await expect.poll(() => answer).toBeDefined();
    answer([later]);
    await opened;
    expect(model.getState().appointments).toEqual([later]);
    expect((await cache.read(Date.now()))?.appointments).toEqual([later]);
  });

  it('removes a copy that was not synced for 7 days', async () => {
    const { store } = createTestStore();
    const cache = new AppointmentCache(store);
    await cache.replace([sooner], 0);
    expect(await cache.read(MAX_CACHE_AGE_MS)).not.toBeNull();
    expect(await cache.read(MAX_CACHE_AGE_MS + 1)).toBeNull();
    expect(await store.read((db) => db.getAllAsync('SELECT * FROM appointments', []))).toEqual([]);
  });
});
