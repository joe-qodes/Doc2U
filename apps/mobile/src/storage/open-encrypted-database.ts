/** The parts of an expo-sqlite connection this file needs. */
export interface DatabaseConnection {
  execAsync(sql: string): Promise<void>;
  getFirstAsync<T>(sql: string): Promise<T | null>;
  closeAsync(): Promise<void>;
}

export interface EncryptedDatabaseDependencies<T extends DatabaseConnection> {
  openConnection(): Promise<T>;
  readKey(): Promise<string | null>;
  saveKey(key: string): Promise<void>;
  randomBytes(length: number): Uint8Array;
}

export class EncryptedStorageError extends Error {
  constructor(readonly reason: 'CIPHER_MISSING' | 'WRONG_KEY') {
    super(
      reason === 'CIPHER_MISSING'
        ? 'This build has no SQLCipher, so patient data would not be encrypted'
        : 'The local database could not be opened with the stored key',
    );
    this.name = 'EncryptedStorageError';
  }
}

/**
 * Opens the local database, or refuses. Without SQLCipher, `PRAGMA key` does nothing and
 * reports no error, so the cipher is checked before anything can be written (Build Plan p. 10).
 */
export async function openEncryptedDatabase<T extends DatabaseConnection>(
  deps: EncryptedDatabaseDependencies<T>,
): Promise<T> {
  const connection = await deps.openConnection();
  try {
    const key = await loadOrCreateKey(deps);
    await connection.execAsync(`PRAGMA key = "x'${key}'"`);

    const cipher = await connection.getFirstAsync<{ cipher_version: string }>(
      'PRAGMA cipher_version',
    );
    if (!cipher?.cipher_version) throw new EncryptedStorageError('CIPHER_MISSING');

    try {
      // SQLCipher only notices a wrong key on the first real read.
      await connection.getFirstAsync('SELECT count(*) FROM sqlite_master');
    } catch {
      throw new EncryptedStorageError('WRONG_KEY');
    }
    return connection;
  } catch (error) {
    await connection.closeAsync();
    throw error;
  }
}

async function loadOrCreateKey(
  deps: Pick<
    EncryptedDatabaseDependencies<DatabaseConnection>,
    'readKey' | 'saveKey' | 'randomBytes'
  >,
): Promise<string> {
  const stored = await deps.readKey();
  if (stored !== null) {
    if (!/^[0-9a-f]{64}$/.test(stored)) throw new EncryptedStorageError('WRONG_KEY');
    return stored;
  }
  const key = Array.from(deps.randomBytes(32), (b) => b.toString(16).padStart(2, '0')).join('');
  await deps.saveKey(key); // Saved before first use, so a crash cannot leave data without a key.
  return key;
}
