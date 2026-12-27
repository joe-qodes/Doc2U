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
import type { AuthenticatedRequest } from '../../common/auth-context';
import { DevAuthGuard } from '../../common/dev-auth.guard';
import { ConsultationsService } from './consultations.service';

@Controller()
export class ConsultationsController {
  // Explicit token: tsx and Vitest do not emit the type metadata Nest would otherwise read.
  constructor(
    @Inject(ConsultationsService) private readonly consultationsService: ConsultationsService,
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

  @Post('consultations/:id/join-token')
  @UseGuards(DevAuthGuard)
  mintJoinToken(@Req() req: AuthenticatedRequest, @Param('id') id: string) {
    return this.consultationsService.mintJoinToken(req.actor!, id);
  }

  @Get('consultations/:id/messages')
  @UseGuards(DevAuthGuard)
  listMessages(@Req() req: AuthenticatedRequest, @Param('id') id: string) {
    return this.consultationsService.listMessages(req.actor!, id);
  }

  @Post('consultations/:id/messages')
  @UseGuards(DevAuthGuard)
  createMessage(
    @Req() req: AuthenticatedRequest,
    @Param('id') id: string,
    @Body() body: unknown,
  ) {
    const parsed = CreateConsultationMessageRequestSchema.safeParse(body);
    if (!parsed.success) {
      throw new BadRequestException({
        code: 'VALIDATION_ERROR',
        message: parsed.error.issues.map((i) => i.message).join('; '),
      });
    }
    return this.consultationsService.createMessage(req.actor!, id, parsed.data);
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
