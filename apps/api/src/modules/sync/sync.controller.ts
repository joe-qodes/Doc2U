import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Inject,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import {
  SyncBatchRequestSchema,
  type SyncBatchResponse,
  type SyncChangesResponse,
} from '@doc2u/contracts';
import { z } from 'zod';
import type { AuthenticatedRequest } from '../../common/auth-context';
import { DevAuthGuard } from '../../common/dev-auth.guard';
import { parseRequest } from '../../common/parse-request';
import { SyncService } from './sync.service';

const ChangesQuerySchema = z.object({ cursor: z.string().optional() });

@Controller('sync')
@UseGuards(DevAuthGuard)
export class SyncController {
  constructor(@Inject(SyncService) private readonly sync: SyncService) {}

  @Post('operations')
  @HttpCode(HttpStatus.OK)
  submitOperations(
    @Req() req: AuthenticatedRequest,
    @Body() body: unknown,
  ): Promise<SyncBatchResponse> {
    return this.sync.submit(req.actor!, parseRequest(SyncBatchRequestSchema, body));
  }

  @Get('changes')
  readChanges(
    @Req() req: AuthenticatedRequest,
    @Query() query: unknown,
  ): Promise<SyncChangesResponse> {
    return this.sync.readChanges(req.actor!, parseRequest(ChangesQuerySchema, query).cursor);
  }
}
