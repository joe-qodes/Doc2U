/* eslint-disable @typescript-eslint/no-explicit-any -- untyped SQL rows */
import type { Prescription } from '@doc2u/contracts';
import { sql } from 'drizzle-orm';
import { rows } from '../../platform/database';
import { dbOf, isUuid, toIso } from '../../platform/pg-tenant-transactions';
import type { TenantTransaction } from '../../platform/tenant-transactions';
import type { PrescriptionsRepository } from './prescriptions.repository';

const PRESCRIPTION = sql.raw(
  'id,hospital_id,consultation_id,prescriber_id,items,status,version,issued_at',
);
const toPrescription = (row: any): Prescription => ({ ...row, issued_at: toIso(row.issued_at) });

export class PgPrescriptionsRepository implements PrescriptionsRepository {
  async findById(tx: TenantTransaction, id: string): Promise<Prescription | undefined> {
    if (!isUuid(id)) return undefined;
    const [found] = await rows(
      dbOf(tx),
      sql`select ${PRESCRIPTION} from prescriptions where id=${id}`,
    );
    return found && toPrescription(found);
  }

  async listPending(tx: TenantTransaction, limit: number): Promise<Prescription[]> {
    const found = await rows(
      dbOf(tx),
      sql`select ${PRESCRIPTION} from prescriptions
        where status<>'DISPENSED' order by issued_at,id limit ${limit}`,
    );
    return found.map(toPrescription);
  }

  async insert(tx: TenantTransaction, p: Prescription): Promise<boolean> {
    const added = await rows(
      dbOf(tx),
      sql`insert into prescriptions(${PRESCRIPTION})
        values (${p.id},${tx.hospitalId},${p.consultation_id},${p.prescriber_id},
          ${JSON.stringify(p.items)}::jsonb,${p.status},${p.version},${p.issued_at})
        on conflict (id) do nothing returning id`,
    );
    return added.length > 0;
  }

  async updateStatus(tx: TenantTransaction, p: Prescription): Promise<void> {
    await dbOf(tx).execute(
      sql`update prescriptions set status=${p.status},version=${p.version} where id=${p.id}`,
    );
  }
}
