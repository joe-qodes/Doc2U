import { SEED_IDS } from '@doc2u/contracts';

export interface AppointmentParticipants {
  patientId: string;
  clinicianId: string;
}

export const APPOINTMENT_PARTICIPANTS = Symbol('APPOINTMENT_PARTICIPANTS');

/**
 * Who is on an appointment. The booking module (Godfred) provides the real adapter;
 * until then only the shared seeded appointment exists.
 */
export interface AppointmentParticipantsReader {
  find(hospitalId: string, appointmentId: string): Promise<AppointmentParticipants | null>;
}

export class SeededAppointmentParticipants implements AppointmentParticipantsReader {
  async find(hospitalId: string, appointmentId: string): Promise<AppointmentParticipants | null> {
    if (hospitalId !== SEED_IDS.HOSPITAL_A_ID || appointmentId !== SEED_IDS.APPOINTMENT_A_ID) {
      return null;
    }
    return { patientId: SEED_IDS.PATIENT_A_ID, clinicianId: SEED_IDS.CLINICIAN_A_ID };
  }
}
