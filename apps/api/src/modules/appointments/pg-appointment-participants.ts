import { sql } from 'drizzle-orm';
import { rows } from '../../platform/database';
import { inTenant } from '../../platform/pg-tenant-transactions';
import type {
  AppointmentParticipants,
  AppointmentParticipantsReader,
} from '../consultations/appointment-participants';

/** The patient and clinician on a booked appointment. Cancelled appointments have nobody on them. */
export class PgAppointmentParticipants implements AppointmentParticipantsReader {
  async find(hospitalId: string, appointmentId: string): Promise<AppointmentParticipants | null> {
    const [found] = await inTenant(hospitalId, (tx) =>
      rows(
        tx,
        sql`select p.user_id as patient, s.clinician_id as clinician from appointments a
          join patients p on p.id=a.patient_id join availability_slots s on s.id=a.slot_id
          where a.id=${appointmentId} and a.status='BOOKED'`,
      ),
    );
    return found ? { patientId: found.patient, clinicianId: found.clinician } : null;
  }
}
