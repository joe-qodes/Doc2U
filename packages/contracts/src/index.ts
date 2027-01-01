import { z } from 'zod';

// ============================================================================
// Core Roles & Standardized Error Envelope (Section 5 of Technical Report)
// ============================================================================

export const RoleSchema = z.enum(['PATIENT', 'CLINICIAN', 'PHARMACIST', 'ADMIN']);
export type Role = z.infer<typeof RoleSchema>;

export const ErrorCodeSchema = z.enum([
  'UNAUTHORIZED',
  'MFA_REQUIRED',
  'FORBIDDEN',
  'NOT_FOUND',
  'VALIDATION_ERROR',
  'SLOT_UNAVAILABLE',
  'VERSION_CONFLICT',
  'PRECONDITION_REQUIRED',
  'INVALID_STATE',
  'PAYLOAD_TOO_LARGE',
  'RATE_LIMITED',
  'SYNC_RESYNC_REQUIRED',
  'INTERNAL_ERROR',
]);
export type ErrorCode = z.infer<typeof ErrorCodeSchema>;

export const ErrorEnvelopeSchema = z.object({
  code: ErrorCodeSchema,
  message: z.string(),
  request_id: z.string(),
});
export type ErrorEnvelope = z.infer<typeof ErrorEnvelopeSchema>;

// ============================================================================
// Teleconsultation & Adaptive Tier Contracts (Alfred's Track)
// ============================================================================

export const ConsultationTierSchema = z.enum([
  'TIER_1_VIDEO_AUDIO',
  'TIER_2_AUDIO_ONLY',
  'TIER_3_ASYNC_MESSAGING',
]);
export type ConsultationTier = z.infer<typeof ConsultationTierSchema>;

export const ConsultationStatusSchema = z.enum([
  'WAITING',
  'IN_PROGRESS',
  'FALLBACK_MESSAGING',
  'ENDED',
]);
export type ConsultationStatus = z.infer<typeof ConsultationStatusSchema>;

export const CreateConsultationRequestSchema = z.object({
  appointment_id: z.string().uuid(),
});
export type CreateConsultationRequest = z.infer<typeof CreateConsultationRequestSchema>;

export const ConsultationSchema = z.object({
  id: z.string().uuid(),
  hospital_id: z.string().uuid(),
  appointment_id: z.string().uuid(),
  room_name: z.string().uuid(),
  status: ConsultationStatusSchema,
  current_tier: ConsultationTierSchema,
  created_at: z.string().datetime(),
});
export type Consultation = z.infer<typeof ConsultationSchema>;

export const JoinTokenResponseSchema = z.object({
  token: z.string().min(1),
  livekit_url: z.string().url(),
  room_name: z.string().uuid(),
  expires_at: z.string().datetime(),
  initial_tier: ConsultationTierSchema,
});
export type JoinTokenResponse = z.infer<typeof JoinTokenResponseSchema>;

export const CreateConsultationMessageRequestSchema = z.object({
  client_message_id: z.string().uuid(),
  body: z.string().trim().min(1).max(2000),
});
export type CreateConsultationMessageRequest = z.infer<
  typeof CreateConsultationMessageRequestSchema
>;

export const ConsultationMessageSchema = z.object({
  id: z.string().uuid(),
  consultation_id: z.string().uuid(),
  sender_id: z.string().uuid(),
  client_message_id: z.string().uuid(),
  body: z.string(),
  created_at: z.string().datetime(),
});
export type ConsultationMessage = z.infer<typeof ConsultationMessageSchema>;

// ============================================================================
// WebSocket Events (/ws) — NEVER carry clinical text (Report Section 5)
// ============================================================================

export const ClientWsEventSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('consultation.subscribe'),
    consultation_id: z.string().uuid(),
  }),
  z.object({
    type: z.literal('consultation.ready'),
    consultation_id: z.string().uuid(),
  }),
  z.object({
    type: z.literal('consultation.tier'),
    consultation_id: z.string().uuid(),
    tier: ConsultationTierSchema,
  }),
  z.object({
    type: z.literal('consultation.end'),
    consultation_id: z.string().uuid(),
  }),
]);
export type ClientWsEvent = z.infer<typeof ClientWsEventSchema>;

export const ServerWsEventSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('consultation.state'),
    consultation_id: z.string().uuid(),
    status: ConsultationStatusSchema,
    ready_participant_count: z.number().int().nonnegative(),
  }),
  z.object({
    type: z.literal('consultation.tier'),
    consultation_id: z.string().uuid(),
    tier: ConsultationTierSchema,
  }),
  z.object({
    type: z.literal('message.delivered'),
    consultation_id: z.string().uuid(),
    message_id: z.string().uuid(),
    client_message_id: z.string().uuid(),
  }),
  z.object({
    type: z.literal('appointment.updated'),
    appointment_id: z.string().uuid(),
    status: z.string(),
  }),
  z.object({
    type: z.literal('error'),
    code: ErrorCodeSchema,
    message: z.string(),
  }),
]);
export type ServerWsEvent = z.infer<typeof ServerWsEventSchema>;

// ============================================================================
// Offline Sync & Clinical Note Primitives (Shared with Jonathan & Godfred)
// ============================================================================

export const SyncOperationTypeSchema = z.enum([
  'NOTE_DRAFT_UPSERT',
  'CONSULTATION_MESSAGE_CREATE',
  'APPOINTMENT_BOOK_REQUEST',
]);
export type SyncOperationType = z.infer<typeof SyncOperationTypeSchema>;

export const SyncOperationRequestSchema = z.object({
  operation_id: z.string().uuid(),
  resource_type: SyncOperationTypeSchema,
  resource_id: z.string().uuid(),
  base_version: z.number().int().nonnegative(),
  payload: z.record(z.string(), z.unknown()),
});
export type SyncOperationRequest = z.infer<typeof SyncOperationRequestSchema>;

export const SyncBatchRequestSchema = z.object({
  operations: z.array(SyncOperationRequestSchema).min(1).max(50),
});
export type SyncBatchRequest = z.infer<typeof SyncBatchRequestSchema>;

/** Report Section 4.2: a batch carries at most 50 operations or 256 KB. */
export const SYNC_LIMITS = {
  maxOperations: 50,
  maxBatchBytes: 256 * 1024,
  changesPageSize: 50,
} as const;

export const NOTE_BODY_MAX_LENGTH = 20_000;

export const NoteStatusSchema = z.enum(['DRAFT', 'SIGNED']);
export type NoteStatus = z.infer<typeof NoteStatusSchema>;

/** A correction or late entry. Signed notes never change, so additions are kept beside them. */
export const NoteAddendumSchema = z.object({
  id: z.string().uuid(),
  author_id: z.string().uuid(),
  body: z.string().min(1).max(NOTE_BODY_MAX_LENGTH),
  created_at: z.string().datetime(),
});
export type NoteAddendum = z.infer<typeof NoteAddendumSchema>;

export const NoteSchema = z.object({
  id: z.string().uuid(),
  hospital_id: z.string().uuid(),
  consultation_id: z.string().uuid(),
  author_id: z.string().uuid(),
  status: NoteStatusSchema,
  body: z.string().max(NOTE_BODY_MAX_LENGTH),
  version: z.number().int().positive(),
  updated_at: z.string().datetime(),
  /** Null while the note is a draft. */
  signed_at: z.string().datetime().nullable(),
  /** Oldest first. Empty while the note is a draft. */
  addenda: z.array(NoteAddendumSchema),
});
export type Note = z.infer<typeof NoteSchema>;

/** Payload of a NOTE_DRAFT_UPSERT. A base_version of 0 means "create". */
export const NoteDraftPayloadSchema = z.object({
  consultation_id: z.string().uuid(),
  body: z.string().max(NOTE_BODY_MAX_LENGTH),
});
export type NoteDraftPayload = z.infer<typeof NoteDraftPayloadSchema>;

/** PATCH /notes/{id}, sent with If-Match. */
export const UpdateNoteRequestSchema = z.object({
  body: z.string().max(NOTE_BODY_MAX_LENGTH),
});
export type UpdateNoteRequest = z.infer<typeof UpdateNoteRequestSchema>;

/** POST /notes/{id}/addenda. The Idempotency-Key header becomes the addendum's id. */
export const CreateNoteAddendumRequestSchema = z.object({
  body: z.string().trim().min(1).max(NOTE_BODY_MAX_LENGTH),
});
export type CreateNoteAddendumRequest = z.infer<typeof CreateNoteAddendumRequestSchema>;

/** Every operation in a batch gets its own outcome, so one conflict cannot block the rest. */
export const SyncOperationResultSchema = z.discriminatedUnion('outcome', [
  z.object({
    outcome: z.literal('APPLIED'),
    operation_id: z.string().uuid(),
    version: z.number().int().positive(),
  }),
  z.object({
    outcome: z.literal('CONFLICT'),
    operation_id: z.string().uuid(),
    /** The server's copy, so the user can compare both versions and merge. */
    current: NoteSchema,
  }),
  z.object({
    outcome: z.literal('REJECTED'),
    operation_id: z.string().uuid(),
    code: ErrorCodeSchema,
    message: z.string(),
  }),
]);
export type SyncOperationResult = z.infer<typeof SyncOperationResultSchema>;

export const SyncBatchResponseSchema = z.object({
  results: z.array(SyncOperationResultSchema),
});
export type SyncBatchResponse = z.infer<typeof SyncBatchResponseSchema>;

export const SyncChangeSchema = z.object({
  resource_type: z.literal('NOTE'),
  note: NoteSchema,
});
export type SyncChange = z.infer<typeof SyncChangeSchema>;

export const SyncChangesResponseSchema = z.object({
  changes: z.array(SyncChangeSchema),
  next_cursor: z.string(),
  has_more: z.boolean(),
});
export type SyncChangesResponse = z.infer<typeof SyncChangesResponseSchema>;

// ============================================================================
// Prescriptions: ISSUED -> VERIFIED -> DISPENSED, online only (Jonathan's Track)
// ============================================================================

export const PrescriptionStatusSchema = z.enum(['ISSUED', 'VERIFIED', 'DISPENSED']);
export type PrescriptionStatus = z.infer<typeof PrescriptionStatusSchema>;

export const PrescriptionItemSchema = z.object({
  medicine: z.string().trim().min(1).max(200),
  dose: z.string().trim().min(1).max(100),
  frequency: z.string().trim().min(1).max(100),
  duration_days: z.number().int().min(1).max(365),
});
export type PrescriptionItem = z.infer<typeof PrescriptionItemSchema>;

export const PrescriptionSchema = z.object({
  id: z.string().uuid(),
  hospital_id: z.string().uuid(),
  consultation_id: z.string().uuid(),
  prescriber_id: z.string().uuid(),
  items: z.array(PrescriptionItemSchema).min(1),
  status: PrescriptionStatusSchema,
  version: z.number().int().positive(),
  issued_at: z.string().datetime(),
});
export type Prescription = z.infer<typeof PrescriptionSchema>;

/** POST /prescriptions. The Idempotency-Key header becomes the prescription's id. */
export const IssuePrescriptionRequestSchema = z.object({
  consultation_id: z.string().uuid(),
  items: z.array(PrescriptionItemSchema).min(1).max(20),
});
export type IssuePrescriptionRequest = z.infer<typeof IssuePrescriptionRequestSchema>;

// ============================================================================
// Sign-in, Appointments & Queue as the clients read them
// ============================================================================

export const SignInResponseSchema = z.object({
  access_token: z.string().min(1),
  role: RoleSchema,
});
export type SignInResponse = z.infer<typeof SignInResponseSchema>;

/** The API sends PostgreSQL's own format, "2026-12-31 08:00:00+00", which not every phone reads. */
const DatabaseTimeSchema = z
  .string()
  .transform((value) => value.replace(' ', 'T').replace(/([+-]\d{2})$/, '$1:00'))
  .pipe(z.string().datetime({ offset: true }))
  .transform((value) => new Date(value).toISOString());

export const AppointmentSchema = z.object({
  id: z.string().uuid(),
  status: z.string(),
  version: z.number().int().positive(),
  start_at: DatabaseTimeSchema,
});
export type Appointment = z.infer<typeof AppointmentSchema>;

export const QueueEntrySchema = z.object({
  /** The appointment's id. */
  id: z.string().uuid(),
  start_at: DatabaseTimeSchema,
  patient_number: z.string(),
});
export type QueueEntry = z.infer<typeof QueueEntrySchema>;

// ============================================================================
// Adaptive Tier Thresholds (Build Plan Page 12 — starting values for QA-06)
// ============================================================================

export const DEFAULT_TIER_POLICY = {
  sampleIntervalMs: 2_000,
  degradeConsecutiveBadSamples: 3,
  maxPacketLossPercent: 4,
  maxRttMs: 250,
  minAvailableBitrateKbps: 160,
  upgradeStableDurationMs: 20_000,
  noMediaFallbackTimeoutMs: 15_000,
} as const;

// ============================================================================
// Shared Seeded Development UUIDs (Used Across All 3 Tracks)
// ============================================================================

export const SEED_IDS = {
  HOSPITAL_A_ID: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  HOSPITAL_B_ID: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
  CLINICIAN_A_ID: '11111111-1111-4111-8111-111111111111',
  PATIENT_A_ID: '22222222-2222-4222-8222-222222222222',
  PHARMACIST_A_ID: '77777777-7777-4777-8777-777777777777',
  ADMIN_A_ID: '88888888-8888-4888-8888-888888888888',
  APPOINTMENT_A_ID: '33333333-3333-4333-8333-333333333333',
} as const;
