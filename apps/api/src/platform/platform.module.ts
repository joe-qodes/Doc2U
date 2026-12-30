import { Module } from '@nestjs/common';
import { AuditLog } from './audit-log';
import { TenantTransactions } from './tenant-transactions';

@Module({
  providers: [TenantTransactions, AuditLog],
  exports: [TenantTransactions, AuditLog],
})
export class PlatformModule {}
