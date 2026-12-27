import type { Consultation, ConsultationMessage } from '@doc2u/contracts';

export interface LiveKitAuditRecord {
  id: string;
  event: string;
  room_name: string;
  participant_identity?: string;
  received_at: string;
}

export const CONSULTATIONS_REPOSITORY = Symbol('CONSULTATIONS_REPOSITORY');

/**
 * Repository boundary (SOLID Dependency Inversion / Open-Closed):
 * - InMemoryConsultationsRepository runs standalone with zero DB dependency.
 * - DrizzleConsultationsRepository drops in cleanly once Godfred merges PostgreSQL + RLS.
 */
export interface ConsultationsRepository {
  findOrCreateActiveByAppointment(
    hospitalId: string,
    appointmentId: string,
    createCandidate: () => Consultation,
  ): Promise<Consultation>;
  findById(hospitalId: string, consultationId: string): Promise<Consultation | null>;
  saveConsultation(consultation: Consultation): Promise<Consultation>;
  listMessages(hospitalId: string, consultationId: string): Promise<ConsultationMessage[]>;
  saveMessageIfAbsent(
    hospitalId: string,
    message: ConsultationMessage,
  ): Promise<{ message: ConsultationMessage; created: boolean }>;
  recordWebhookAudit(record: LiveKitAuditRecord): Promise<void>;
  listWebhookAudits(): Promise<LiveKitAuditRecord[]>;
  isDeviceRevoked(deviceId: string): Promise<boolean>;
}

export class InMemoryConsultationsRepository implements ConsultationsRepository {
  private readonly consultations = new Map<string, Consultation>();
  private readonly messages = new Map<string, ConsultationMessage[]>();
  private readonly audits: LiveKitAuditRecord[] = [];
  private readonly revokedDeviceIds = new Set<string>();

  revokeDeviceForTest(deviceId: string): void {
    this.revokedDeviceIds.add(deviceId);
  }

  async findOrCreateActiveByAppointment(
    hospitalId: string,
    appointmentId: string,
    createCandidate: () => Consultation,
  ): Promise<Consultation> {
    for (const item of this.consultations.values()) {
      if (
        item.hospital_id === hospitalId &&
        item.appointment_id === appointmentId &&
        item.status !== 'ENDED'
      ) {
        return { ...item };
      }
    }
    const fresh = { ...createCandidate() };
    this.consultations.set(fresh.id, fresh);
    if (!this.messages.has(fresh.id)) {
      this.messages.set(fresh.id, []);
    }
    return { ...fresh };
  }

  async findById(hospitalId: string, consultationId: string): Promise<Consultation | null> {
    const record = this.consultations.get(consultationId);
    if (!record || record.hospital_id !== hospitalId) {
      return null;
    }
    return { ...record };
  }

  async saveConsultation(consultation: Consultation): Promise<Consultation> {
    const copy = { ...consultation };
    this.consultations.set(copy.id, copy);
    if (!this.messages.has(copy.id)) {
      this.messages.set(copy.id, []);
    }
    return { ...copy };
  }

  async listMessages(hospitalId: string, consultationId: string): Promise<ConsultationMessage[]> {
    const parent = await this.findById(hospitalId, consultationId);
    if (!parent) return [];
    return (this.messages.get(consultationId) ?? []).map((m) => ({ ...m }));
  }

  async saveMessageIfAbsent(
    hospitalId: string,
    message: ConsultationMessage,
  ): Promise<{ message: ConsultationMessage; created: boolean }> {
    const parent = await this.findById(hospitalId, message.consultation_id);
    if (!parent) {
      throw new Error('Consultation not found in tenant');
    }
    const list = this.messages.get(message.consultation_id) ?? [];
    const existing = list.find((m) => m.client_message_id === message.client_message_id);
    if (existing) {
      return { message: { ...existing }, created: false };
    }
    const copy = { ...message };
    list.push(copy);
    this.messages.set(message.consultation_id, list);
    return { message: { ...copy }, created: true };
  }

  async recordWebhookAudit(record: LiveKitAuditRecord): Promise<void> {
    this.audits.push({ ...record });
  }

  async listWebhookAudits(): Promise<LiveKitAuditRecord[]> {
    return this.audits.map((a) => ({ ...a }));
  }

  async isDeviceRevoked(deviceId: string): Promise<boolean> {
    return this.revokedDeviceIds.has(deviceId);
  }
}
