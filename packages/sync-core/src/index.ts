import {
  DEFAULT_TIER_POLICY,
  type ConsultationTier,
  type SyncOperationRequest,
} from '@doc2u/contracts';

// ============================================================================
// Outbox & Backoff Primitives (Shared by Jonathan's sync & Alfred's Tier 3 fallback)
// ============================================================================

export type OutboxItemStatus = 'PENDING' | 'IN_FLIGHT' | 'ACKNOWLEDGED' | 'CONFLICT' | 'REJECTED';

export interface OutboxRecord {
  operation_id: string;
  resource_type: SyncOperationRequest['resource_type'];
  resource_id: string;
  base_version: number;
  payload: Record<string, unknown>;
  status: OutboxItemStatus;
  attempts: number;
  created_at_ms: number;
  next_retry_at_ms: number;
}

export function computeBackoffWithJitterMs(
  attempt: number,
  baseMs = 1_000,
  maxMs = 60_000,
  random = Math.random,
): number {
  const clampedRandom = Math.min(1, Math.max(0, random()));
  const exp = Math.min(maxMs, baseMs * 2 ** Math.max(0, attempt));
  const jitter = exp * 0.25 * clampedRandom;
  return Math.min(maxMs, Math.round(exp + jitter));
}

/**
 * Shared Outbox interface (SOLID Dependency Inversion):
 * - Alfred's Tier 3 fallback chat programs against OutboxQueue using InMemoryOutboxQueue in dev.
 * - Jonathan's encrypted Dexie (web) and SQLCipher (Android) outboxes implement OutboxQueue.
 */
export interface OutboxQueue {
  enqueue(
    input: Omit<SyncOperationRequest, 'operation_id'> & { operation_id?: string },
  ): Promise<OutboxRecord>;
  listPending(nowMs?: number): Promise<OutboxRecord[]>;
  markInFlight(operationId: string): Promise<void>;
  markAcknowledged(operationId: string): Promise<void>;
  markFailed(operationId: string, status?: 'PENDING' | 'CONFLICT' | 'REJECTED'): Promise<void>;
}

export class InMemoryOutboxQueue implements OutboxQueue {
  private readonly records = new Map<string, OutboxRecord>();
  private counter = 0;

  async enqueue(
    input: Omit<SyncOperationRequest, 'operation_id'> & { operation_id?: string },
  ): Promise<OutboxRecord> {
    // Never overwrite an operation that already exists and is IN_FLIGHT or ACKNOWLEDGED
    if (input.operation_id) {
      const existingById = this.records.get(input.operation_id);
      if (existingById) {
        if (existingById.status === 'IN_FLIGHT' || existingById.status === 'ACKNOWLEDGED') {
          return { ...existingById, payload: { ...existingById.payload } };
        }
        existingById.base_version = input.base_version;
        existingById.payload = { ...input.payload };
        existingById.status = 'PENDING';
        return { ...existingById, payload: { ...existingById.payload } };
      }
    }

    // Build Plan p. 10: Keep one waiting (PENDING) operation per draft and update it;
    // NEVER mutate an operation that is already IN_FLIGHT.
    if (input.resource_type === 'NOTE_DRAFT_UPSERT') {
      for (const existing of this.records.values()) {
        if (
          existing.resource_type === input.resource_type &&
          existing.resource_id === input.resource_id &&
          existing.status === 'PENDING'
        ) {
          existing.base_version = input.base_version;
          existing.payload = { ...input.payload };
          return { ...existing, payload: { ...existing.payload } };
        }
      }
    }

    this.counter += 1;
    const now = Date.now();
    const opId =
      input.operation_id ??
      `00000000-0000-4000-8000-${String(this.counter).padStart(12, '0')}`;
    const record: OutboxRecord = {
      operation_id: opId,
      resource_type: input.resource_type,
      resource_id: input.resource_id,
      base_version: input.base_version,
      payload: { ...input.payload },
      status: 'PENDING',
      attempts: 0,
      created_at_ms: now,
      next_retry_at_ms: now,
    };
    this.records.set(opId, record);
    return { ...record, payload: { ...record.payload } };
  }

  async listPending(nowMs = Date.now()): Promise<OutboxRecord[]> {
    return [...this.records.values()]
      .filter((r) => r.status === 'PENDING' && r.next_retry_at_ms <= nowMs)
      .sort((a, b) => a.created_at_ms - b.created_at_ms)
      .map((r) => ({ ...r, payload: { ...r.payload } }));
  }

  async markInFlight(operationId: string): Promise<void> {
    const rec = this.records.get(operationId);
    if (rec && rec.status === 'PENDING') {
      rec.status = 'IN_FLIGHT';
      rec.attempts += 1;
    }
  }

  async markAcknowledged(operationId: string): Promise<void> {
    const rec = this.records.get(operationId);
    if (rec) {
      rec.status = 'ACKNOWLEDGED';
    }
  }

  async markFailed(
    operationId: string,
    status: 'PENDING' | 'CONFLICT' | 'REJECTED' = 'PENDING',
    nowMs = Date.now(),
  ): Promise<void> {
    const rec = this.records.get(operationId);
    if (rec) {
      rec.status = status;
      if (status === 'PENDING') {
        rec.next_retry_at_ms = nowMs + computeBackoffWithJitterMs(rec.attempts);
      }
    }
  }
}

// ============================================================================
// Adaptive Consultation Tier State Machine (Alfred's QA-06 Hysteresis Policy)
// ============================================================================

export interface NetworkStatsSample {
  timestampMs: number;
  packetLossPercent: number;
  rttMs: number;
  /** null when the browser gives no bandwidth estimate (Firefox): unknown, not slow. */
  availableBitrateKbps: number | null;
  mediaConnected: boolean;
}

export class AdaptiveTierController {
  private currentTier: ConsultationTier;
  private consecutiveBadSamples = 0;
  private goodSinceMs: number | null = null;
  private disconnectedSinceMs: number | null = null;
  private manualAudioOnly = false;
  private forceLowResVideo = false;

  constructor(
    initialTier: ConsultationTier = 'TIER_2_AUDIO_ONLY',
    private readonly policy = DEFAULT_TIER_POLICY,
  ) {
    this.currentTier = initialTier;
  }

  get tier(): ConsultationTier {
    return this.currentTier;
  }

  get isManualAudioOnly(): boolean {
    return this.manualAudioOnly;
  }

  get isForceLowResVideo(): boolean {
    return this.forceLowResVideo;
  }

  /**
   * Synchronizes explicit user-initiated tier toggles (e.g., user clicks
   * "Enable Video" vs "Audio-Only"). When manualAudioOnly is turned OFF
   * to enter video mode, currentTier updates to TIER_1_VIDEO_AUDIO so
   * subsequent bad network samples can properly degrade back to audio-only.
   */
  setManualAudioOnly(enabled: boolean, promoteToVideoWhenDisabled = false): ConsultationTier {
    this.manualAudioOnly = enabled;
    if (enabled) {
      this.forceLowResVideo = false;
    }
    this.goodSinceMs = null;
    this.consecutiveBadSamples = 0;

    if (enabled && this.currentTier === 'TIER_1_VIDEO_AUDIO') {
      this.currentTier = 'TIER_2_AUDIO_ONLY';
    } else if (!enabled && promoteToVideoWhenDisabled && this.currentTier === 'TIER_2_AUDIO_ONLY') {
      this.currentTier = 'TIER_1_VIDEO_AUDIO';
    }
    return this.currentTier;
  }

  /**
   * Clinical visual-check override for weak/rural 3G links: keeps lowest-layer
   * video active even when normal adaptive policy would drop to audio-only,
   * while still falling back to Tier 3 if media completely disconnects for 15s.
   */
  setForceLowResVideo(enabled: boolean): ConsultationTier {
    this.forceLowResVideo = enabled;
    this.goodSinceMs = null;
    this.consecutiveBadSamples = 0;
    if (enabled) {
      this.manualAudioOnly = false;
      this.currentTier = 'TIER_1_VIDEO_AUDIO';
    }
    return this.currentTier;
  }

  evaluate(sample: NetworkStatsSample): { tier: ConsultationTier; changed: boolean } {
    const previous = this.currentTier;

    if (!sample.mediaConnected) {
      this.goodSinceMs = null;
      this.consecutiveBadSamples += 1;
      if (this.disconnectedSinceMs === null) {
        this.disconnectedSinceMs = sample.timestampMs;
      }
      if (sample.timestampMs - this.disconnectedSinceMs >= this.policy.noMediaFallbackTimeoutMs) {
        this.currentTier = 'TIER_3_ASYNC_MESSAGING';
      } else if (!this.forceLowResVideo && this.currentTier === 'TIER_1_VIDEO_AUDIO') {
        this.currentTier = 'TIER_2_AUDIO_ONLY';
      }
      return { tier: this.currentTier, changed: this.currentTier !== previous };
    }

    // Media is connected again
    this.disconnectedSinceMs = null;
    if (this.currentTier === 'TIER_3_ASYNC_MESSAGING') {
      if (this.forceLowResVideo) {
        this.currentTier = 'TIER_1_VIDEO_AUDIO';
        this.consecutiveBadSamples = 0;
        this.goodSinceMs = null;
        return { tier: this.currentTier, changed: true };
      }
      // Audio-first recovery
      this.currentTier = 'TIER_2_AUDIO_ONLY';
      this.consecutiveBadSamples = 0;
      this.goodSinceMs = this.manualAudioOnly ? null : sample.timestampMs;
      return { tier: this.currentTier, changed: true };
    }

    if (this.forceLowResVideo) {
      this.currentTier = 'TIER_1_VIDEO_AUDIO';
      this.consecutiveBadSamples = 0;
      this.goodSinceMs = null;
      return { tier: this.currentTier, changed: this.currentTier !== previous };
    }

    const isBad =
      sample.packetLossPercent >= this.policy.maxPacketLossPercent ||
      sample.rttMs >= this.policy.maxRttMs ||
      (sample.availableBitrateKbps !== null &&
        sample.availableBitrateKbps < this.policy.minAvailableBitrateKbps);

    if (isBad) {
      this.consecutiveBadSamples += 1;
      this.goodSinceMs = null;

      if (
        this.currentTier === 'TIER_1_VIDEO_AUDIO' &&
        this.consecutiveBadSamples >= this.policy.degradeConsecutiveBadSamples
      ) {
        this.currentTier = 'TIER_2_AUDIO_ONLY';
      }
    } else {
      this.consecutiveBadSamples = 0;
      if (!this.manualAudioOnly) {
        if (this.goodSinceMs === null) {
          this.goodSinceMs = sample.timestampMs;
        }
        if (
          this.currentTier === 'TIER_2_AUDIO_ONLY' &&
          sample.timestampMs - this.goodSinceMs >= this.policy.upgradeStableDurationMs
        ) {
          this.currentTier = 'TIER_1_VIDEO_AUDIO';
        }
      } else {
        this.goodSinceMs = null;
      }
    }

    return { tier: this.currentTier, changed: this.currentTier !== previous };
  }
}

export * from './telemetry';
