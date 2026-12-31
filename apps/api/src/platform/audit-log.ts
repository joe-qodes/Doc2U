import { randomUUID } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import type { AuthActor } from '../common/auth-context';
import type { TenantTransaction } from './tenant-transactions';

/** Metadata only. There is deliberately no field that could hold clinical text (TM-09). */
export interface AuditEvent {
  id: string;
  hospital_id: string;
  actor_id: string;
  action:
    | 'NOTE_CREATED'
    | 'NOTE_UPDATED'
    | 'NOTE_UPDATE_CONFLICT'
    | 'NOTE_SIGNED'
    | 'NOTE_ADDENDUM_ADDED'
    | 'PRESCRIPTION_ISSUED'
    | 'PRESCRIPTION_VERIFIED'
    | 'PRESCRIPTION_DISPENSED';
  resource_id: string;
  resource_version: number;
  created_at: string;
}

/** Append-only. Temporary in-memory version until Godfred's audit helper is merged. */
@Injectable()
export class AuditLog {
  private readonly events: AuditEvent[] = [];

  async append(
    tx: TenantTransaction,
    actor: AuthActor,
    event: Pick<AuditEvent, 'action' | 'resource_id' | 'resource_version'>,
  ): Promise<void> {
    this.events.push({
      id: randomUUID(),
      hospital_id: tx.hospitalId,
      actor_id: actor.userId,
      created_at: new Date().toISOString(),
      ...event,
    });
  }

  async list(tx: TenantTransaction): Promise<AuditEvent[]> {
    return this.events.filter((e) => e.hospital_id === tx.hospitalId);
  }
}
