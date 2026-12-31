import { Module } from '@nestjs/common';
import { AuditLog, InMemoryAuditLog, PgAuditLog } from './audit-log';
import { PgTenantTransactions } from './pg-tenant-transactions';
import { chooseStorage } from './storage';
import { InMemoryTenantTransactions, TenantTransactions } from './tenant-transactions';

@Module({
  providers: [
    {
      provide: TenantTransactions,
      useFactory: () =>
        chooseStorage<TenantTransactions>(InMemoryTenantTransactions, PgTenantTransactions),
    },
    {
      provide: AuditLog,
      useFactory: () => chooseStorage<AuditLog>(InMemoryAuditLog, PgAuditLog),
    },
  ],
  exports: [TenantTransactions, AuditLog],
})
export class PlatformModule {}
