import { Module } from '@nestjs/common';
import { ConsultationsController } from './consultations.controller';
import { ConsultationsService } from './consultations.service';
import { WaitingRoomGateway } from './waiting-room.gateway';

@Module({
  controllers: [ConsultationsController],
  providers: [ConsultationsService, WaitingRoomGateway],
  exports: [ConsultationsService],
})
export class ConsultationsModule {}
