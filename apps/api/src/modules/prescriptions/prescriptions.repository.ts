import type { Prescription } from '@doc2u/contracts';
import type { TenantTransaction } from '../../platform/tenant-transactions';

/** Port used by the prescription rules. Bound to an implementation in PrescriptionsModule. */
export interface PrescriptionsRepository {
  findById(tx: TenantTransaction, id: string): Promise<Prescription | undefined>;
  /** Not dispensed yet, oldest first. */
  listPending(tx: TenantTransaction, limit: number): Promise<Prescription[]>;
  /** Returns false when the id is already taken, which can also be by another hospital. */
  insert(tx: TenantTransaction, prescription: Prescription): Promise<boolean>;
  /** Only the status and version ever change. */
  updateStatus(tx: TenantTransaction, prescription: Prescription): Promise<void>;
}

export const PRESCRIPTIONS_REPOSITORY = Symbol('PrescriptionsRepository');

export class InMemoryPrescriptionsRepository implements PrescriptionsRepository {
  private readonly prescriptions = new Map<string, Prescription>();

  async findById(tx: TenantTransaction, id: string): Promise<Prescription | undefined> {
    return structuredClone(this.prescriptions.get(this.key(tx, id)));
  }

  async listPending(tx: TenantTransaction, limit: number): Promise<Prescription[]> {
    // A Map keeps insertion order, which is the order of issue.
    return [...this.prescriptions.values()]
      .filter((p) => p.hospital_id === tx.hospitalId && p.status !== 'DISPENSED')
      .slice(0, limit)
      .map((p) => structuredClone(p));
  }

  async insert(tx: TenantTransaction, prescription: Prescription): Promise<boolean> {
    if (this.prescriptions.has(this.key(tx, prescription.id))) return false;
    this.prescriptions.set(this.key(tx, prescription.id), structuredClone(prescription));
    return true;
  }

  async updateStatus(tx: TenantTransaction, prescription: Prescription): Promise<void> {
    this.prescriptions.set(this.key(tx, prescription.id), structuredClone(prescription));
  }

  private key(tx: TenantTransaction, id: string): string {
    return `${tx.hospitalId}/${id}`;
  }
}
