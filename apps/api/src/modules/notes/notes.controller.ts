import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Headers,
  HttpException,
  HttpStatus,
  Inject,
  Param,
  Patch,
  PreconditionFailedException,
  Req,
  UseGuards,
} from '@nestjs/common';
import { type Note, UpdateNoteRequestSchema } from '@doc2u/contracts';
import type { AuthenticatedRequest } from '../../common/auth-context';
import { DevAuthGuard } from '../../common/dev-auth.guard';
import { parseRequest } from '../../common/parse-request';
import { TenantTransactions } from '../../platform/tenant-transactions';
import { NotesService } from './notes.service';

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
    if (result.outcome === 'CONFLICT') {
      throw new PreconditionFailedException({
        code: 'VERSION_CONFLICT',
        message: `The note changed; its current version is ${result.current.version}`,
      });
    }
    return result.note;
  }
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
