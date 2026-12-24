import { randomUUID } from 'node:crypto';
import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import {
  type Consultation,
  type ConsultationMessage,
  type ConsultationTier,
  type CreateConsultationMessageRequest,
  type JoinTokenResponse,
} from '@doc2u/contracts';
import { AccessToken, WebhookReceiver } from 'livekit-server-sdk';
import type { AuthActor } from '../../common/auth-context';

export interface LiveKitAuditRecord {
  id: string;
  event: string;
  room_name: string;
  participant_identity?: string;
  received_at: string;
}

const MAX_TOKEN_TTL_SECONDS = 600; // Report Section 4.4: <= 10 minutes, one room

@Injectable()
export class ConsultationsService {
  private readonly logger = new Logger(ConsultationsService.name);

  // Temporary in-memory stores until Godfred merges Drizzle schema + RLS tenant helper.
  // Tenant isolation (hospital_id check -> 404) is already enforced on every lookup.
  private readonly consultations = new Map<string, Consultation>();
  private readonly messages = new Map<string, ConsultationMessage[]>();
  private readonly auditEvents: LiveKitAuditRecord[] = [];

  private getLiveKitConfig() {
    const url = process.env.LIVEKIT_URL ?? 'ws://127.0.0.1:7880';
    const apiKey = process.env.LIVEKIT_API_KEY ?? 'devkey';
    const apiSecret = process.env.LIVEKIT_API_SECRET ?? 'secret';
    const rawTtl = Number(process.env.LIVEKIT_TOKEN_TTL_SECONDS ?? MAX_TOKEN_TTL_SECONDS);
    const ttlSeconds = Math.min(
      MAX_TOKEN_TTL_SECONDS,
      Math.max(60, Number.isFinite(rawTtl) ? rawTtl : MAX_TOKEN_TTL_SECONDS),
    );
    return { url, apiKey, apiSecret, ttlSeconds };
  }

  createConsultation(actor: AuthActor, appointmentId: string): Consultation {
    if (actor.role !== 'CLINICIAN' && actor.role !== 'PATIENT') {
      throw new ForbiddenException({
        code: 'FORBIDDEN',
        message: 'Only patients or clinicians can open a consultation',
      });
    }

    // Reuse existing consultation for the same appointment within the same hospital
    for (const existing of this.consultations.values()) {
      if (
        existing.hospital_id === actor.hospitalId &&
        existing.appointment_id === appointmentId &&
        existing.status !== 'ENDED'
      ) {
        return existing;
      }
    }

    const consultation: Consultation = {
      id: randomUUID(),
      hospital_id: actor.hospitalId,
      appointment_id: appointmentId,
      room_name: randomUUID(), // Opaque UUID room name (Report Figure 3)
      status: 'WAITING',
      current_tier: 'TIER_2_AUDIO_ONLY', // Audio-first (ADR-003)
      created_at: new Date().toISOString(),
    };

    this.consultations.set(consultation.id, consultation);
    this.messages.set(consultation.id, []);
    return consultation;
  }

  /**
   * Enforces Report QA-04 / TM-02:
   * Objects in another hospital MUST return a non-disclosing 404, never 403.
   */
  getConsultationForActor(actor: AuthActor, consultationId: string): Consultation {
    const record = this.consultations.get(consultationId);
    if (!record || record.hospital_id !== actor.hospitalId) {
      throw new NotFoundException({
        code: 'NOT_FOUND',
        message: 'Consultation not found',
      });
    }
    return record;
  }

  async mintJoinToken(actor: AuthActor, consultationId: string): Promise<JoinTokenResponse> {
    if (actor.role !== 'CLINICIAN' && actor.role !== 'PATIENT') {
      throw new ForbiddenException({
        code: 'FORBIDDEN',
        message: 'Role is not permitted to join consultations',
      });
    }

    const consultation = this.getConsultationForActor(actor, consultationId);
    const { url, apiKey, apiSecret, ttlSeconds } = this.getLiveKitConfig();

    const token = new AccessToken(apiKey, apiSecret, {
      identity: `${actor.role.toLowerCase()}:${actor.userId}`,
      ttl: ttlSeconds,
      metadata: JSON.stringify({
        role: actor.role,
        hospital_id: actor.hospitalId,
      }),
    });

    // Minimal media grants scoped to ONE room only (Report Table 6)
    token.addGrant({
      roomJoin: true,
      room: consultation.room_name,
      canPublish: true,
      canSubscribe: true,
      canPublishData: false,
    });

    const jwt = await token.toJwt();
    const expiresAt = new Date(Date.now() + ttlSeconds * 1000).toISOString();

    if (consultation.status === 'WAITING') {
      consultation.status = 'IN_PROGRESS';
    }

    return {
      token: jwt,
      livekit_url: url,
      room_name: consultation.room_name,
      expires_at: expiresAt,
      initial_tier: consultation.current_tier,
    };
  }

  updateTier(actor: AuthActor, consultationId: string, tier: ConsultationTier): Consultation {
    const consultation = this.getConsultationForActor(actor, consultationId);
    consultation.current_tier = tier;
    if (tier === 'TIER_3_ASYNC_MESSAGING') {
      consultation.status = 'FALLBACK_MESSAGING';
    } else if (consultation.status === 'FALLBACK_MESSAGING') {
      consultation.status = 'IN_PROGRESS';
    }
    return consultation;
  }

  listMessages(actor: AuthActor, consultationId: string): ConsultationMessage[] {
    this.getConsultationForActor(actor, consultationId);
    return [...(this.messages.get(consultationId) ?? [])];
  }

  createMessage(
    actor: AuthActor,
    consultationId: string,
    input: CreateConsultationMessageRequest,
  ): ConsultationMessage {
    if (actor.role !== 'CLINICIAN' && actor.role !== 'PATIENT') {
      throw new ForbiddenException({
        code: 'FORBIDDEN',
        message: 'Role is not permitted to post consultation messages',
      });
    }

    this.getConsultationForActor(actor, consultationId);
    const list = this.messages.get(consultationId) ?? [];

    // Idempotent on client_message_id (Report Table 5 & TM-04)
    const duplicate = list.find((m) => m.client_message_id === input.client_message_id);
    if (duplicate) {
      return duplicate;
    }

    const message: ConsultationMessage = {
      id: randomUUID(),
      consultation_id: consultationId,
      sender_id: actor.userId,
      client_message_id: input.client_message_id,
      body: input.body,
      created_at: new Date().toISOString(),
    };

    list.push(message);
    this.messages.set(consultationId, list);
    return message;
  }

  async handleLiveKitWebhook(rawBody: string, authHeader?: string): Promise<LiveKitAuditRecord> {
    if (!authHeader) {
      throw new UnauthorizedException({
        code: 'UNAUTHORIZED',
        message: 'Missing LiveKit webhook signature',
      });
    }

    const { apiKey, apiSecret } = this.getLiveKitConfig();
    const receiver = new WebhookReceiver(apiKey, apiSecret);

    let event: Awaited<ReturnType<WebhookReceiver['receive']>>;
    try {
      event = await receiver.receive(rawBody, authHeader);
    } catch {
      throw new BadRequestException({
        code: 'VALIDATION_ERROR',
        message: 'Invalid LiveKit webhook signature',
      });
    }

    const record: LiveKitAuditRecord = {
      id: randomUUID(),
      event: event.event,
      room_name: event.room?.name ?? 'unknown',
      participant_identity: event.participant?.identity,
      received_at: new Date().toISOString(),
    };

    this.auditEvents.push(record);
    // Log metadata only — NEVER clinical text or tokens (TM-09)
    this.logger.log(`LiveKit webhook recorded: event=${record.event} room=${record.room_name}`);
    return record;
  }

  getAuditEvents(): LiveKitAuditRecord[] {
    return [...this.auditEvents];
  }
}
