import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Headers,
  Inject,
  Param,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';
import {
  CreateConsultationMessageRequestSchema,
  CreateConsultationRequestSchema,
} from '@doc2u/contracts';
import { z } from 'zod';
import type { AuthenticatedRequest } from '../../common/auth-context';
import { DevAuthGuard } from '../../common/dev-auth.guard';
import { ConsultationsService } from './consultations.service';
import { WaitingRoomGateway } from './waiting-room.gateway';

const UuidParamSchema = z.string().uuid();

function parseUuidParam(value: string, label = 'id'): string {
  const parsed = UuidParamSchema.safeParse(value);
  if (!parsed.success) {
    throw new BadRequestException({
      code: 'VALIDATION_ERROR',
      message: `Invalid UUID parameter '${label}'`,
    });
  }
  return parsed.data;
}

@Controller()
export class ConsultationsController {
  // Explicit tokens: tsx and Vitest do not emit the type metadata Nest would otherwise read.
  constructor(
    @Inject(ConsultationsService)
    private readonly consultationsService: ConsultationsService,
    @Inject(WaitingRoomGateway)
    private readonly waitingRoomGateway: WaitingRoomGateway,
  ) {}

  @Post('consultations')
  @UseGuards(DevAuthGuard)
  createConsultation(@Req() req: AuthenticatedRequest, @Body() body: unknown) {
    const parsed = CreateConsultationRequestSchema.safeParse(body);
    if (!parsed.success) {
      throw new BadRequestException({
        code: 'VALIDATION_ERROR',
        message: parsed.error.issues.map((i) => i.message).join('; '),
      });
    }
    return this.consultationsService.createConsultation(req.actor!, parsed.data.appointment_id);
  }

  @Get('consultations/:id')
  @UseGuards(DevAuthGuard)
  getConsultation(@Req() req: AuthenticatedRequest, @Param('id') id: string) {
    const consultationId = parseUuidParam(id);
    return this.consultationsService.getConsultationForActor(req.actor!, consultationId);
  }

  @Post('consultations/:id/join-token')
  @UseGuards(DevAuthGuard)
  mintJoinToken(@Req() req: AuthenticatedRequest, @Param('id') id: string) {
    const consultationId = parseUuidParam(id);
    return this.consultationsService.mintJoinToken(req.actor!, consultationId);
  }

  @Get('consultations/:id/messages')
  @UseGuards(DevAuthGuard)
  listMessages(@Req() req: AuthenticatedRequest, @Param('id') id: string) {
    const consultationId = parseUuidParam(id);
    return this.consultationsService.listMessages(req.actor!, consultationId);
  }

  @Post('consultations/:id/messages')
  @UseGuards(DevAuthGuard)
  async createMessage(
    @Req() req: AuthenticatedRequest,
    @Param('id') id: string,
    @Body() body: unknown,
  ) {
    const consultationId = parseUuidParam(id);
    const parsed = CreateConsultationMessageRequestSchema.safeParse(body);
    if (!parsed.success) {
      throw new BadRequestException({
        code: 'VALIDATION_ERROR',
        message: parsed.error.issues.map((i) => i.message).join('; '),
      });
    }
    const { message, created } = await this.consultationsService.createMessageWithStatus(
      req.actor!,
      consultationId,
      parsed.data,
    );
    // Notify subscribers ONLY on first creation (not duplicate replays) with metadata only — NEVER body text!
    if (created) {
      this.waitingRoomGateway.notifyMessageDelivered(
        consultationId,
        message.id,
        message.client_message_id,
      );
    }
    return message;
  }

  /**
   * LiveKit join/leave webhook endpoint (Build Plan p. 7 & p. 12).
   * Requires `rawBody: true` in NestFactory.create().
   */
  @Post('webhooks/livekit')
  async livekitWebhook(
    @Req() req: AuthenticatedRequest,
    @Headers('authorization') authHeader?: string,
  ) {
    const rawBody = req.rawBody ? req.rawBody.toString('utf8') : JSON.stringify(req.body ?? {});
    const record = await this.consultationsService.handleLiveKitWebhook(rawBody, authHeader);
    return { ok: true, event: record.event };
  }
}
