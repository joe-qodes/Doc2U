import { Module } from '@nestjs/common';
import { AppointmentsModule } from './modules/appointments/appointments.module';
import { IdentityModule } from './modules/identity/identity.module';
import { HealthController } from './health.controller';
import { ConsultationsModule } from './modules/consultations/consultations.module';

@Module({
  imports: [ConsultationsModule, IdentityModule, AppointmentsModule],
  controllers: [HealthController],
})
export class AppModule {}
