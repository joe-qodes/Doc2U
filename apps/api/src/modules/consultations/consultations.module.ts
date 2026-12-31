import { Module } from '@nestjs/common';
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
      useClass: SeededAppointmentParticipants,
    },
    ConsultationsService,
    WaitingRoomGateway,
  ],
  exports: [ConsultationsService],
})
export class ConsultationsModule {}
