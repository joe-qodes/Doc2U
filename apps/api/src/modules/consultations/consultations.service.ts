import { randomUUID } from 'node:crypto';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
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
import {
  APPOINTMENT_PARTICIPANTS,
  type AppointmentParticipantsReader,
  SeededAppointmentParticipants,
} from './appointment-participants';
import {
  CONSULTATIONS_REPOSITORY,
  type ConsultationsRepository,
  InMemoryConsultationsRepository,
  type LiveKitAuditRecord,
} from './consultations.repository';

const MAX_TOKEN_TTL_SECONDS = 600; // Report Section 4.4: <= 10 minutes, one room

@Injectable()
export class ConsultationsService {
  private readonly logger = new Logger(ConsultationsService.name);
  private readonly repository: ConsultationsRepository;
  private readonly participants: AppointmentParticipantsReader;

  constructor(
    @Optional()
    @Inject(CONSULTATIONS_REPOSITORY)
    repository?: ConsultationsRepository,
    @Optional()
    @Inject(APPOINTMENT_PARTICIPANTS)
    participants?: AppointmentParticipantsReader,
  ) {
    this.repository = repository ?? new InMemoryConsultationsRepository();
    this.participants = participants ?? new SeededAppointmentParticipants();
  }

  private getLiveKitConfig() {
    const url = (process.env.LIVEKIT_URL ?? 'ws://127.0.0.1:7880').trim();
    const apiKey = (process.env.LIVEKIT_API_KEY ?? 'devkey').trim();
    const apiSecret = (process.env.LIVEKIT_API_SECRET ?? 'secret').trim();
    const rawTtl = Number(process.env.LIVEKIT_TOKEN_TTL_SECONDS ?? MAX_TOKEN_TTL_SECONDS);
    const ttlSeconds = Math.min(
      MAX_TOKEN_TTL_SECONDS,
      Math.max(60, Number.isFinite(rawTtl) ? rawTtl : MAX_TOKEN_TTL_SECONDS),
    );
    return { url, apiKey, apiSecret, ttlSeconds };
  }

  /**
   * Enforces deny-by-default RBAC (TM-03) and device revocation (TM-10)
   * consistently across EVERY consultation & message operation.
   */
  private async assertConsultationParticipant(actor: AuthActor): Promise<void> {
    if (actor.deviceId && (await this.repository.isDeviceRevoked(actor.deviceId))) {
      throw new ForbiddenException({
        code: 'FORBIDDEN',
        message: 'Device access has been revoked',
      });
    }

    if (actor.role !== 'CLINICIAN' && actor.role !== 'PATIENT') {
      throw new ForbiddenException({
        code: 'FORBIDDEN',
        message: 'Only patients or clinicians may access consultations',
      });
    }
  }

  /** TM-01: someone who is not on the appointment gets the same 404 as for a missing record. */
  private async isOnAppointment(actor: AuthActor, appointmentId: string): Promise<boolean> {
    const people = await this.participants.find(actor.hospitalId, appointmentId);
    if (!people) return false;
    return actor.userId === (actor.role === 'PATIENT' ? people.patientId : people.clinicianId);
  }

  async createConsultation(actor: AuthActor, appointmentId: string): Promise<Consultation> {
    await this.assertConsultationParticipant(actor);
    if (!(await this.isOnAppointment(actor, appointmentId))) {
      throw new NotFoundException({
        code: 'NOT_FOUND',
        message: 'Appointment not found',
      });
    }

    return this.repository.findOrCreateActiveByAppointment(
      actor.hospitalId,
      appointmentId,
      () => ({
        id: randomUUID(),
        hospital_id: actor.hospitalId,
        appointment_id: appointmentId,
        room_name: randomUUID(), // Opaque UUID room name (Report Figure 3)
        status: 'WAITING',
        current_tier: 'TIER_2_AUDIO_ONLY', // Audio-first (ADR-003)
        created_at: new Date().toISOString(),
      }),
    );
  }

  /**
   * Enforces Report QA-04 / TM-02 & RBAC (TM-03):
   * - Disallowed roles (ADMIN, PHARMACIST) or revoked devices receive 403 FORBIDDEN.
   * - Objects in another hospital MUST return a non-disclosing 404, never 403.
   */
  async getConsultationForActor(actor: AuthActor, consultationId: string): Promise<Consultation> {
    await this.assertConsultationParticipant(actor);
    const record = await this.repository.findById(actor.hospitalId, consultationId);
    if (!record || !(await this.isOnAppointment(actor, record.appointment_id))) {
      throw new NotFoundException({
        code: 'NOT_FOUND',
        message: 'Consultation not found',
      });
    }
    return record;
  }

  async mintJoinToken(actor: AuthActor, consultationId: string): Promise<JoinTokenResponse> {
    const consultation = await this.getConsultationForActor(actor, consultationId);
    if (consultation.status === 'ENDED') {
      throw new ConflictException({
        code: 'INVALID_STATE',
        message: 'Consultation has already ended',
      });
    }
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
      await this.repository.saveConsultation(consultation);
    }

    return {
      token: jwt,
      livekit_url: url,
      room_name: consultation.room_name,
      expires_at: expiresAt,
      initial_tier: consultation.current_tier,
    };
  }

  async updateTier(
    actor: AuthActor,
    consultationId: string,
    tier: ConsultationTier,
  ): Promise<Consultation> {
    const consultation = await this.getConsultationForActor(actor, consultationId);
    if (consultation.status === 'ENDED') {
      throw new ConflictException({
        code: 'INVALID_STATE',
        message: 'Consultation has already ended',
      });
    }
    consultation.current_tier = tier;
    if (tier === 'TIER_3_ASYNC_MESSAGING') {
      consultation.status = 'FALLBACK_MESSAGING';
    } else if (consultation.status === 'FALLBACK_MESSAGING') {
      consultation.status = 'IN_PROGRESS';
    }
    return this.repository.saveConsultation(consultation);
  }

  async endConsultation(actor: AuthActor, consultationId: string): Promise<Consultation> {
    const consultation = await this.getConsultationForActor(actor, consultationId);
    if (consultation.status === 'ENDED') {
      return consultation;
    }
    consultation.status = 'ENDED';
    return this.repository.saveConsultation(consultation);
  }

  async listMessages(actor: AuthActor, consultationId: string): Promise<ConsultationMessage[]> {
    await this.getConsultationForActor(actor, consultationId);
    return this.repository.listMessages(actor.hospitalId, consultationId);
  }

  async createMessageWithStatus(
    actor: AuthActor,
    consultationId: string,
    input: CreateConsultationMessageRequest,
  ): Promise<{ message: ConsultationMessage; created: boolean }> {
    await this.getConsultationForActor(actor, consultationId);

    const candidate: ConsultationMessage = {
      id: randomUUID(),
      consultation_id: consultationId,
      sender_id: actor.userId,
      client_message_id: input.client_message_id,
      body: input.body,
      created_at: new Date().toISOString(),
    };

    return this.repository.saveMessageIfAbsent(actor.hospitalId, candidate);
  }

  async createMessage(
    actor: AuthActor,
    consultationId: string,
    input: CreateConsultationMessageRequest,
  ): Promise<ConsultationMessage> {
    const { message } = await this.createMessageWithStatus(actor, consultationId, input);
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

    await this.repository.recordWebhookAudit(record);
    // Log metadata only — NEVER clinical text or tokens (TM-09)
    this.logger.log(`LiveKit webhook recorded: event=${record.event} room=${record.room_name}`);
    return record;
  }

  async getAuditEvents(): Promise<LiveKitAuditRecord[]> {
    return this.repository.listWebhookAudits();
  }
}
