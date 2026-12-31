import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import type { AuthActor } from '../common/auth-context';
import { rows } from './database';
import { dbOf, toIso } from './pg-tenant-transactions';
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

export type NewAuditEvent = Pick<AuditEvent, 'action' | 'resource_id' | 'resource_version'>;

/** Append-only. Written in the same transaction as the change it describes. */
export abstract class AuditLog {
  abstract append(tx: TenantTransaction, actor: AuthActor, event: NewAuditEvent): Promise<void>;
  /** Oldest first. */
  abstract list(tx: TenantTransaction): Promise<AuditEvent[]>;
}

export class InMemoryAuditLog extends AuditLog {
  private readonly events: AuditEvent[] = [];

  async append(tx: TenantTransaction, actor: AuthActor, event: NewAuditEvent): Promise<void> {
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

/** Shares audit_events with sign-in and booking, whose rows have no resource version. */
export class PgAuditLog extends AuditLog {
  async append(tx: TenantTransaction, actor: AuthActor, event: NewAuditEvent): Promise<void> {
    const outcome = event.action === 'NOTE_UPDATE_CONFLICT' ? 'CONFLICT' : 'SUCCESS';
    await dbOf(tx).execute(sql`insert into audit_events
      (hospital_id,actor_id,action,resource,outcome,resource_version,request_id)
      values (${tx.hospitalId},${actor.userId},${event.action},${event.resource_id},${outcome},
        ${event.resource_version},${randomUUID()})`);
  }

  async list(tx: TenantTransaction): Promise<AuditEvent[]> {
    const found = await rows(
      dbOf(tx),
      sql`select id,hospital_id,actor_id,action,resource,resource_version,at from audit_events
        where resource_version is not null order by at,id`,
    );
    return found.map(({ resource, at, ...event }) => ({
      ...event,
      resource_id: resource,
      created_at: toIso(at),
    }));
  }
}
