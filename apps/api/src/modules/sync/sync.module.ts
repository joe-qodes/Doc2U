import { Module } from '@nestjs/common';
import { PlatformModule } from '../../platform/platform.module';
import { chooseStorage } from '../../platform/storage';
import { ChangeLogModule } from '../change-log/change-log.module';
import { NotesModule } from '../notes/notes.module';
import {
  APPLIED_OPERATIONS_REPOSITORY,
  type AppliedOperationsRepository,
  InMemoryAppliedOperationsRepository,
} from './applied-operations.repository';
import { PgAppliedOperationsRepository } from './pg-applied-operations.repository';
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
    {
      provide: APPLIED_OPERATIONS_REPOSITORY,
      useFactory: () =>
        chooseStorage<AppliedOperationsRepository>(
          InMemoryAppliedOperationsRepository,
          PgAppliedOperationsRepository,
        ),
    },
    {
      provide: SYNC_OPERATION_HANDLERS,
      useFactory: (...handlers: SyncOperationHandler[]) => handlers,
      inject: [NoteDraftHandler],
    },
  ],
})
export class SyncModule {}
