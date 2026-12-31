import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  Inject,
  Param,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';
import { IssuePrescriptionRequestSchema, type Prescription } from '@doc2u/contracts';
import type { AuthenticatedRequest } from '../../common/auth-context';
import { DevAuthGuard } from '../../common/dev-auth.guard';
import { parseIdempotencyKey, parseRequest } from '../../common/parse-request';
import { TenantTransactions } from '../../platform/tenant-transactions';
import { PrescriptionsService } from './prescriptions.service';

@Controller('prescriptions')
@UseGuards(DevAuthGuard)
export class PrescriptionsController {
  constructor(
    @Inject(PrescriptionsService) private readonly prescriptions: PrescriptionsService,
    @Inject(TenantTransactions) private readonly transactions: TenantTransactions,
  ) {}

  @Post()
  issue(
    @Req() req: AuthenticatedRequest,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @Body() body: unknown,
  ): Promise<Prescription> {
    const actor = req.actor!;
    const id = parseIdempotencyKey(idempotencyKey);
    const input = parseRequest(IssuePrescriptionRequestSchema, body);
    return this.transactions.run(actor, (tx) => this.prescriptions.issue(tx, actor, id, input));
  }

  @Get()
  listPending(@Req() req: AuthenticatedRequest): Promise<Prescription[]> {
    const actor = req.actor!;
    return this.transactions.read(actor, (tx) => this.prescriptions.listPending(tx, actor));
  }

  @Post(':id/verify')
  @HttpCode(HttpStatus.OK)
  verify(@Req() req: AuthenticatedRequest, @Param('id') id: string): Promise<Prescription> {
    const actor = req.actor!;
    return this.transactions.run(actor, (tx) =>
      this.prescriptions.advance(tx, actor, id, 'verify'),
    );
  }

  @Post(':id/dispense')
  @HttpCode(HttpStatus.OK)
  dispense(@Req() req: AuthenticatedRequest, @Param('id') id: string): Promise<Prescription> {
    const actor = req.actor!;
    return this.transactions.run(actor, (tx) =>
      this.prescriptions.advance(tx, actor, id, 'dispense'),
    );
  }
}
