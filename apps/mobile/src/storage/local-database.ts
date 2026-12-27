import { getRandomBytes } from 'expo-crypto';
import * as SecureStore from 'expo-secure-store';
import { openDatabaseAsync, type SQLiteDatabase } from 'expo-sqlite';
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
