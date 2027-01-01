import { DatabaseSync } from 'node:sqlite';
import { LocalStore, type SqlConnection } from '../storage/local-store';

/** The same SQL on Node's SQLite, so the queries themselves are tested. Not encrypted. */
export function connect(database: DatabaseSync): SqlConnection {
  return {
    execAsync: async (sql) => database.exec(sql),
    runAsync: async (sql, params) => database.prepare(sql).run(...params),
    getAllAsync: async <T>(sql: string, params: (string | number | null)[]) =>
      database.prepare(sql).all(...params) as T[],
    getFirstAsync: async <T>(sql: string, params: (string | number | null)[]) =>
      (database.prepare(sql).get(...params) as T | undefined) ?? null,
    withTransactionAsync: async (work) => {
      database.exec('BEGIN');
      try {
        await work();
        database.exec('COMMIT');
      } catch (error) {
        database.exec('ROLLBACK');
        throw error;
      }
    },
  };
}

/** `reopen` starts another store on the same data, like the app after a restart. */
export function createTestStore() {
  const database = new DatabaseSync(':memory:');
  const open = () =>
    new LocalStore(
      async () => connect(database),
      async () => database.close(),
    );
  return { database, store: open(), reopen: open };
}
