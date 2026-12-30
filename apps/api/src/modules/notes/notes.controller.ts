import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  HttpException,
  HttpStatus,
  Inject,
  Param,
  Patch,
  Post,
  PreconditionFailedException,
  Req,
  UseGuards,
} from '@nestjs/common';
import {
  CreateNoteAddendumRequestSchema,
  type Note,
  UpdateNoteRequestSchema,
} from '@doc2u/contracts';
import { z } from 'zod';
import type { AuthenticatedRequest } from '../../common/auth-context';
import { DevAuthGuard } from '../../common/dev-auth.guard';
import { parseRequest } from '../../common/parse-request';
import { TenantTransactions } from '../../platform/tenant-transactions';
import { NotesService, type SaveDraftResult } from './notes.service';

@Controller('notes')
@UseGuards(DevAuthGuard)
export class NotesController {
  constructor(
    @Inject(NotesService) private readonly notes: NotesService,
    @Inject(TenantTransactions) private readonly transactions: TenantTransactions,
  ) {}

  @Get(':id')
  getNote(@Req() req: AuthenticatedRequest, @Param('id') id: string): Promise<Note> {
    const actor = req.actor!;
    return this.transactions.run(actor, (tx) => this.notes.getNote(tx, actor, id));
  }

  @Patch(':id')
  async updateNote(
    @Req() req: AuthenticatedRequest,
    @Param('id') id: string,
    @Headers('if-match') ifMatch: string | undefined,
    @Body() body: unknown,
  ): Promise<Note> {
    const actor = req.actor!;
    const baseVersion = parseIfMatch(ifMatch);
    const input = parseRequest(UpdateNoteRequestSchema, body);
    const result = await this.transactions.run(actor, (tx) =>
      this.notes.saveDraft(tx, actor, { noteId: id, baseVersion, body: input.body }),
    );
    return savedOrPreconditionFailed(result);
  }

  @Post(':id/sign')
  @HttpCode(HttpStatus.OK)
  async signNote(
    @Req() req: AuthenticatedRequest,
    @Param('id') id: string,
    @Headers('if-match') ifMatch: string | undefined,
  ): Promise<Note> {
    const actor = req.actor!;
    const baseVersion = parseIfMatch(ifMatch);
    return savedOrPreconditionFailed(
      await this.transactions.run(actor, (tx) => this.notes.sign(tx, actor, id, baseVersion)),
    );
  }

  @Post(':id/addenda')
  addAddendum(
    @Req() req: AuthenticatedRequest,
    @Param('id') id: string,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @Body() body: unknown,
  ): Promise<Note> {
    const actor = req.actor!;
    const addendumId = parseIdempotencyKey(idempotencyKey);
    const input = parseRequest(CreateNoteAddendumRequestSchema, body);
    return this.transactions.run(actor, (tx) =>
      this.notes.addAddendum(tx, actor, { noteId: id, addendumId, body: input.body }),
    );
  }
}

function savedOrPreconditionFailed(result: SaveDraftResult): Note {
  if (result.outcome === 'SAVED') return result.note;
  throw new PreconditionFailedException({
    code: 'VERSION_CONFLICT',
    message: `The note changed; its current version is ${result.current.version}`,
  });
}

function parseIdempotencyKey(header: string | undefined): string {
  const key = z.uuid().safeParse(header);
  if (key.success) return key.data.toLowerCase();
  throw new BadRequestException({
    code: 'VALIDATION_ERROR',
    message: 'Idempotency-Key header must be a UUID',
  });
}

function parseIfMatch(header: string | undefined): number {
  if (header === undefined) {
    throw new HttpException(
      { code: 'PRECONDITION_REQUIRED', message: 'If-Match header is required' },
      HttpStatus.PRECONDITION_REQUIRED,
    );
  }
  const match = /^"(\d{1,15})"$/.exec(header.trim());
  if (!match) {
    throw new BadRequestException({
      code: 'VALIDATION_ERROR',
      message: 'If-Match must be a quoted version, for example "3"',
    });
  }
  return Number(match[1]);
}
