import { randomUUID } from 'node:crypto';
import type { Note, SyncBatchRequest, SyncOperationResult } from '@doc2u/contracts';
import type { SyncTransport } from '@doc2u/sync-core';
import { afterEach, describe, expect, it } from 'vitest';
import { createTestStore } from '../testing/sqlite-store';
import { NotesModel } from './notes-model';
import { SqlNoteStore } from './sql-note-store';

const consultationId = '44444444-4444-4444-8444-444444444444';
const appointmentId = '33333333-3333-4333-8333-333333333333';

/** The server's rules for drafts, in short: a stale base version is a conflict. */
class FakeServer implements SyncTransport {
  readonly notes = new Map<string, Note>();
  readonly applied = new Map<string, SyncOperationResult>();
  offline = false;
  loseNextReply = false;
  private log: string[] = [];

  async submit({ operations }: SyncBatchRequest) {
    if (this.offline) throw new Error('offline');
    const results = operations.map((op): SyncOperationResult => {
      const earlier = this.applied.get(op.operation_id);
      if (earlier) return earlier;
      const current = this.notes.get(op.resource_id);
      if (current && current.version !== op.base_version) {
        return { outcome: 'CONFLICT', operation_id: op.operation_id, current };
      }
      const version = op.base_version + 1;
      this.put(op.resource_id, String(op.payload.body), version);
      const result = { outcome: 'APPLIED' as const, operation_id: op.operation_id, version };
      this.applied.set(op.operation_id, result);
      return result;
    });
    if (this.loseNextReply) {
      this.loseNextReply = false;
      throw new Error('reply lost');
    }
    return { results };
  }

  async pull(cursor: string | null) {
    if (this.offline) throw new Error('offline');
    const ids = [...new Set(this.log.slice(Number(cursor ?? 0)))];
    return {
      changes: ids.map((id) => ({ resource_type: 'NOTE' as const, note: this.notes.get(id)! })),
      next_cursor: String(this.log.length),
      has_more: false,
    };
  }

  isResyncRequired = () => false;

  put(id: string, body: string, version: number, signed = false) {
    this.notes.set(id, {
      id,
      hospital_id: consultationId,
      consultation_id: consultationId,
      author_id: consultationId,
      status: signed ? 'SIGNED' : 'DRAFT',
      body,
      version,
      updated_at: '2026-12-31T08:00:00.000Z',
      signed_at: signed ? '2026-12-31T08:00:00.000Z' : null,
      addenda: [],
    });
    this.log.push(id);
  }
}

const running: NotesModel[] = [];
afterEach(async () => {
  await Promise.all(running.splice(0).map((model) => model.stop()));
});

async function startPhone(server: FakeServer, store = createTestStore().store) {
  const notes = new SqlNoteStore(store, randomUUID);
  const model = new NotesModel({
    store: notes,
    transport: server,
    newId: randomUUID,
    online: {
      listQueue: async () => {
        if (server.offline) throw new Error('offline');
        return [];
      },
      openConsultation: async () => {
        if (server.offline) throw new Error('offline');
        return consultationId;
      },
    },
  });
  running.push(model);
  await model.start();
  const type = async (text: string) => {
    model.edit(text);
    await model.flush();
  };
  const syncOf = (id: string) => model.getState().notes.find((n) => n.id === id)?.sync;
  return { model, notes, type, syncOf };
}

async function writeNote(phone: Awaited<ReturnType<typeof startPhone>>, text: string) {
  await phone.model.writeNoteFor(appointmentId);
  await phone.type(text);
  return phone.model.getState().editor!.noteId;
}

describe('notes on the phone', () => {
  it('QA-05: saves offline within 1 s, survives a restart, and syncs once', async () => {
    const server = new FakeServer();
    const { store, reopen } = createTestStore();
    const phone = await startPhone(server, store);
    await phone.model.writeNoteFor(appointmentId);
    server.offline = true;

    const typedAt = performance.now();
    phone.model.edit('fever for two days');
    await expect.poll(() => phone.model.getState().editor?.save, { interval: 10 }).toBe('SAVED');
    expect(performance.now() - typedAt).toBeLessThan(1_000);
    const id = phone.model.getState().editor!.noteId;
    expect(phone.syncOf(id)).toBe('SAVED_ON_DEVICE');
    expect(await phone.model.countUnsent()).toBe(1);
    await phone.model.stop();

    const restarted = await startPhone(server, reopen());
    await restarted.model.openNote(id);
    expect(restarted.model.getState().editor?.text).toBe('fever for two days');
    server.offline = false;
    server.loseNextReply = true;
    await restarted.model.syncNow();
    await restarted.model.syncNow();
    expect(restarted.syncOf(id)).toBe('SYNCED');
    expect(server.applied.size).toBe(1);
    expect(server.notes.get(id)).toMatchObject({ body: 'fever for two days', version: 1 });
  });

  it('QA-03: two phones editing offline give 50 conflicts and 0 silent overwrites', async () => {
    const server = new FakeServer();
    const [a, b] = [await startPhone(server), await startPhone(server)];
    let conflicts = 0;
    let overwrites = 0;
    for (let run = 0; run < 50; run += 1) {
      const id = await writeNote(a, `start ${run}`);
      await a.model.syncNow();
      await b.model.syncNow();
      await b.model.openNote(id);
      await a.type(`phone A ${run}`);
      await b.type(`phone B ${run}`);
      await a.model.syncNow();
      await b.model.syncNow();
      const { editor } = b.model.getState();
      if (editor?.conflict?.body === `phone A ${run}` && editor.text === `phone B ${run}`) {
        conflicts += 1;
      }
      if (server.notes.get(id)?.body !== `phone A ${run}`) overwrites += 1;
    }
    expect({ conflicts, overwrites }).toEqual({ conflicts: 50, overwrites: 0 });
  });

  it('sends the merged text once the user combined both versions', async () => {
    const server = new FakeServer();
    const phone = await startPhone(server);
    const id = await writeNote(phone, 'mine');
    await phone.model.syncNow();
    server.put(id, 'theirs', 2);
    await phone.type('mine, longer');
    await phone.model.syncNow();
    expect(phone.syncOf(id)).toBe('CONFLICT');
    await phone.model.resolveConflict('both');
    await phone.model.syncNow();
    expect(phone.syncOf(id)).toBe('SYNCED');
    expect(server.notes.get(id)).toMatchObject({ body: 'both', version: 3 });
  });

  it('refuses a merge that did not see the newest server version', async () => {
    const server = new FakeServer();
    const phone = await startPhone(server);
    const id = await writeNote(phone, 'mine');
    await phone.model.syncNow();
    server.put(id, 'theirs', 2);
    await phone.type('mine, longer');
    await phone.model.syncNow();
    server.put(id, 'theirs, longer', 3);
    await phone.notes.applyChanges([{ resource_type: 'NOTE', note: server.notes.get(id)! }], '9');
    await phone.model.resolveConflict('both');
    expect(phone.model.getState().editor).toMatchObject({
      text: 'mine, longer',
      conflict: { version: 3, body: 'theirs, longer' },
    });
    expect(phone.model.getState().message).toContain('changed again');
    expect(server.notes.get(id)?.body).toBe('theirs, longer');
  });

  it('keeps both texts when a newer copy arrives while the user is typing', async () => {
    const server = new FakeServer();
    const phone = await startPhone(server);
    const id = await writeNote(phone, 'first');
    await phone.model.syncNow();
    phone.model.edit('first and more'); // Not saved yet.
    server.put(id, 'from the laptop', 2);
    await phone.notes.applyChanges([{ resource_type: 'NOTE', note: server.notes.get(id)! }], '9');
    await phone.model.flush();
    expect(phone.model.getState().editor).toMatchObject({
      text: 'first and more',
      conflict: { version: 2, body: 'from the laptop' },
    });
  });

  it('keeps the own text beside a copy signed elsewhere until the user lets it go', async () => {
    const server = new FakeServer();
    const phone = await startPhone(server);
    const id = await writeNote(phone, 'draft');
    await phone.model.syncNow();
    server.put(id, 'signed text', 2, true);
    await phone.type('draft, longer');
    await phone.model.syncNow();
    expect(phone.model.getState().editor).toMatchObject({
      text: 'draft, longer',
      conflict: { body: 'signed text', version: 2 },
    });
    await phone.model.acceptSignedCopy();
    expect(phone.model.getState().editor).toMatchObject({ text: 'signed text', conflict: null });
    phone.model.edit('changed');
    expect(phone.model.getState().editor?.text).toBe('signed text');
    expect(phone.syncOf(id)).toBe('SYNCED');
  });

  it('explains that a new note needs a connection to open the consultation', async () => {
    const server = new FakeServer();
    server.offline = true;
    const phone = await startPhone(server);
    await phone.model.writeNoteFor(appointmentId);
    expect(phone.model.getState().editor).toBeNull();
    expect(phone.model.getState().message).toContain('Check the connection');
  });
});
