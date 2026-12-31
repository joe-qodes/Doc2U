import { SYNC_LIMITS } from '@doc2u/contracts';
import { sql } from 'drizzle-orm';
import { rows } from '../../platform/database';
import { dbOf } from '../../platform/pg-tenant-transactions';
import type { TenantTransaction } from '../../platform/tenant-transactions';
import {
  type ChangeLogEntry,
  type ChangeLogPage,
  ChangeLogService,
  formatCursor,
  parseCursor,
} from './change-log.service';

/** `seq` counts across all hospitals, so one hospital sees gaps in it but never a wrong order. */
export class PgChangeLog extends ChangeLogService {
  async append(tx: TenantTransaction, entry: ChangeLogEntry): Promise<void> {
    await dbOf(tx).execute(sql`insert into change_log(hospital_id,resource_type,resource_id,op)
      values (${tx.hospitalId},${entry.resource_type},${entry.resource_id},'UPSERT')`);
  }

  async readAfter(
    tx: TenantTransaction,
    cursor: string | undefined,
    limit: number = SYNC_LIMITS.changesPageSize,
  ): Promise<ChangeLogPage> {
    const db = dbOf(tx);
    // The first entry's random id stands for this log: a rebuilt database gets another one.
    const [first] = await rows(db, sql`select id from change_log order by seq limit 1`);
    const [last] = await rows(db, sql`select seq from change_log order by seq desc limit 1`);
    const epoch: string = first?.id.slice(0, 8) ?? '00000000';
    const start = parseCursor(cursor, { epoch, position: Number(last?.seq ?? 0) });
    const found = await rows(
      db,
      sql`select seq,resource_type,resource_id from change_log
        where seq>${start} order by seq limit ${limit + 1}`,
    );
    const page = found.slice(0, limit);
    return {
      entries: page.map(({ resource_type, resource_id }) => ({ resource_type, resource_id })),
      nextCursor: formatCursor(epoch, Number(page.at(-1)?.seq ?? start)),
      hasMore: found.length > limit,
    };
  }
}
