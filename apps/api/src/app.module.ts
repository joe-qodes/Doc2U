import { Module } from '@nestjs/common';
import { HealthController } from './health.controller';
import { ConsultationsModule } from './modules/consultations/consultations.module';
import { NotesModule } from './modules/notes/notes.module';
import { SyncModule } from './modules/sync/sync.module';

@Module({
  imports: [ConsultationsModule, NotesModule, SyncModule],
  controllers: [HealthController],
})
export class AppModule {}
