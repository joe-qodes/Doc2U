import { Module } from '@nestjs/common';
import { chooseStorage } from '../../platform/storage';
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
    ConsultationsService,
    WaitingRoomGateway,
  ],
  exports: [ConsultationsService],
})
export class ConsultationsModule {}
