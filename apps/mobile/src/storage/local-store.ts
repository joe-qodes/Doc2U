export type SqlValue = string | number | null;

/** The parts of an expo-sqlite connection the repositories need. */
export interface SqlConnection {
  execAsync(sql: string): Promise<void>;
  runAsync(sql: string, params: SqlValue[]): Promise<unknown>;
  getAllAsync<T>(sql: string, params: SqlValue[]): Promise<T[]>;
  getFirstAsync<T>(sql: string, params: SqlValue[]): Promise<T | null>;
  withTransactionAsync(work: () => Promise<void>): Promise<void>;
}

/** Each entry takes the database one version up. Never edit one that was released. */
const MIGRATIONS = [
  `CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
   CREATE TABLE appointments (
     id TEXT PRIMARY KEY, status TEXT NOT NULL, version INTEGER NOT NULL, start_at TEXT NOT NULL);
   CREATE TABLE notes (
     id TEXT PRIMARY KEY, consultation_id TEXT NOT NULL, body TEXT NOT NULL,
     version INTEGER NOT NULL, revision INTEGER NOT NULL, updated_at_ms INTEGER NOT NULL,
     signed_at TEXT, addenda TEXT NOT NULL, conflict TEXT);
   CREATE TABLE outbox (
     operation_id TEXT PRIMARY KEY, resource_type TEXT NOT NULL, resource_id TEXT NOT NULL,
     base_version INTEGER NOT NULL, payload TEXT NOT NULL, status TEXT NOT NULL,
     attempts INTEGER NOT NULL, created_at_ms INTEGER NOT NULL,
     next_retry_at_ms INTEGER NOT NULL, error TEXT);
   CREATE INDEX outbox_by_resource ON outbox(resource_id);`,
];

/**
 * One queue for the single encrypted connection. Anything that ran beside an open transaction
 * would become part of it, and a second connection would not have the key.
 */
export class LocalStore {
  private tail: Promise<unknown> = Promise.resolve();
  private ready: Promise<SqlConnection> | null = null;
  private purged = false;

  constructor(
    private readonly open: () => Promise<SqlConnection>,
    private readonly destroy: () => Promise<void>,
  ) {}

  read<T>(work: (db: SqlConnection) => Promise<T>): Promise<T> {
    return this.enqueue(async () => work(await this.connect()));
  }

  /** All of `work` is saved, or none of it. */
  write<T>(work: (db: SqlConnection) => Promise<T>): Promise<T> {
    return this.enqueue(async () => {
      const db = await this.connect();
      let result!: T;
      await db.withTransactionAsync(async () => {
        result = await work(db);
      });
      return result;
    });
  }

  /**
   * Deletes the database and its key. This store refuses all work from then on, so a sync that
   * is still waiting for the server cannot put patient data back. Can be repeated if it fails.
   */
  purge(): Promise<void> {
    this.purged = true;
    return this.enqueue(async () => {
      this.ready = null;
      await this.destroy();
    });
  }

  private enqueue<T>(work: () => Promise<T>): Promise<T> {
    const result = this.tail.then(work);
    this.tail = result.catch(() => undefined);
    return result;
  }

  private async connect(): Promise<SqlConnection> {
    if (this.purged) throw new Error('The data on this phone was removed');
    this.ready ??= this.open()
      .then(async (db) => {
        await migrate(db);
        return db;
      })
      .catch((error: unknown) => {
        this.ready = null; // Allow a retry.
        throw error;
      });
    return this.ready;
  }
}

async function migrate(db: SqlConnection): Promise<void> {
  const row = await db.getFirstAsync<{ user_version: number }>('PRAGMA user_version', []);
  for (let version = row?.user_version ?? 0; version < MIGRATIONS.length; version += 1) {
    await db.withTransactionAsync(async () => {
      await db.execAsync(MIGRATIONS[version]!);
      await db.execAsync(`PRAGMA user_version = ${version + 1}`);
    });
  }
}

type MetaKey = 'appointmentsSyncedAt' | 'notesCursor' | 'notesSyncedAt';

export async function readMeta(db: SqlConnection, key: MetaKey): Promise<string | null> {
  const row = await db.getFirstAsync<{ value: string }>('SELECT value FROM meta WHERE key = ?', [
    key,
  ]);
  return row?.value ?? null;
}

export async function writeMeta(db: SqlConnection, key: MetaKey, value: string): Promise<void> {
  await db.runAsync('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)', [key, value]);
}
