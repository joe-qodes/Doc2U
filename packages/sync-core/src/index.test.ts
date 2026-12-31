import { describe, expect, it } from 'vitest';
import {
  AdaptiveTierController,
  computeBackoffWithJitterMs,
  InMemoryOutboxQueue,
} from './index';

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

  it('degrades back to audio-only after user manually enables video from initial audio-only mode', () => {
    const controller = new AdaptiveTierController('TIER_2_AUDIO_ONLY');
    controller.setManualAudioOnly(true);

    // Accumulate good samples while locked to manual audio-only
    controller.evaluate({
      timestampMs: 0,
      packetLossPercent: 0,
      rttMs: 40,
      availableBitrateKbps: 1000,
      mediaConnected: true,
    });
    expect(
      controller.evaluate({
        timestampMs: 30_000,
        packetLossPercent: 0,
        rttMs: 40,
        availableBitrateKbps: 1000,
        mediaConnected: true,
      }).tier,
    ).toBe('TIER_2_AUDIO_ONLY');

    // User clicks "Enable Video (Tier 1)"
    expect(controller.setManualAudioOnly(false, true)).toBe('TIER_1_VIDEO_AUDIO');

    // Link degrades -> 3 bad samples MUST degrade back to TIER_2_AUDIO_ONLY
    controller.evaluate({
      timestampMs: 32_000,
      packetLossPercent: 6,
      rttMs: 320,
      availableBitrateKbps: 120,
      mediaConnected: true,
    });
    controller.evaluate({
      timestampMs: 34_000,
      packetLossPercent: 6,
      rttMs: 320,
      availableBitrateKbps: 120,
      mediaConnected: true,
    });
    const degraded = controller.evaluate({
      timestampMs: 36_000,
      packetLossPercent: 6,
      rttMs: 320,
      availableBitrateKbps: 120,
      mediaConnected: true,
    });
    expect(degraded.tier).toBe('TIER_2_AUDIO_ONLY');
    expect(degraded.changed).toBe(true);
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

  it('falls back to Tier 3 async messaging after 15s without media and recovers audio-first', () => {
    const controller = new AdaptiveTierController('TIER_1_VIDEO_AUDIO');

    const immediate = controller.evaluate({
      timestampMs: 0,
      packetLossPercent: 100,
      rttMs: 0,
      availableBitrateKbps: 0,
      mediaConnected: false,
    });
    expect(immediate.tier).toBe('TIER_2_AUDIO_ONLY');

    const fallback = controller.evaluate({
      timestampMs: 15_000,
      packetLossPercent: 100,
      rttMs: 0,
      availableBitrateKbps: 0,
      mediaConnected: false,
    });
    expect(fallback.tier).toBe('TIER_3_ASYNC_MESSAGING');

    const recovered = controller.evaluate({
      timestampMs: 17_000,
      packetLossPercent: 1,
      rttMs: 80,
      availableBitrateKbps: 500,
      mediaConnected: true,
    });
    expect(recovered.tier).toBe('TIER_2_AUDIO_ONLY');
    expect(recovered.changed).toBe(true);
  });

  it('holds low-res video when forceLowResVideo is enabled for clinical visual checks, while still falling back on 15s disconnect', () => {
    const controller = new AdaptiveTierController('TIER_2_AUDIO_ONLY');
    expect(controller.setForceLowResVideo(true)).toBe('TIER_1_VIDEO_AUDIO');

    for (const ts of [2_000, 4_000, 6_000, 8_000]) {
      expect(
        controller.evaluate({
          timestampMs: ts,
          packetLossPercent: 6,
          rttMs: 320,
          availableBitrateKbps: 110,
          mediaConnected: true,
        }).tier,
      ).toBe('TIER_1_VIDEO_AUDIO');
    }

    // Complete 15s outage still safely falls back to Tier 3 messaging
    controller.evaluate({
      timestampMs: 10_000,
      packetLossPercent: 100,
      rttMs: 0,
      availableBitrateKbps: 0,
      mediaConnected: false,
    });
    expect(
      controller.evaluate({
        timestampMs: 25_000,
        packetLossPercent: 100,
        rttMs: 0,
        availableBitrateKbps: 0,
        mediaConnected: false,
      }).tier,
    ).toBe('TIER_3_ASYNC_MESSAGING');

    // Exiting Low-Res Video Check restores normal adaptive degradation on bad samples
    const recoveredController = new AdaptiveTierController('TIER_2_AUDIO_ONLY');
    expect(recoveredController.isForceLowResVideo).toBe(false);
    recoveredController.setForceLowResVideo(true);
    expect(recoveredController.isForceLowResVideo).toBe(true);
    expect(recoveredController.setForceLowResVideo(false)).toBe('TIER_1_VIDEO_AUDIO');
    expect(recoveredController.isForceLowResVideo).toBe(false);

    for (const ts of [2_000, 4_000]) {
      expect(
        recoveredController.evaluate({
          timestampMs: ts,
          packetLossPercent: 6,
          rttMs: 320,
          availableBitrateKbps: 110,
          mediaConnected: true,
        }).tier,
      ).toBe('TIER_1_VIDEO_AUDIO');
    }
    expect(
      recoveredController.evaluate({
        timestampMs: 6_000,
        packetLossPercent: 6,
        rttMs: 320,
        availableBitrateKbps: 110,
        mediaConnected: true,
      }).tier,
    ).toBe('TIER_2_AUDIO_ONLY');
  });

  it('computes bounded exponential backoff with jitter capped at maxMs', () => {
    expect(computeBackoffWithJitterMs(0, 1000, 60000, () => 0)).toBe(1000);
    expect(computeBackoffWithJitterMs(10, 1000, 60000, () => 1)).toBe(60000);
  });

  it('coalesces PENDING drafts, protects IN_FLIGHT ops, and enforces retry backoff window', async () => {
    const queue = new InMemoryOutboxQueue();
    const noteId = '99999999-9999-4999-8999-999999999999';

    const first = await queue.enqueue({
      resource_type: 'NOTE_DRAFT_UPSERT',
      resource_id: noteId,
      base_version: 1,
      payload: { body: 'draft v1' },
    });
    const second = await queue.enqueue({
      resource_type: 'NOTE_DRAFT_UPSERT',
      resource_id: noteId,
      base_version: 1,
      payload: { body: 'draft v2' },
    });

    expect(second.operation_id).toBe(first.operation_id);
    expect((await queue.listPending())[0]?.payload).toEqual({ body: 'draft v2' });

    // Once IN_FLIGHT, neither draft coalescing nor explicit operation_id re-enqueue may overwrite it
    await queue.markInFlight(first.operation_id);
    const attemptedOverwrite = await queue.enqueue({
      operation_id: first.operation_id,
      resource_type: 'NOTE_DRAFT_UPSERT',
      resource_id: noteId,
      base_version: 99,
      payload: { body: 'illegal overwrite' },
    });
    expect(attemptedOverwrite.payload).toEqual({ body: 'draft v2' });

    // Failing schedules exponential backoff; listPending hides it until next_retry_at_ms
    const baseNow = Date.now();
    await queue.markFailed(first.operation_id, 'PENDING', baseNow);
    expect(await queue.listPending(baseNow + 100)).toHaveLength(0);
    expect(await queue.listPending(baseNow + 5_000)).toHaveLength(1);
  });
});
