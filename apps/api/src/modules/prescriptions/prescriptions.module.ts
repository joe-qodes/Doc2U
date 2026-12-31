import { Module } from '@nestjs/common';
import { PlatformModule } from '../../platform/platform.module';
import { ConsultationsModule } from '../consultations/consultations.module';
import { PrescriptionsController } from './prescriptions.controller';
import {
  InMemoryPrescriptionsRepository,
  PRESCRIPTIONS_REPOSITORY,
} from './prescriptions.repository';
import { PrescriptionsService } from './prescriptions.service';

@Module({
  imports: [PlatformModule, ConsultationsModule],
  controllers: [PrescriptionsController],
  providers: [
    PrescriptionsService,
    { provide: PRESCRIPTIONS_REPOSITORY, useClass: InMemoryPrescriptionsRepository },
  ],
})
export class PrescriptionsModule {}
