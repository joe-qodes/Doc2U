import { describe, expect, it, vi } from 'vitest';
import { AdaptiveTierController, InMemoryOutboxQueue } from './index';
import {
  flushOutboxQueue,
  parseWebRtcStatsReports,
  Qa06MetricsRecorder,
  type RawWebRtcStatsEntry,
} from './telemetry';

function makeReport(entries: RawWebRtcStatsEntry[]) {
  return {
    forEach(cb: (entry: RawWebRtcStatsEntry) => void) {
      for (const e of entries) cb(e);
    },
  };
}

describe('@doc2u/sync-core telemetry & QA-06 recorder', () => {
  it('deduplicates shared stats entries and computes delta packet loss without sticking on old spikes', () => {
    const r0 = makeReport([
      {
        id: 'in-audio-1',
        type: 'inbound-rtp',
        kind: 'audio',
        packetsReceived: 100,
        packetsLost: 0,
        bytesReceived: 10_000,
        jitter: 0.015,
      },
      {
        id: 'pair-1',
        type: 'candidate-pair',
        nominated: true,
        state: 'succeeded',
        currentRoundTripTime: 0.08,
        availableOutgoingBitrate: 500_000,
      },
    ]);

    const s0 = parseWebRtcStatsReports([r0, r0], null, 0, true);
    expect(s0.packetsReceived).toBe(100); // Deduplicated across two track reports!
    expect(s0.rttMs).toBe(80);
    expect(s0.availableBitrateKbps).toBe(500);
    expect(s0.jitterMs).toBe(15);

    // Burst of 5 lost out of 100 new packets -> 5% loss (bad sample)
    const r1 = makeReport([
      {
        id: 'in-audio-1',
        type: 'inbound-rtp',
        kind: 'audio',
        packetsReceived: 195,
        packetsLost: 5,
        bytesReceived: 20_000,
      },
      {
        id: 'pair-1',
        type: 'candidate-pair',
        nominated: true,
        currentRoundTripTime: 0.3,
        availableOutgoingBitrate: 150_000,
      },
    ]);
    const s1 = parseWebRtcStatsReports([r1], s0, 2_000, true);
    expect(s1.packetLossPercent).toBe(5);
    expect(s1.rttMs).toBe(300);
    expect(s1.availableBitrateKbps).toBe(150);

    // Recovery interval: 0 new lost packets -> delta loss drops immediately back to 0%
    const r2 = makeReport([
      {
        id: 'in-audio-1',
        type: 'inbound-rtp',
        kind: 'audio',
        packetsReceived: 295,
        packetsLost: 5,
        bytesReceived: 30_000,
      },
      {
        id: 'pair-1',
        type: 'candidate-pair',
        nominated: true,
        currentRoundTripTime: 0.06,
        availableOutgoingBitrate: 800_000,
      },
    ]);
    const s2 = parseWebRtcStatsReports([r2], s1, 4_000, true);
    expect(s2.packetLossPercent).toBe(0);
    expect(s2.rttMs).toBe(60);
    expect(s2.availableBitrateKbps).toBe(800);
  });

  it('falls back to throughput-derived kbps and remote-inbound RTT when BWE is missing', () => {
    const base = parseWebRtcStatsReports(
      [
        makeReport([
          { id: 'in-1', type: 'inbound-rtp', kind: 'audio', bytesReceived: 10_000, packetsReceived: 50 },
        ]),
      ],
      null,
      0,
      true,
    );

    const next = parseWebRtcStatsReports(
      [
        makeReport([
          {
            id: 'in-1',
            type: 'inbound-rtp',
            kind: 'audio',
            bytesReceived: 35_000, // +25,000 bytes in 2s = 100 kbps
            packetsReceived: 100,
          },
          { id: 'rem-1', type: 'remote-inbound-rtp', roundTripTime: 0.14 },
        ]),
      ],
      base,
      2_000,
      true,
    );

    expect(next.availableBitrateKbps).toBe(100);
    expect(next.rttMs).toBe(140);
  });

  it('records QA-06 summary metrics (degrade latency <= 10s, intelligible >= 90%) and escapes CSV', () => {
    const controller = new AdaptiveTierController('TIER_1_VIDEO_AUDIO');
    const recorder = new Qa06MetricsRecorder();

    const samples = [
      { ts: 0, loss: 0.5, rtt: 50, kbps: 700, connected: true, rx: 0, freeze: 0, note: 'baseline' },
      { ts: 2_000, loss: 5, rtt: 300, kbps: 150, connected: true, rx: 40_000, freeze: 0.2, note: 'throttle "150k,5%"' },
      { ts: 4_000, loss: 5, rtt: 300, kbps: 150, connected: true, rx: 75_000, freeze: 0.4, note: '' },
      { ts: 6_000, loss: 5, rtt: 300, kbps: 150, connected: true, rx: 110_000, freeze: 0.4, note: '' },
      { ts: 8_000, loss: 5, rtt: 300, kbps: 150, connected: true, rx: 145_000, freeze: 0.4, note: '' },
    ];

    let prev = null;
    for (const s of samples) {
      const result = controller.evaluate({
        timestampMs: s.ts,
        packetLossPercent: s.loss,
        rttMs: s.rtt,
        availableBitrateKbps: s.kbps,
        mediaConnected: s.connected,
      });
      const snapshot = {
        timestampMs: s.ts,
        packetLossPercent: s.loss,
        rttMs: s.rtt,
        availableBitrateKbps: s.kbps,
        mediaConnected: s.connected,
        jitterMs: 12,
        bytesSent: 0,
        bytesReceived: s.rx,
        packetsSent: 0,
        packetsReceived: 100,
        packetsLost: 5,
        audioPacketsReceived: prev ? prev.audioPacketsReceived + 20 : 20,
        audioPacketsSent: 0,
        freezeCount: 1,
        totalFreezesDurationSec: s.freeze,
        audioIntelligibleEstimate: s.loss < 10,
      };
      recorder.record(snapshot, result.tier, 'connected', s.note);
      prev = snapshot;
    }

    const summary = recorder.getSummary();
    expect(summary.sampleCount).toBe(5);
    expect(summary.tierTransitions).toBe(1);
    expect(summary.degradeToAudioLatencyMs).toBe(4_000); // 6s - 2s = 4s <= 10s QA-06 target!
    expect(summary.intelligibleAudioPercent).toBe(100);
    expect(summary.timePerTierMs.TIER_1_VIDEO_AUDIO).toBe(6_000);
    expect(summary.timePerTierMs.TIER_2_AUDIO_ONLY).toBe(2_000);
    expect(summary.freezeRatio).toBe(0.05); // 0.4s / 8s

    const csv = recorder.toCsv();
    expect(csv).toContain('timestamp_ms,elapsed_ms,tier');
    expect(csv).toContain('"throttle ""150k,5%"""'); // Proper RFC 4180 CSV escaping
  });

  it('flushes queued Tier 3 fallback messages and retries transient failures with backoff', async () => {
    const queue = new InMemoryOutboxQueue();
    const ok = await queue.enqueue({
      operation_id: '11111111-1111-4111-8111-111111111111',
      resource_type: 'CONSULTATION_MESSAGE_CREATE',
      resource_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      base_version: 0,
      payload: { body: 'First queued message' },
    });
    const transient = await queue.enqueue({
      operation_id: '22222222-2222-4222-8222-222222222222',
      resource_type: 'CONSULTATION_MESSAGE_CREATE',
      resource_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      base_version: 0,
      payload: { body: 'Second queued message' },
    });

    const sender = vi
      .fn()
      .mockResolvedValueOnce({ status: 'ACKNOWLEDGED' })
      .mockRejectedValueOnce(new Error('Network down'));

    const res = await flushOutboxQueue(queue, sender);
    expect(res).toEqual({ flushed: 1, failed: 1, conflicted: 0 });
    expect(sender).toHaveBeenCalledTimes(2);
    expect(sender.mock.calls[0]?.[0]?.operation_id).toBe(ok.operation_id);
    expect(sender.mock.calls[1]?.[0]?.operation_id).toBe(transient.operation_id);

    // Transient failure stays queued for retry (not lost!)
    expect(await queue.listPending(Date.now() + 60_000)).toHaveLength(1);
    expect(await queue.listPending(Date.now())).toHaveLength(0); // Respects backoff delay
  });
});
