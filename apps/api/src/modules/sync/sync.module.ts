import { Module } from '@nestjs/common';
import { PlatformModule } from '../../platform/platform.module';
import { ChangeLogModule } from '../change-log/change-log.module';
import { NotesModule } from '../notes/notes.module';
import {
  APPLIED_OPERATIONS_REPOSITORY,
  InMemoryAppliedOperationsRepository,
} from './applied-operations.repository';
import {
  NoteDraftHandler,
  SYNC_OPERATION_HANDLERS,
  type SyncOperationHandler,
} from './sync-operation-handler';
import { SyncController } from './sync.controller';
import { SyncService } from './sync.service';

@Module({
  imports: [PlatformModule, ChangeLogModule, NotesModule],
  controllers: [SyncController],
  providers: [
    SyncService,
    NoteDraftHandler,
    { provide: APPLIED_OPERATIONS_REPOSITORY, useClass: InMemoryAppliedOperationsRepository },
    {
      provide: SYNC_OPERATION_HANDLERS,
      useFactory: (...handlers: SyncOperationHandler[]) => handlers,
      inject: [NoteDraftHandler],
    },
  ],
})
export class SyncModule {}
