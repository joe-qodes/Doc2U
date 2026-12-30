import { Module } from '@nestjs/common';
import { AppointmentsModule } from './modules/appointments/appointments.module';
import { IdentityModule } from './modules/identity/identity.module';
import { HealthController } from './health.controller';
import { ConsultationsModule } from './modules/consultations/consultations.module';
import { NotesModule } from './modules/notes/notes.module';
import { PrescriptionsModule } from './modules/prescriptions/prescriptions.module';
import { SyncModule } from './modules/sync/sync.module';

@Module({
  imports: [
    ConsultationsModule,
    IdentityModule,
    AppointmentsModule,
    NotesModule,
    PrescriptionsModule,
    SyncModule,
  ],
  controllers: [HealthController],
})
export class AppModule {}
