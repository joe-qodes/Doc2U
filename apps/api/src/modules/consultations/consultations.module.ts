import { Module } from '@nestjs/common';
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
    ConsultationsService,
    WaitingRoomGateway,
  ],
  exports: [ConsultationsService],
})
export class ConsultationsModule {}
