import { ApiError, Doc2UApiClient } from '@doc2u/api-client';
import type { SyncTransport } from '@doc2u/sync-core';
import { randomUUID } from 'expo-crypto';
import * as SecureStore from 'expo-secure-store';
import { AppointmentCache } from './appointments/appointment-cache';
import { AppointmentsModel } from './appointments/appointments-model';
import { NotesModel } from './notes/notes-model';
import { SqlNoteStore } from './notes/sql-note-store';
import { AppLock } from './session/app-lock';
import { askForScreenLock } from './session/screen-lock';
import { SessionManager } from './session/session-manager';
import { deleteLocalDatabase, getLocalDatabase } from './storage/local-database';
import { LocalStore } from './storage/local-store';

// The only place that picks concrete classes. Everything else receives its dependencies.

const API_BASE_URL = process.env.EXPO_PUBLIC_API_BASE_URL ?? 'http://10.0.2.2:3000/api/v1';
const SESSION_KEY = 'doc2u.session';

const newStore = () => new LocalStore(getLocalDatabase, deleteLocalDatabase);
let store = newStore();

const api = new Doc2UApiClient({
  baseUrl: API_BASE_URL,
  getAuthHeaders: () => session.authHeaders(),
  fetchImpl: async (input, init) => {
    // Android keeps replies in a readable file cache otherwise, outside the encrypted database.
    const headers = { ...(init?.headers as Record<string, string>), 'Cache-Control': 'no-store' };
    const response = await fetch(input, { ...init, headers });
    if (response.status === 401) await session.expire(headers);
    return response;
  },
});

export const appLock = new AppLock({ askForScreenLock });

export const session: SessionManager = new SessionManager({
  secrets: {
    read: () => SecureStore.getItemAsync(SESSION_KEY),
    save: (value) =>
      SecureStore.setItemAsync(SESSION_KEY, value, {
        keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY,
      }),
    remove: () => SecureStore.deleteItemAsync(SESSION_KEY),
  },
  signIn: async (email, password, code) => {
    const signedIn = await api.signIn(email, password, 'ANDROID', code);
    appLock.open(); // The password was just checked.
    return signedIn;
  },
  revoke: () => api.signOut(),
  purgeLocalData: async () => {
    await store.purge();
    store = newStore();
  },
});

export const createAppointmentsModel = () =>
  new AppointmentsModel({
    cache: new AppointmentCache(store),
    fetchAppointments: () => api.listAppointments(),
  });

/** Also works while locked. */
export const countUnsentNotes = () => new SqlNoteStore(store, randomUUID).countUnsent();

export const createNotesModel = () =>
  new NotesModel({
    store: new SqlNoteStore(store, randomUUID),
    transport: syncTransport,
    newId: randomUUID,
    online: {
      // Africa/Accra is UTC, so the UTC date is today's date in the hospital.
      listQueue: () => api.listQueue(new Date().toISOString().slice(0, 10)),
      openConsultation: async (appointmentId) =>
        (await api.createConsultation({ appointment_id: appointmentId })).id,
    },
  });

const syncTransport: SyncTransport = {
  submit: (batch) => api.submitSyncOperations(batch),
  pull: (cursor) => api.getSyncChanges(cursor),
  isResyncRequired: (error) => error instanceof ApiError && error.status === 410,
};
