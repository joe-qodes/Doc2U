import 'fake-indexeddb/auto';
import type { Note, NoteAddendum, SyncBatchRequest, SyncOperationResult } from '@doc2u/contracts';
import { SyncEngine, type SyncTransport } from '@doc2u/sync-core';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { NoteDb } from './note-db';
import { NoteStore, SignedNoteError, StaleDraftError } from './note-store';
import { Vault, WrongPinError, type VaultRecord } from './vault';

const consultationId = '44444444-4444-4444-8444-444444444444';
const noteId = '55555555-5555-4555-8555-555555555555';

let vault: Vault;
let record: VaultRecord;
let db: NoteDb;
let store: NoteStore;

beforeAll(async () => {
  ({ vault, record } = await Vault.create('123456'));
});

beforeEach(() => {
  db = new NoteDb(crypto.randomUUID());
  store = new NoteStore(db, vault);
});

const save = (body: string, basedOnRevision: number) =>
  store.saveDraft({ id: noteId, consultationId, body, basedOnRevision });

const serverNote = (body: string, version: number): Note => ({
  id: noteId,
  hospital_id: noteId,
  consultation_id: consultationId,
  author_id: noteId,
  status: 'DRAFT',
  body,
  version,
  updated_at: '2026-12-23T10:00:00.000Z',
  signed_at: null,
  addenda: [],
});
const changeOf = (note: Note) => ({ resource_type: 'NOTE' as const, note });
const change = (body: string, version: number) => changeOf(serverNote(body, version));

/** Everything in the database as text, with binary fields decoded. */
async function dumpDatabase(): Promise<string> {
  const rows = [...(await db.notes.toArray()), ...(await db.outbox.toArray())];
  const decoder = new TextDecoder();
  return JSON.stringify(rows, (_key, value: unknown) =>
    value instanceof ArrayBuffer || ArrayBuffer.isView(value)
      ? decoder.decode(value as ArrayBuffer)
      : value,
  );
}

const claimOne = async () => (await store.claimDispatchable(Date.now()))[0]!;
const status = async () => (await store.listSummaries())[0]?.sync;

describe('Vault', () => {
  it('rejects a wrong PIN and opens with the right one', async () => {
    const sealed = await vault.seal('note:1', 'fever');
    await expect(Vault.unlock('000000', record)).rejects.toBeInstanceOf(WrongPinError);
    expect(await (await Vault.unlock('123456', record)).open('note:1', sealed)).toBe('fever');
  });

  it('uses a new nonce each time and binds text to its record', async () => {
    const [a, b] = [await vault.seal('note:1', 'x'), await vault.seal('note:1', 'x')];
    expect(a.nonce).not.toEqual(b.nonce);
    await expect(vault.open('note:2', a)).rejects.toThrow();
  });
});

describe('NoteStore', () => {
  it('stores no readable clinical text', async () => {
    await save('malaria suspected', 0);
    const dump = await dumpDatabase();
    expect(dump).toContain(noteId);
    expect(dump).not.toContain('malaria');
    expect((await store.openNote(noteId))?.body).toBe('malaria suspected');
  });

  it('folds many offline edits into one operation with the latest text', async () => {
    let revision = 0;
    for (const body of ['a', 'ab', 'abc']) revision = await save(body, revision);
    expect(await status()).toBe('SAVED_ON_DEVICE');
    const claimed = await store.claimDispatchable(Date.now());
    expect(claimed).toHaveLength(1);
    expect(claimed[0]).toMatchObject({ base_version: 0, payload: { body: 'abc' } });
  });

  it('keeps an edit made while sending, and rebases it on the new version', async () => {
    const revision = await save('first', 0);
    const sent = await claimOne();
    expect(await status()).toBe('SYNCING');
    await save('second', revision);
    expect(sent.payload.body).toBe('first');
    await store.settle(sent, { outcome: 'APPLIED', operation_id: sent.operation_id, version: 1 });
    expect(await claimOne()).toMatchObject({ base_version: 1, payload: { body: 'second' } });
  });

  it('refuses a save based on text another tab already replaced', async () => {
    const revision = await save('tab one', 0);
    await save('tab one, more', revision);
    await expect(save('tab two', revision)).rejects.toBeInstanceOf(StaleDraftError);
    expect((await store.openNote(noteId))?.body).toBe('tab one, more');
  });

  it('keeps both versions on conflict, still saves typing, and merges on the seen version', async () => {
    const revision = await save('mine', 0);
    const sent = await claimOne();
    await store.settle(sent, {
      outcome: 'CONFLICT',
      operation_id: sent.operation_id,
      current: serverNote('theirs', 4),
    });
    const typed = await save('mine, more', revision);
    expect(await store.openNote(noteId)).toMatchObject({
      body: 'mine, more',
      conflict: { version: 4, body: 'theirs' },
    });
    expect(await store.claimDispatchable(Date.now())).toEqual([]);

    // A newer server copy arrives before the user finishes: the old view may not be merged.
    await store.applyChanges([change('theirs, newer', 5)], 'c');
    const merge = { id: noteId, consultationId, body: 'merged', basedOnRevision: typed };
    await expect(store.resolveConflict({ ...merge, seenVersion: 4 })).rejects.toBeInstanceOf(
      StaleDraftError,
    );
    await store.resolveConflict({ ...merge, seenVersion: 5 });
    expect(await claimOne()).toMatchObject({ base_version: 5, payload: { body: 'merged' } });
  });

  it('never lets a pull replace unsent text', async () => {
    await save('unsent', 0);
    await store.applyChanges([change('from server', 9)], 'c1');
    expect((await store.openNote(noteId))?.body).toBe('unsent');
    expect(await store.readCursor()).toBe('c1');
  });

  it('takes newer server copies and ignores older ones when nothing is unsent', async () => {
    await store.applyChanges([change('v2', 2)], 'c1');
    await store.applyChanges([change('v1', 1)], 'c2');
    expect((await store.openNote(noteId))?.body).toBe('v2');
    expect(await status()).toBe('SYNCED');
  });

  it('keeps rejected text on the device and sends it again after an edit', async () => {
    const revision = await save('text', 0);
    const sent = await claimOne();
    const rejected: SyncOperationResult = {
      outcome: 'REJECTED',
      operation_id: sent.operation_id,
      code: 'NOT_FOUND',
      message: 'Consultation not found',
    };
    await store.settle(sent, rejected);
    expect((await store.listSummaries())[0]).toMatchObject({
      sync: 'REJECTED',
      error: 'Consultation not found',
    });
    await save('text again', revision);
    const next = await claimOne();
    expect(next.operation_id).not.toBe(sent.operation_id);
    expect(await db.outbox.count()).toBe(1);
  });

  const signedNote = (body: string, version: number, addenda: NoteAddendum[] = []): Note => ({
    ...serverNote(body, version),
    status: 'SIGNED',
    signed_at: '2026-12-23T11:00:00.000Z',
    addenda,
  });
  const addendum = (id: string, body: string): NoteAddendum => ({
    id,
    author_id: noteId,
    body,
    created_at: '2026-12-23T12:00:00.000Z',
  });

  it('never edits a signed note', async () => {
    await store.applyServerNote(signedNote('final', 2));
    const { revision, signed } = (await store.openNote(noteId))!;
    expect(signed).toMatchObject({ addenda: [] });
    await expect(save('tampered', revision)).rejects.toBeInstanceOf(SignedNoteError);
    expect((await store.openNote(noteId))?.body).toBe('final');
    expect(await db.outbox.count()).toBe(0);
  });

  it('keeps offline text as an addendum when the note was signed elsewhere', async () => {
    const revision = await save('mine', 0);
    const sent = await claimOne();
    await store.settle(sent, {
      outcome: 'CONFLICT',
      operation_id: sent.operation_id,
      current: signedNote('signed text', 3),
    });
    const merge = { id: noteId, consultationId, body: 'merged', basedOnRevision: revision };
    await expect(store.resolveConflict({ ...merge, seenVersion: 3 })).rejects.toBeInstanceOf(
      SignedNoteError,
    );
    await store.acceptSignedCopy(noteId, 3);
    expect(await store.openNote(noteId)).toMatchObject({
      body: 'signed text',
      version: 3,
      signed: { addenda: [] },
      addendum: { text: 'mine' },
      conflict: null,
    });
    expect(await store.claimDispatchable(Date.now())).toEqual([]);
  });

  it('keeps an unsent addendum until the server has it, even if the reply was lost', async () => {
    await store.applyServerNote(signedNote('final', 2));
    const id = (await store.saveAddendumDraft(noteId, 'late result', null))!;
    await expect(store.saveAddendumDraft(noteId, 'other tab', null)).rejects.toBeInstanceOf(
      StaleDraftError,
    );

    const other = addendum(consultationId, 'from another device');
    await store.applyChanges([changeOf(signedNote('final', 3, [other]))], 'c1');
    expect((await store.openNote(noteId))?.addendum).toEqual({ id, text: 'late result' });

    const mine = addendum(id, 'late result');
    await store.applyChanges([changeOf(signedNote('final', 4, [other, mine]))], 'c2');
    expect(await store.openNote(noteId)).toMatchObject({
      addendum: null,
      signed: { addenda: [other, mine] },
    });
  });

  it('stores no readable addendum text', async () => {
    await store.applyServerNote(signedNote('final', 2, [addendum(noteId, 'malaria confirmed')]));
    await store.saveAddendumDraft(noteId, 'malaria treated', null);
    expect(await dumpDatabase()).toContain(noteId);
    expect(await dumpDatabase()).not.toContain('malaria');
  });

  it('reuses the operation_id when the reply is lost, even after another edit', async () => {
    const received: SyncBatchRequest[] = [];
    const transport: SyncTransport = {
      submit: async (batch) => {
        received.push(batch);
        if (received.length === 1) throw new TypeError('Failed to fetch');
        return {
          results: batch.operations.map((o) => ({
            outcome: 'APPLIED' as const,
            operation_id: o.operation_id,
            version: o.base_version + 1,
          })),
        };
      },
      pull: async () => ({ changes: [], next_cursor: 'c', has_more: false }),
      isResyncRequired: () => false,
    };
    const engine = new SyncEngine({ store, transport, runExclusive: (work) => work() });
    const revision = await save('one', 0);
    await expect(engine.sync()).rejects.toThrow();
    await save('two', revision);
    await store.retryNow();
    await engine.sync();

    const [lost, retry, followUp] = received.map((batch) => batch.operations[0]!);
    expect(retry).toEqual(lost);
    expect(followUp).toMatchObject({ base_version: 1, payload: { body: 'two' } });
    expect(await status()).toBe('SYNCED');
  });
});
