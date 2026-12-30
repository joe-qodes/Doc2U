import { describe, expect, it, vi } from 'vitest';
import {
  openEncryptedDatabase,
  type DatabaseConnection,
  type EncryptedDatabaseDependencies,
} from './open-encrypted-database';

const KEY = 'ab'.repeat(32);

function setup(options: { cipher?: string; storedKey?: string | null; readable?: boolean } = {}) {
  const { cipher = '4.6.1', storedKey = KEY, readable = true } = options;
  const log: string[] = [];
  const connection: DatabaseConnection = {
    execAsync: async (sql) => void log.push(sql),
    getFirstAsync: async <T>(sql: string) => {
      log.push(sql);
      if (sql === 'PRAGMA cipher_version') return { cipher_version: cipher } as T;
      if (!readable) throw new Error('file is not a database');
      return null;
    },
    closeAsync: async () => void log.push('close'),
  };
  const deps: EncryptedDatabaseDependencies<DatabaseConnection> = {
    openConnection: async () => connection,
    readKey: async () => storedKey,
    saveKey: vi.fn(async () => void log.push('save key')),
    randomBytes: (length) => new Uint8Array(length).fill(0xab),
  };
  return { log, deps, connection };
}

describe('openEncryptedDatabase', () => {
  it('sets the key before any other statement', async () => {
    const { log, deps, connection } = setup();
    expect(await openEncryptedDatabase(deps)).toBe(connection);
    expect(log[0]).toBe(`PRAGMA key = "x'${KEY}'"`);
    expect(deps.saveKey).not.toHaveBeenCalled();
  });

  it('stores a new 256-bit key before using it', async () => {
    const { log, deps } = setup({ storedKey: null });
    await openEncryptedDatabase(deps);
    expect(deps.saveKey).toHaveBeenCalledWith(KEY);
    expect(log.indexOf('save key')).toBeLessThan(log.findIndex((s) => s.startsWith('PRAGMA key')));
  });

  it.each([
    ['SQLCipher is missing', { cipher: '' }, 'CIPHER_MISSING'],
    ['the key does not fit', { readable: false }, 'WRONG_KEY'],
    ['the stored key is malformed', { storedKey: "'; --" }, 'WRONG_KEY'],
  ])('refuses and closes the database when %s', async (_label, options, reason) => {
    const { log, deps } = setup(options);
    await expect(openEncryptedDatabase(deps)).rejects.toMatchObject({ reason });
    expect(log.at(-1)).toBe('close');
  });
});
