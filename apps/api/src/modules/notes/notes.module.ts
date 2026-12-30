import { Module } from '@nestjs/common';
import { PlatformModule } from '../../platform/platform.module';
import { ChangeLogModule } from '../change-log/change-log.module';
import { ConsultationsModule } from '../consultations/consultations.module';
import { NotesController } from './notes.controller';
import { InMemoryNotesRepository, NOTES_REPOSITORY } from './notes.repository';
import { NotesService } from './notes.service';

@Module({
  imports: [PlatformModule, ChangeLogModule, ConsultationsModule],
  controllers: [NotesController],
  providers: [NotesService, { provide: NOTES_REPOSITORY, useClass: InMemoryNotesRepository }],
  exports: [NotesService],
})
export class NotesModule {}
