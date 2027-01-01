import { Module } from '@nestjs/common';
import { PlatformModule } from '../../platform/platform.module';
import { chooseStorage } from '../../platform/storage';
import { ConsultationsModule } from '../consultations/consultations.module';
import { PgPrescriptionsRepository } from './pg-prescriptions.repository';
import { PrescriptionsController } from './prescriptions.controller';
import {
  InMemoryPrescriptionsRepository,
  PRESCRIPTIONS_REPOSITORY,
  type PrescriptionsRepository,
} from './prescriptions.repository';
import { PrescriptionsService } from './prescriptions.service';

@Module({
  imports: [PlatformModule, ConsultationsModule],
  controllers: [PrescriptionsController],
  providers: [
    PrescriptionsService,
    {
      provide: PRESCRIPTIONS_REPOSITORY,
      useFactory: () =>
        chooseStorage<PrescriptionsRepository>(
          InMemoryPrescriptionsRepository,
          PgPrescriptionsRepository,
        ),
    },
  ],
})
export class PrescriptionsModule {}
