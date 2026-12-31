import { Module } from '@nestjs/common';
import { PgAppointmentParticipants } from '../appointments/pg-appointment-participants';
import {
  APPOINTMENT_PARTICIPANTS,
  SeededAppointmentParticipants,
} from './appointment-participants';
import { ConsultationsController } from './consultations.controller';
import {
  CONSULTATIONS_REPOSITORY,
  InMemoryConsultationsRepository,
} from './consultations.repository';
import { ConsultationsService } from './consultations.service';
import { WaitingRoomGateway } from './waiting-room.gateway';

@Module({
  controllers: [ConsultationsController],
  providers: [
    {
      provide: CONSULTATIONS_REPOSITORY,
      useClass: InMemoryConsultationsRepository,
    },
    {
      provide: APPOINTMENT_PARTICIPANTS,
      // Without a database (unit and browser tests) only the seeded appointment exists.
      useFactory: () =>
        process.env.DATABASE_URL
          ? new PgAppointmentParticipants()
          : new SeededAppointmentParticipants(),
    },
    ConsultationsService,
    WaitingRoomGateway,
  ],
  exports: [ConsultationsService],
})
export class ConsultationsModule {}
