import {
  AppointmentSchema,
  ConsultationMessageSchema,
  ConsultationSchema,
  ErrorEnvelopeSchema,
  JoinTokenResponseSchema,
  NoteSchema,
  PrescriptionSchema,
  QueueEntrySchema,
  SignInResponseSchema,
  SyncBatchResponseSchema,
  SyncChangesResponseSchema,
  type Appointment,
  type Consultation,
  type ConsultationMessage,
  type CreateConsultationMessageRequest,
  type CreateConsultationRequest,
  type CreateNoteAddendumRequest,
  type ErrorEnvelope,
  type IssuePrescriptionRequest,
  type JoinTokenResponse,
  type Note,
  type Prescription,
  type QueueEntry,
  type SignInResponse,
  type SyncBatchRequest,
  type SyncBatchResponse,
  type SyncChangesResponse,
  type UpdateNoteRequest,
} from '@doc2u/contracts';
import { z } from 'zod';

export class ApiError extends Error {
  readonly status: number;
  readonly envelope: ErrorEnvelope;

  constructor(status: number, envelope: ErrorEnvelope) {
    super(envelope.message);
    this.name = 'ApiError';
    this.status = status;
    this.envelope = envelope;
  }
}

export interface ApiClientConfig {
  baseUrl: string;
  getAuthHeaders?: () => Record<string, string>;
  fetchImpl?: typeof fetch;
}

export class Doc2UApiClient {
  private readonly baseUrl: string;
  private readonly getAuthHeaders: () => Record<string, string>;
  private readonly fetchImpl: typeof fetch;

  constructor(config: ApiClientConfig) {
    this.baseUrl = config.baseUrl.replace(/\/+$/, '');
    this.getAuthHeaders = config.getAuthHeaders ?? (() => ({}));
    // Browsers throw "Illegal invocation" when fetch is called as a method of another object.
    this.fetchImpl = config.fetchImpl ?? ((input, init) => globalThis.fetch(input, init));
  }

  private async request<T>(
    path: string,
    options: {
      method?: string;
      body?: unknown;
      idempotencyKey?: string;
      ifMatch?: string;
      schema: z.ZodType<T>;
    },
  ): Promise<T> {
    const headers: Record<string, string> = {
      Accept: 'application/json',
      ...this.getAuthHeaders(),
    };

    if (options.body !== undefined) {
      headers['Content-Type'] = 'application/json';
    }
    if (options.idempotencyKey) {
      headers['Idempotency-Key'] = options.idempotencyKey;
    }
    if (options.ifMatch) {
      headers['If-Match'] = options.ifMatch;
    }

    let res: Response;
    try {
      res = await this.fetchImpl(`${this.baseUrl}${path}`, {
        method: options.method ?? 'GET',
        headers,
        credentials: 'include',
        body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
      });
    } catch (networkErr) {
      throw new ApiError(0, {
        code: 'INTERNAL_ERROR',
        message: networkErr instanceof Error ? networkErr.message : 'Network request failed',
        request_id: 'offline',
      });
    }

    const json = res.status === 204 ? undefined : await res.json().catch(() => null);

    if (!res.ok) {
      const parsedError = ErrorEnvelopeSchema.safeParse(json);
      if (parsedError.success) {
        throw new ApiError(res.status, parsedError.data);
      }
      throw new ApiError(res.status, {
        code: 'INTERNAL_ERROR',
        message: `HTTP ${res.status}`,
        request_id: 'unknown',
      });
    }

    return options.schema.parse(json);
  }

  /** `platform` is what the user's device list shows. */
  signIn(
    email: string,
    password: string,
    platform: 'WEB' | 'ANDROID' = 'WEB',
    code?: string,
  ): Promise<SignInResponse> {
    return this.request('/auth/login', {
      method: 'POST',
      body: { email, password, platform, code },
      schema: SignInResponseSchema,
    });
  }

  /** Ends the session whose token `getAuthHeaders` sends. */
  signOut(): Promise<void> {
    return this.request('/auth/logout', { method: 'POST', schema: z.void() });
  }

  /** The signed-in patient's own appointments. */
  listAppointments(): Promise<Appointment[]> {
    return this.request('/appointments', { schema: z.array(AppointmentSchema) });
  }

  /** The signed-in clinician's patients on one day, given as YYYY-MM-DD. */
  listQueue(date: string): Promise<QueueEntry[]> {
    return this.request(`/queue?date=${encodeURIComponent(date)}`, {
      schema: z.array(QueueEntrySchema),
    });
  }

  createConsultation(
    input: CreateConsultationRequest,
    idempotencyKey?: string,
  ): Promise<Consultation> {
    return this.request('/consultations', {
      method: 'POST',
      body: input,
      idempotencyKey,
      schema: ConsultationSchema,
    });
  }

  getConsultation(consultationId: string): Promise<Consultation> {
    return this.request(`/consultations/${encodeURIComponent(consultationId)}`, {
      method: 'GET',
      schema: ConsultationSchema,
    });
  }

  getJoinToken(consultationId: string): Promise<JoinTokenResponse> {
    return this.request(`/consultations/${encodeURIComponent(consultationId)}/join-token`, {
      method: 'POST',
      schema: JoinTokenResponseSchema,
    });
  }

  listMessages(consultationId: string): Promise<ConsultationMessage[]> {
    return this.request(`/consultations/${encodeURIComponent(consultationId)}/messages`, {
      method: 'GET',
      schema: z.array(ConsultationMessageSchema),
    });
  }

  sendMessage(
    consultationId: string,
    input: CreateConsultationMessageRequest,
  ): Promise<ConsultationMessage> {
    return this.request(`/consultations/${encodeURIComponent(consultationId)}/messages`, {
      method: 'POST',
      body: input,
      idempotencyKey: input.client_message_id,
      schema: ConsultationMessageSchema,
    });
  }

  getNote(noteId: string): Promise<Note> {
    return this.request(`/notes/${encodeURIComponent(noteId)}`, { schema: NoteSchema });
  }

  /** Rejects with a 412 ApiError when `version` is no longer the current one. */
  updateNote(noteId: string, version: number, input: UpdateNoteRequest): Promise<Note> {
    return this.request(`/notes/${encodeURIComponent(noteId)}`, {
      method: 'PATCH',
      body: input,
      ifMatch: `"${version}"`,
      schema: NoteSchema,
    });
  }

  /** Signs the version the clinician read. Rejects with a 412 ApiError if it changed since. */
  signNote(noteId: string, version: number): Promise<Note> {
    return this.request(`/notes/${encodeURIComponent(noteId)}/sign`, {
      method: 'POST',
      ifMatch: `"${version}"`,
      schema: NoteSchema,
    });
  }

  /** Repeating a call with the same `addendumId` adds the addendum once. */
  addNoteAddendum(
    noteId: string,
    addendumId: string,
    input: CreateNoteAddendumRequest,
  ): Promise<Note> {
    return this.request(`/notes/${encodeURIComponent(noteId)}/addenda`, {
      method: 'POST',
      body: input,
      idempotencyKey: addendumId,
      schema: NoteSchema,
    });
  }

  /** Repeating a call with the same `prescriptionId` issues it once. */
  issuePrescription(
    prescriptionId: string,
    input: IssuePrescriptionRequest,
  ): Promise<Prescription> {
    return this.request('/prescriptions', {
      method: 'POST',
      body: input,
      idempotencyKey: prescriptionId,
      schema: PrescriptionSchema,
    });
  }

  /** What still has to be verified or dispensed in the pharmacist's hospital, oldest first. */
  listPendingPrescriptions(): Promise<Prescription[]> {
    return this.request('/prescriptions', { schema: z.array(PrescriptionSchema) });
  }

  verifyPrescription(prescriptionId: string): Promise<Prescription> {
    return this.request(`/prescriptions/${encodeURIComponent(prescriptionId)}/verify`, {
      method: 'POST',
      schema: PrescriptionSchema,
    });
  }

  dispensePrescription(prescriptionId: string): Promise<Prescription> {
    return this.request(`/prescriptions/${encodeURIComponent(prescriptionId)}/dispense`, {
      method: 'POST',
      schema: PrescriptionSchema,
    });
  }

  submitSyncOperations(batch: SyncBatchRequest): Promise<SyncBatchResponse> {
    return this.request('/sync/operations', {
      method: 'POST',
      body: batch,
      schema: SyncBatchResponseSchema,
    });
  }

  getSyncChanges(cursor: string | null): Promise<SyncChangesResponse> {
    const query = cursor === null ? '' : `?cursor=${encodeURIComponent(cursor)}`;
    return this.request(`/sync/changes${query}`, { schema: SyncChangesResponseSchema });
  }
}
