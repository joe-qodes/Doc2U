import { Injectable } from '@nestjs/common';
import type { AuthActor } from '../common/auth-context';

/** Proof that code runs inside a tenant transaction. Repositories require one. */
export interface TenantTransaction {
  readonly hospitalId: string;
}

/**
 * Every write runs through here (Build Plan p. 8).
 *
 * Temporary in-memory version until Godfred's PostgreSQL tenant helper is merged. Transactions
 * of one hospital run one at a time, like the per-hospital advisory lock the plan asks for, so
 * change-log numbers become visible in order. It cannot roll back: callers must finish every
 * check before their first write.
 */
@Injectable()
export class TenantTransactions {
  private readonly tails = new Map<string, Promise<unknown>>();

  run<T>(actor: AuthActor, work: (tx: TenantTransaction) => Promise<T>): Promise<T> {
    const { hospitalId } = actor;
    const previous = this.tails.get(hospitalId) ?? Promise.resolve();
    const result = previous.then(() => work({ hospitalId }));
    this.tails.set(
      hospitalId,
      result.catch(() => undefined),
    );
    return result;
  }
}
