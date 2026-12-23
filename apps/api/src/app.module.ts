import { Module } from '@nestjs/common';
import { HealthController } from './health.controller';
import { ConsultationsModule } from './modules/consultations/consultations.module';

@Module({
  imports: [ConsultationsModule],
  controllers: [HealthController],
})
export class AppModule {}
