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
  const exp = Math.min(maxMs, baseMs * 2 ** Math.max(0, attempt));
  const jitter = exp * 0.25 * random();
  return Math.round(exp + jitter);
}

// ============================================================================
// Adaptive Consultation Tier State Machine (Alfred's QA-06 Hysteresis Policy)
// ============================================================================

export interface NetworkStatsSample {
  timestampMs: number;
  packetLossPercent: number;
  rttMs: number;
  availableBitrateKbps: number;
  mediaConnected: boolean;
}

export class AdaptiveTierController {
  private currentTier: ConsultationTier;
  private consecutiveBadSamples = 0;
  private goodSinceMs: number | null = null;
  private disconnectedSinceMs: number | null = null;
  private manualAudioOnly = false;

  constructor(
    initialTier: ConsultationTier = 'TIER_2_AUDIO_ONLY',
    private readonly policy = DEFAULT_TIER_POLICY,
  ) {
    this.currentTier = initialTier;
  }

  get tier(): ConsultationTier {
    return this.currentTier;
  }

  setManualAudioOnly(enabled: boolean): ConsultationTier {
    this.manualAudioOnly = enabled;
    if (enabled && this.currentTier === 'TIER_1_VIDEO_AUDIO') {
      this.currentTier = 'TIER_2_AUDIO_ONLY';
      this.goodSinceMs = null;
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
      } else if (this.currentTier === 'TIER_1_VIDEO_AUDIO') {
        this.currentTier = 'TIER_2_AUDIO_ONLY';
      }
      return { tier: this.currentTier, changed: this.currentTier !== previous };
    }

    // Media is connected again
    this.disconnectedSinceMs = null;
    if (this.currentTier === 'TIER_3_ASYNC_MESSAGING') {
      // Audio-first recovery
      this.currentTier = 'TIER_2_AUDIO_ONLY';
      this.consecutiveBadSamples = 0;
      this.goodSinceMs = sample.timestampMs;
      return { tier: this.currentTier, changed: true };
    }

    const isBad =
      sample.packetLossPercent >= this.policy.maxPacketLossPercent ||
      sample.rttMs >= this.policy.maxRttMs ||
      sample.availableBitrateKbps < this.policy.minAvailableBitrateKbps;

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
      if (this.goodSinceMs === null) {
        this.goodSinceMs = sample.timestampMs;
      }

      if (
        !this.manualAudioOnly &&
        this.currentTier === 'TIER_2_AUDIO_ONLY' &&
        sample.timestampMs - this.goodSinceMs >= this.policy.upgradeStableDurationMs
      ) {
        this.currentTier = 'TIER_1_VIDEO_AUDIO';
      }
    }

    return { tier: this.currentTier, changed: this.currentTier !== previous };
  }
}
