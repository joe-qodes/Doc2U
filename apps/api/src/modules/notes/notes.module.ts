import { Module } from '@nestjs/common';
import { PlatformModule } from '../../platform/platform.module';
import { chooseStorage } from '../../platform/storage';
import { ChangeLogModule } from '../change-log/change-log.module';
import { ConsultationsModule } from '../consultations/consultations.module';
import { NotesController } from './notes.controller';
import {
  InMemoryNotesRepository,
  NOTES_REPOSITORY,
  type NotesRepository,
} from './notes.repository';
import { NotesService } from './notes.service';
import { PgNotesRepository } from './pg-notes.repository';

@Module({
  imports: [PlatformModule, ChangeLogModule, ConsultationsModule],
  controllers: [NotesController],
  providers: [
    NotesService,
    {
      provide: NOTES_REPOSITORY,
      useFactory: () => chooseStorage<NotesRepository>(InMemoryNotesRepository, PgNotesRepository),
    },
  ],
  exports: [NotesService],
})
export class NotesModule {}
