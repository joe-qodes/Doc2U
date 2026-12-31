import { Module } from '@nestjs/common';
import { chooseStorage } from '../../platform/storage';
import { ChangeLogService, InMemoryChangeLog } from './change-log.service';
import { PgChangeLog } from './pg-change-log';

@Module({
  providers: [
    {
      provide: ChangeLogService,
      useFactory: () => chooseStorage<ChangeLogService>(InMemoryChangeLog, PgChangeLog),
    },
  ],
  exports: [ChangeLogService],
})
export class ChangeLogModule {}
