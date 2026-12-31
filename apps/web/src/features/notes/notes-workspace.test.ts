import 'fake-indexeddb/auto';
import type { SyncTransport } from '@doc2u/sync-core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { NoteDb } from './note-db';
import { NotesWorkspace } from './notes-workspace';

const PIN = '123456';
const offline: SyncTransport = {
  submit: () => Promise.reject(new TypeError('Failed to fetch')),
  pull: () => Promise.reject(new TypeError('Failed to fetch')),
  isResyncRequired: () => false,
};

let workspace: NotesWorkspace;

async function open(autoLockMs: number): Promise<void> {
  workspace = new NotesWorkspace({
    db: new NoteDb(crypto.randomUUID()),
    transport: offline,
    runExclusive: (work) => work(),
    signing: { sign: vi.fn(), addAddendum: vi.fn() },
    autoLockMs,
  });
  await workspace.start();
  await workspace.createPin(PIN);
  expect(workspace.getState().phase).toBe('UNLOCKED');
}

afterEach(() => workspace.signOut());

describe('auto-lock', () => {
  it('saves the text and locks after inactivity', async () => {
    await open(400);
    await workspace.createNote(crypto.randomUUID());
    workspace.edit('typed just before leaving');
    await vi.waitFor(() => expect(workspace.getState().phase).toBe('LOCKED'), 3_000);
    expect(workspace.getState()).toMatchObject({ editor: null, notes: [] });

    await workspace.unlock(PIN);
    await vi.waitFor(() => expect(workspace.getState().notes).toHaveLength(1));
    await workspace.openNote(workspace.getState().notes[0]!.id);
    expect(workspace.getState().editor?.text).toBe('typed just before leaving');
  });

  it('stays open while the user is active', async () => {
    await open(600);
    for (let i = 0; i < 6; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 200));
      workspace.noteActivity();
    }
    expect(workspace.getState().phase).toBe('UNLOCKED');
  });
});

describe('sign-out', () => {
  it('counts unsent notes, even while locked, and then deletes everything', async () => {
    await open(60_000);
    await workspace.createNote(crypto.randomUUID());
    workspace.edit('unsent');
    await workspace.lock();
    expect(await workspace.countUnsent()).toBe(1);
    await workspace.signOut();
    expect(workspace.getState()).toMatchObject({ phase: 'CLOSED', notes: [], editor: null });
  });
});
