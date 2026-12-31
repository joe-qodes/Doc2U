import { getRandomBytes } from 'expo-crypto';
import * as SecureStore from 'expo-secure-store';
import { deleteDatabaseAsync, openDatabaseAsync, type SQLiteDatabase } from 'expo-sqlite';
import { openEncryptedDatabase } from './open-encrypted-database';

const DATABASE_NAME = 'doc2u.db';
const KEY_NAME = 'doc2u.database-key';

let opening: Promise<SQLiteDatabase> | null = null;

/** One shared connection. A second one would not have the key applied. */
export function getLocalDatabase(): Promise<SQLiteDatabase> {
  opening ??= openEncryptedDatabase({
    openConnection: () => openDatabaseAsync(DATABASE_NAME),
    readKey: () => SecureStore.getItemAsync(KEY_NAME),
    saveKey: (key) =>
      SecureStore.setItemAsync(KEY_NAME, key, {
        keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY,
      }),
    randomBytes: getRandomBytes,
  }).catch((error: unknown) => {
    opening = null; // Allow a retry.
    throw error;
  });
  return opening;
}

/** Removes the database, then its key, so an interrupted run never leaves data without a key. */
export async function deleteLocalDatabase(): Promise<void> {
  const connection = await opening?.catch(() => null);
  opening = null;
  await connection?.closeAsync();
  try {
    await deleteDatabaseAsync(DATABASE_NAME);
  } catch (error) {
    // Fine when it was never created. Otherwise keep the key and let the caller try again.
    if (connection) throw error;
  }
  await SecureStore.deleteItemAsync(KEY_NAME);
}
