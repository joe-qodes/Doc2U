import { Module } from '@nestjs/common';
import { chooseStorage } from '../../platform/storage';
import { PgAppointmentParticipants } from '../appointments/pg-appointment-participants';
import {
  APPOINTMENT_PARTICIPANTS,
  type AppointmentParticipantsReader,
  SeededAppointmentParticipants,
} from './appointment-participants';
import { ConsultationsController } from './consultations.controller';
import {
  CONSULTATIONS_REPOSITORY,
  type ConsultationsRepository,
  InMemoryConsultationsRepository,
} from './consultations.repository';
import { ConsultationsService } from './consultations.service';
import { PgConsultationsRepository } from './pg-consultations.repository';
import { WaitingRoomGateway } from './waiting-room.gateway';

@Module({
  controllers: [ConsultationsController],
  providers: [
    {
      provide: CONSULTATIONS_REPOSITORY,
      useFactory: () =>
        chooseStorage<ConsultationsRepository>(
          InMemoryConsultationsRepository,
          PgConsultationsRepository,
        ),
    },
    {
      provide: APPOINTMENT_PARTICIPANTS,
      // Without a database (unit and browser tests) only the seeded appointment exists.
      useFactory: () =>
        chooseStorage<AppointmentParticipantsReader>(
          SeededAppointmentParticipants,
          PgAppointmentParticipants,
        ),
    },
    ConsultationsService,
    WaitingRoomGateway,
  ],
  exports: [ConsultationsService],
})
export class ConsultationsModule {}
