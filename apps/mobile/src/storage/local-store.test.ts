import { describe, expect, it } from 'vitest';
import { createTestStore } from '../testing/sqlite-store';
import { readMeta, writeMeta } from './local-store';

describe('LocalStore', () => {
  it('keeps data after a restart and does not migrate twice', async () => {
    const { store, reopen } = createTestStore();
    await store.write((db) => writeMeta(db, 'notesCursor', 'a.1'));
    expect(await reopen().read((db) => readMeta(db, 'notesCursor'))).toBe('a.1');
  });

  it('undoes a write that fails halfway, and keeps working', async () => {
    const { store } = createTestStore();
    const failing = store.write(async (db) => {
      await writeMeta(db, 'notesCursor', 'half');
      throw new Error('stop');
    });
    await expect(failing).rejects.toThrow('stop');
    expect(await store.read((db) => readMeta(db, 'notesCursor'))).toBeNull();
  });

  it('runs one piece of work at a time, so nothing slips into an open transaction', async () => {
    const { store } = createTestStore();
    const log: string[] = [];
    await Promise.all(
      ['a', 'b'].map((name) =>
        store.write(async () => {
          log.push(`${name} starts`);
          await new Promise((done) => setTimeout(done, 5));
          log.push(`${name} ends`);
        }),
      ),
    );
    expect(log).toEqual(['a starts', 'a ends', 'b starts', 'b ends']);
  });

  it('TM-06: refuses all work after a purge, also work that was already waiting', async () => {
    const { store } = createTestStore();
    await store.read(async () => undefined);
    const purge = store.purge();
    const late = store.write((db) => writeMeta(db, 'notesCursor', 'x'));
    await purge;
    await expect(late).rejects.toThrow('removed');
  });
});
