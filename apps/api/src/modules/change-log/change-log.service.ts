import { randomUUID } from 'node:crypto';
import { BadRequestException, GoneException } from '@nestjs/common';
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
export abstract class ChangeLogService {
  /** Call inside the transaction that makes the change. */
  abstract append(tx: TenantTransaction, entry: ChangeLogEntry): Promise<void>;

  abstract readAfter(
    tx: TenantTransaction,
    cursor: string | undefined,
    limit?: number,
  ): Promise<ChangeLogPage>;
}

/** Where a log stands. The epoch changes when the log is rebuilt, so old cursors are detected. */
export interface LogHead {
  epoch: string;
  position: number;
}

export const formatCursor = (epoch: string, position: number): string => `${epoch}.${position}`;

/** Returns the position to read after. The start of the log is valid in every epoch. */
export function parseCursor(cursor: string | undefined, head: LogHead): number {
  if (cursor === undefined) return 0;
  const match = /^([0-9a-f]{8})\.(\d{1,15})$/.exec(cursor);
  if (!match) {
    throw new BadRequestException({ code: 'VALIDATION_ERROR', message: 'Invalid cursor' });
  }
  const position = Number(match[2]);
  if (position !== 0 && (match[1] !== head.epoch || position > head.position)) {
    throw new GoneException({
      code: 'SYNC_RESYNC_REQUIRED',
      message: 'Cursor is no longer valid; pull again from the start',
    });
  }
  return position;
}

export class InMemoryChangeLog extends ChangeLogService {
  private readonly epoch = randomUUID().slice(0, 8);
  private readonly logs = new Map<string, ChangeLogEntry[]>();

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
    const start = parseCursor(cursor, { epoch: this.epoch, position: log.length });
    const end = Math.min(start + limit, log.length);
    return {
      entries: log.slice(start, end),
      nextCursor: formatCursor(this.epoch, end),
      hasMore: end < log.length,
    };
  }
}
