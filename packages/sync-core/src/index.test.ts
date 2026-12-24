import { describe, expect, it } from 'vitest';
import { AdaptiveTierController, computeBackoffWithJitterMs } from './index';

describe('@doc2u/sync-core', () => {
  it('drops from video to audio-only after 3 consecutive bad samples (6s <= 10s QA-06 target)', () => {
    const controller = new AdaptiveTierController('TIER_1_VIDEO_AUDIO');

    expect(
      controller.evaluate({
        timestampMs: 2_000,
        packetLossPercent: 5,
        rttMs: 300,
        availableBitrateKbps: 150,
        mediaConnected: true,
      }).tier,
    ).toBe('TIER_1_VIDEO_AUDIO');

    expect(
      controller.evaluate({
        timestampMs: 4_000,
        packetLossPercent: 5,
        rttMs: 300,
        availableBitrateKbps: 150,
        mediaConnected: true,
      }).tier,
    ).toBe('TIER_1_VIDEO_AUDIO');

    const third = controller.evaluate({
      timestampMs: 6_000,
      packetLossPercent: 5,
      rttMs: 300,
      availableBitrateKbps: 150,
      mediaConnected: true,
    });
    expect(third.tier).toBe('TIER_2_AUDIO_ONLY');
    expect(third.changed).toBe(true);
  });

  it('waits 20s of stable samples before upgrading audio-only back to video', () => {
    const controller = new AdaptiveTierController('TIER_2_AUDIO_ONLY');

    controller.evaluate({
      timestampMs: 0,
      packetLossPercent: 0.5,
      rttMs: 60,
      availableBitrateKbps: 800,
      mediaConnected: true,
    });

    expect(
      controller.evaluate({
        timestampMs: 18_000,
        packetLossPercent: 0.5,
        rttMs: 60,
        availableBitrateKbps: 800,
        mediaConnected: true,
      }).tier,
    ).toBe('TIER_2_AUDIO_ONLY');

    expect(
      controller.evaluate({
        timestampMs: 20_000,
        packetLossPercent: 0.5,
        rttMs: 60,
        availableBitrateKbps: 800,
        mediaConnected: true,
      }).tier,
    ).toBe('TIER_1_VIDEO_AUDIO');
  });

  it('falls back to Tier 3 async messaging after 15s without media', () => {
    const controller = new AdaptiveTierController('TIER_2_AUDIO_ONLY');

    controller.evaluate({
      timestampMs: 0,
      packetLossPercent: 100,
      rttMs: 0,
      availableBitrateKbps: 0,
      mediaConnected: false,
    });

    const fallback = controller.evaluate({
      timestampMs: 15_000,
      packetLossPercent: 100,
      rttMs: 0,
      availableBitrateKbps: 0,
      mediaConnected: false,
    });
    expect(fallback.tier).toBe('TIER_3_ASYNC_MESSAGING');
    expect(fallback.changed).toBe(true);
  });

  it('computes bounded exponential backoff with jitter', () => {
    expect(computeBackoffWithJitterMs(0, 1000, 60000, () => 0)).toBe(1000);
    expect(computeBackoffWithJitterMs(10, 1000, 60000, () => 0)).toBe(60000);
  });
});
