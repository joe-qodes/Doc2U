import { BadRequestException } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import { rows } from '../../platform/database';
import { dbOf } from '../../platform/pg-tenant-transactions';
import type { TenantTransaction } from '../../platform/tenant-transactions';
import type {
  AppliedOperation,
  AppliedOperationsRepository,
  AppliedOutcome,
  OperationKey,
} from './applied-operations.repository';

/** The fingerprint and version are kept in the `result` column. */
export class PgAppliedOperationsRepository implements AppliedOperationsRepository {
  async find(
    tx: TenantTransaction,
    { userId, operationId }: OperationKey,
  ): Promise<AppliedOutcome | undefined> {
    const [found] = await rows(
      dbOf(tx),
      sql`select result from sync_operations
        where operation_id=${operationId} and user_id=${userId}`,
    );
    return found?.result;
  }

  async record(
    tx: TenantTransaction,
    { userId, operationId }: OperationKey,
    applied: AppliedOperation,
  ): Promise<void> {
    const { resourceType, resourceId, ...result } = applied;
    const added = await rows(
      dbOf(tx),
      sql`insert into sync_operations
          (hospital_id,operation_id,user_id,resource_type,resource_id,result)
        values (${tx.hospitalId},${operationId},${userId},${resourceType},${resourceId},
          ${JSON.stringify(result)}::jsonb)
        on conflict (operation_id) do nothing returning id`,
    );
    if (added.length > 0) return;
    // Another user has this id. Rolls back the change the operation made.
    throw new BadRequestException({
      code: 'VALIDATION_ERROR',
      message: 'operation_id was already used',
    });
  }
}
