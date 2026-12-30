import { Doc2UApiClient } from '@doc2u/api-client';
import { API_BASE_URL, devActor, devAuthHeaders } from '../../dev-session';
import { NoteDb } from './note-db';
import { createNoteSigning } from './note-signing';
import { NotesWorkspace } from './notes-workspace';
import { createSyncTransport } from './sync-transport';

// The only place that picks concrete classes. Everything else receives its dependencies.

// One database per account, so switching user never shows someone else's notes.
const databaseName = `doc2u-${devActor.hospitalId}-${devActor.userId}`;

const api = new Doc2UApiClient({ baseUrl: API_BASE_URL, getAuthHeaders: devAuthHeaders });

export const notesWorkspace = new NotesWorkspace({
  db: new NoteDb(databaseName),
  transport: createSyncTransport(api),
  signing: createNoteSigning(api),
  // Web Locks span tabs, so two tabs never sync the same outbox at once.
  runExclusive: async (work) => navigator.locks.request(`sync-${databaseName}`, work),
});
