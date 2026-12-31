/* eslint-disable @typescript-eslint/no-explicit-any -- untyped SQL rows */
import { ConflictException, NotFoundException } from '@nestjs/common';
import type { Consultation, ConsultationMessage } from '@doc2u/contracts';
import { sql } from 'drizzle-orm';
import { db, rows } from '../../platform/database';
import { inTenant, isUuid, toIso } from '../../platform/pg-tenant-transactions';
import type { ConsultationsRepository, LiveKitAuditRecord } from './consultations.repository';

const toConsultation = ({ mode, created_at, ...row }: any): Consultation => ({
  ...row,
  current_tier: mode,
  created_at: toIso(created_at),
});
const toMessage = (row: any): ConsultationMessage => ({
  ...row,
  created_at: toIso(row.created_at),
});

const CONSULTATION = sql.raw('id,hospital_id,appointment_id,room_name,status,mode,created_at');
const MESSAGE = sql.raw('id,consultation_id,sender_id,client_message_id,body,created_at');

/** The call's current tier is stored in the `mode` column. */
export class PgConsultationsRepository implements ConsultationsRepository {
  /** Still in memory: audit_events needs a hospital, and a LiveKit webhook only names a room. */
  private readonly webhookAudits: LiveKitAuditRecord[] = [];

  findOrCreateActiveByAppointment(
    hospitalId: string,
    appointmentId: string,
    createCandidate: () => Consultation,
  ): Promise<Consultation> {
    return inTenant(hospitalId, async (tx) => {
      // The row lock makes two people opening the same appointment share one consultation.
      const [appointment] = await rows(
        tx,
        sql`select id from appointments where id=${appointmentId} for update`,
      );
      if (!appointment) {
        throw new NotFoundException({ code: 'NOT_FOUND', message: 'Appointment not found' });
      }
      const [active] = await rows(
        tx,
        sql`select ${CONSULTATION} from consultations
          where appointment_id=${appointmentId} and status<>'ENDED' order by created_at limit 1`,
      );
      if (active) return toConsultation(active);
      const c = createCandidate();
      const [created] = await rows(
        tx,
        sql`insert into consultations(${CONSULTATION})
          values (${c.id},${hospitalId},${appointmentId},${c.room_name},${c.status},
            ${c.current_tier},${c.created_at}) returning ${CONSULTATION}`,
      );
      return toConsultation(created);
    });
  }

  async findById(hospitalId: string, consultationId: string): Promise<Consultation | null> {
    if (!isUuid(consultationId)) return null;
    const [found] = await inTenant(hospitalId, (tx) =>
      rows(tx, sql`select ${CONSULTATION} from consultations where id=${consultationId}`),
    );
    return found ? toConsultation(found) : null;
  }

  async saveConsultation(consultation: Consultation): Promise<Consultation> {
    const { id, hospital_id, status, current_tier } = consultation;
    const [saved] = await inTenant(hospital_id, (tx) =>
      rows(
        tx,
        sql`update consultations set status=${status},mode=${current_tier}
          where id=${id} returning ${CONSULTATION}`,
      ),
    );
    if (!saved) throw new Error('Consultation not found in tenant');
    return toConsultation(saved);
  }

  async listMessages(hospitalId: string, consultationId: string): Promise<ConsultationMessage[]> {
    const found = await inTenant(hospitalId, (tx) =>
      rows(
        tx,
        sql`select ${MESSAGE} from consultation_messages
          where consultation_id=${consultationId} order by created_at,id`,
      ),
    );
    return found.map(toMessage);
  }

  saveMessageIfAbsent(
    hospitalId: string,
    m: ConsultationMessage,
  ): Promise<{ message: ConsultationMessage; created: boolean }> {
    return inTenant(hospitalId, async (tx) => {
      const [created] = await rows(
        tx,
        sql`insert into consultation_messages(hospital_id,${MESSAGE})
          values (${hospitalId},${m.id},${m.consultation_id},${m.sender_id},
            ${m.client_message_id},${m.body},${m.created_at})
          on conflict (client_message_id) do nothing returning ${MESSAGE}`,
      );
      if (created) return { message: toMessage(created), created: true };
      const [earlier] = await rows(
        tx,
        sql`select ${MESSAGE} from consultation_messages
          where client_message_id=${m.client_message_id} and consultation_id=${m.consultation_id}`,
      );
      if (earlier) return { message: toMessage(earlier), created: false };
      throw new ConflictException({
        code: 'INVALID_STATE',
        message: 'client_message_id was already used in another consultation',
      });
    });
  }

  async recordWebhookAudit(record: LiveKitAuditRecord): Promise<void> {
    this.webhookAudits.push({ ...record });
  }

  async listWebhookAudits(): Promise<LiveKitAuditRecord[]> {
    return this.webhookAudits.map((a) => ({ ...a }));
  }

  async isDeviceRevoked(deviceId: string): Promise<boolean> {
    if (!isUuid(deviceId)) return false;
    const found = await db().execute(
      sql`select 1 from devices where id=${deviceId} and revoked_at is not null`,
    );
    return found.rows.length > 0;
  }
}
