import { randomUUID } from 'node:crypto';
import { BadRequestException, GoneException, Injectable } from '@nestjs/common';
import { SYNC_LIMITS } from '@doc2u/contracts';
import type { TenantTransaction } from '../../platform/tenant-transactions';

export interface ChangeLogEntry {
  resource_type: 'NOTE';
  resource_id: string;
}

export interface ChangeLogPage {
  entries: ChangeLogEntry[];
  nextCursor: string;
  hasMore: boolean;
}

/**
 * Ordered list of what changed in each hospital. Holds references, never content, so readers
 * must load each record through its own module and its access checks.
 */
@Injectable()
export class ChangeLogService {
  /** Changes when the log is rebuilt, so cursors from an older log are detected. */
  private readonly epoch = randomUUID().slice(0, 8);
  private readonly logs = new Map<string, ChangeLogEntry[]>();

  /** Call inside the transaction that makes the change. */
  async append(tx: TenantTransaction, entry: ChangeLogEntry): Promise<void> {
    const log = this.logs.get(tx.hospitalId);
    if (log) log.push(entry);
    else this.logs.set(tx.hospitalId, [entry]);
  }

  async readAfter(
    tx: TenantTransaction,
    cursor: string | undefined,
    limit: number = SYNC_LIMITS.changesPageSize,
  ): Promise<ChangeLogPage> {
    const log = this.logs.get(tx.hospitalId) ?? [];
    const start = cursor === undefined ? 0 : this.parseCursor(cursor, log.length);
    const end = Math.min(start + limit, log.length);
    return {
      entries: log.slice(start, end),
      nextCursor: `${this.epoch}.${end}`,
      hasMore: end < log.length,
    };
  }

  private parseCursor(cursor: string, head: number): number {
    const match = /^([0-9a-f]{8})\.(\d{1,15})$/.exec(cursor);
    if (!match) {
      throw new BadRequestException({ code: 'VALIDATION_ERROR', message: 'Invalid cursor' });
    }
    const position = Number(match[2]);
    if (match[1] !== this.epoch || position > head) {
      throw new GoneException({
        code: 'SYNC_RESYNC_REQUIRED',
        message: 'Cursor is no longer valid; pull again from the start',
      });
    }
    return position;
  }
}
