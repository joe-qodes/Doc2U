import { DEFAULT_TIER_POLICY, type ConsultationTier } from '@doc2u/contracts';

export * from './outbox';
export * from './outbox-queue';
export * from './sync-engine';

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
