import type { AuthActor } from '../common/auth-context';

/** Proof that code runs inside a tenant transaction. Repositories require one. */
export interface TenantTransaction {
  readonly hospitalId: string;
}

/** Every use of hospital data runs through here (Build Plan p. 8). */
export abstract class TenantTransactions {
  /**
   * For writes. Transactions of one hospital run one at a time, so change-log numbers become
   * visible in order and a check still holds when the write that depends on it runs.
   */
  abstract run<T>(actor: AuthActor, work: (tx: TenantTransaction) => Promise<T>): Promise<T>;

  /** For reads only. Does not wait for the hospital's writes. */
  abstract read<T>(actor: AuthActor, work: (tx: TenantTransaction) => Promise<T>): Promise<T>;
}

/** It cannot roll back: callers must finish every check before their first write. */
export class InMemoryTenantTransactions extends TenantTransactions {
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

  read<T>(actor: AuthActor, work: (tx: TenantTransaction) => Promise<T>): Promise<T> {
    return this.run(actor, work);
  }
}
