import { AsyncLocalStorage } from 'node:async_hooks';
import { sql } from 'drizzle-orm';
import type { AuthActor } from '../common/auth-context';
import { type Tx, withTenant } from './database';
import { type TenantTransaction, TenantTransactions } from './tenant-transactions';

class PgTenantTransaction implements TenantTransaction {
  constructor(
    readonly hospitalId: string,
    readonly db: Tx,
  ) {}
}

const current = new AsyncLocalStorage<PgTenantTransaction>();

/** The database transaction behind `tx`. Row level security already limits it to the hospital. */
export function dbOf(tx: TenantTransaction): Tx {
  if (tx instanceof PgTenantTransaction) return tx.db;
  throw new Error('PostgreSQL repositories need a PostgreSQL transaction');
}

/**
 * Joins the hospital transaction that is already open, or opens one. Without joining, a write
 * holding the hospital lock would ask the pool for a second connection, and could wait forever
 * when the writes queued behind it hold all the others.
 */
export function inTenant<T>(hospitalId: string, work: (db: Tx) => Promise<T>): Promise<T> {
  const open = current.getStore();
  return open?.hospitalId === hospitalId ? work(open.db) : withTenant(hospitalId, work);
}

export class PgTenantTransactions extends TenantTransactions {
  run<T>(actor: AuthActor, work: (tx: TenantTransaction) => Promise<T>): Promise<T> {
    return this.open(actor, async (tx) => {
      // Taken first, not just before change_log, so version checks are covered by it too.
      await tx.db.execute(sql`select pg_advisory_xact_lock(hashtext(${tx.hospitalId}))`);
      return work(tx);
    });
  }

  read<T>(actor: AuthActor, work: (tx: TenantTransaction) => Promise<T>): Promise<T> {
    return this.open(actor, work);
  }

  private open<T>(
    { hospitalId }: AuthActor,
    work: (tx: PgTenantTransaction) => Promise<T>,
  ): Promise<T> {
    return withTenant(hospitalId, (db) => {
      const tx = new PgTenantTransaction(hospitalId, db);
      return current.run(tx, () => work(tx));
    });
  }
}

/** Raw queries return timestamps as text such as "2026-12-31 08:00:00+00". */
export const toIso = (value: string): string => new Date(value).toISOString();

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
/** PostgreSQL fails on a malformed id, but to a caller that is simply a record that is missing. */
export const isUuid = (value: string): boolean => UUID.test(value);
