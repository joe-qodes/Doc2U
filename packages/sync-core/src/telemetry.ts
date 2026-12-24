import type { ConsultationTier } from '@doc2u/contracts';
import type { NetworkStatsSample, OutboxQueue, OutboxRecord } from './index';

// ============================================================================
// WebRTC Stats Parsing (Shared by Web PWA & Android — W3C Stats Identifiers)
// ============================================================================

export interface RawWebRtcStatsEntry {
  id: string;
  type: string;
  kind?: string;
  mediaType?: string;
  state?: string;
  nominated?: boolean;
  packetsReceived?: number;
  packetsLost?: number;
  packetsSent?: number;
  bytesReceived?: number;
  bytesSent?: number;
  jitter?: number;
  roundTripTime?: number;
  currentRoundTripTime?: number;
  fractionLost?: number;
  availableOutgoingBitrate?: number;
  availableIncomingBitrate?: number;
  freezeCount?: number;
  totalFreezesDuration?: number;
}

export interface StatsReportLike {
  forEach(callback: (value: RawWebRtcStatsEntry) => void): void;
}

export interface ParsedRtcSnapshot extends NetworkStatsSample {
  jitterMs: number;
  bytesSent: number;
  bytesReceived: number;
  packetsSent: number;
  packetsReceived: number;
  packetsLost: number;
  audioPacketsReceived: number;
  audioPacketsSent: number;
  freezeCount: number;
  totalFreezesDurationSec: number;
  /** Heuristic indicator for QA-06: media connected, audio flowing, and loss < 10%. */
  audioIntelligibleEstimate: boolean;
}

export function parseWebRtcStatsReports(
  reports: readonly (StatsReportLike | null | undefined)[],
  prev: ParsedRtcSnapshot | null,
  timestampMs: number,
  mediaConnected: boolean,
): ParsedRtcSnapshot {
  const uniqueEntries = new Map<string, RawWebRtcStatsEntry>();

  for (const report of reports) {
    if (!report) continue;
    report.forEach((entry) => {
      if (entry && typeof entry.id === 'string' && typeof entry.type === 'string') {
        uniqueEntries.set(entry.id, entry);
      }
    });
  }

  let bytesReceived = 0;
  let bytesSent = 0;
  let packetsReceived = 0;
  let packetsSent = 0;
  let packetsLost = 0;
  let audioPacketsReceived = 0;
  let audioPacketsSent = 0;
  let maxJitterSec = 0;
  let freezeCount = 0;
  let totalFreezesDurationSec = 0;

  let activePairRttSec: number | null = null;
  let remoteInboundRttSec: number | null = null;
  let fallbackFractionLost: number | null = null;
  let availableOutgoingBps: number | null = null;
  let availableIncomingBps: number | null = null;

  for (const entry of uniqueEntries.values()) {
    const mediaKind = entry.kind ?? entry.mediaType;

    if (entry.type === 'inbound-rtp') {
      const rxBytes = finiteOrZero(entry.bytesReceived);
      const rxPackets = finiteOrZero(entry.packetsReceived);
      const lost = Math.max(0, finiteOrZero(entry.packetsLost));
      bytesReceived += rxBytes;
      packetsReceived += rxPackets;
      packetsLost += lost;

      if (mediaKind === 'audio') {
        audioPacketsReceived += rxPackets;
      }
      if (typeof entry.jitter === 'number' && Number.isFinite(entry.jitter)) {
        maxJitterSec = Math.max(maxJitterSec, entry.jitter);
      }
      if (mediaKind === 'video') {
        freezeCount += finiteOrZero(entry.freezeCount);
        totalFreezesDurationSec += finiteOrZero(entry.totalFreezesDuration);
      }
    } else if (entry.type === 'outbound-rtp') {
      const txBytes = finiteOrZero(entry.bytesSent);
      const txPackets = finiteOrZero(entry.packetsSent);
      bytesSent += txBytes;
      packetsSent += txPackets;
      if (mediaKind === 'audio') {
        audioPacketsSent += txPackets;
      }
    } else if (entry.type === 'remote-inbound-rtp') {
      if (typeof entry.roundTripTime === 'number' && Number.isFinite(entry.roundTripTime)) {
        remoteInboundRttSec =
          remoteInboundRttSec === null
            ? entry.roundTripTime
            : Math.max(remoteInboundRttSec, entry.roundTripTime);
      }
      if (typeof entry.fractionLost === 'number' && Number.isFinite(entry.fractionLost)) {
        const pct = Math.max(0, Math.min(1, entry.fractionLost));
        fallbackFractionLost =
          fallbackFractionLost === null ? pct : Math.max(fallbackFractionLost, pct);
      }
    } else if (entry.type === 'candidate-pair') {
      const isSelected = entry.nominated === true || entry.state === 'succeeded';
      if (isSelected) {
        if (
          typeof entry.currentRoundTripTime === 'number' &&
          Number.isFinite(entry.currentRoundTripTime)
        ) {
          activePairRttSec = entry.currentRoundTripTime;
        }
        if (
          typeof entry.availableOutgoingBitrate === 'number' &&
          Number.isFinite(entry.availableOutgoingBitrate) &&
          entry.availableOutgoingBitrate > 0
        ) {
          availableOutgoingBps = entry.availableOutgoingBitrate;
        }
        if (
          typeof entry.availableIncomingBitrate === 'number' &&
          Number.isFinite(entry.availableIncomingBitrate) &&
          entry.availableIncomingBitrate > 0
        ) {
          availableIncomingBps = entry.availableIncomingBitrate;
        }
      }
    }
  }

  // Delta-based packet loss so an old spike never traps the call in a degraded tier
  let packetLossPercent = mediaConnected ? 0 : 100;
  if (mediaConnected && prev) {
    const dRx = Math.max(0, packetsReceived - prev.packetsReceived);
    const dLost = Math.max(0, packetsLost - prev.packetsLost);
    const dTotal = dRx + dLost;
    if (dTotal > 0) {
      packetLossPercent = round2((dLost / dTotal) * 100);
    } else if (fallbackFractionLost !== null) {
      packetLossPercent = round2(fallbackFractionLost * 100);
    }
  } else if (mediaConnected && fallbackFractionLost !== null) {
    packetLossPercent = round2(fallbackFractionLost * 100);
  }

  const rttSec = activePairRttSec ?? remoteInboundRttSec ?? 0;
  const rttMs = round2(Math.max(0, rttSec * 1000));

  let availableBitrateKbps = 0;
  if (availableOutgoingBps !== null) {
    availableBitrateKbps = round2(availableOutgoingBps / 1000);
  } else if (availableIncomingBps !== null) {
    availableBitrateKbps = round2(availableIncomingBps / 1000);
  } else if (prev && timestampMs > prev.timestampMs) {
    const elapsedSec = (timestampMs - prev.timestampMs) / 1000;
    const totalDeltaBytes =
      Math.max(0, bytesReceived - prev.bytesReceived) + Math.max(0, bytesSent - prev.bytesSent);
    availableBitrateKbps = round2(((totalDeltaBytes * 8) / elapsedSec) / 1000);
  } else if (mediaConnected) {
    // First connected sample with no BWE yet — avoid falsely treating startup as <200 kbps
    availableBitrateKbps = 500;
  }

  const audioFlowing = prev
    ? audioPacketsReceived > prev.audioPacketsReceived || audioPacketsSent > prev.audioPacketsSent
    : audioPacketsReceived > 0 || audioPacketsSent > 0;

  const audioIntelligibleEstimate =
    mediaConnected && (audioFlowing || packetLossPercent < 10) && packetLossPercent < 10;

  return {
    timestampMs,
    packetLossPercent,
    rttMs,
    availableBitrateKbps,
    mediaConnected,
    jitterMs: round2(maxJitterSec * 1000),
    bytesSent,
    bytesReceived,
    packetsSent,
    packetsReceived,
    packetsLost,
    audioPacketsReceived,
    audioPacketsSent,
    freezeCount,
    totalFreezesDurationSec: round2(totalFreezesDurationSec),
    audioIntelligibleEstimate,
  };
}

// ============================================================================
// QA-06 Metrics Recorder & CSV Exporter (No Clinical Data / PII)
// ============================================================================

export interface Qa06SampleRow {
  timestampMs: number;
  elapsedMs: number;
  tier: ConsultationTier;
  connectionState: string;
  packetLossPercent: number;
  rttMs: number;
  availableBitrateKbps: number;
  jitterMs: number;
  freezeCount: number;
  totalFreezesDurationSec: number;
  bytesReceived: number;
  bytesSent: number;
  audioIntelligibleEstimate: boolean;
  event: string;
}

export interface Qa06Summary {
  sampleCount: number;
  totalDurationMs: number;
  degradeToAudioLatencyMs: number | null;
  timePerTierMs: Record<ConsultationTier, number>;
  intelligibleAudioPercent: number;
  freezeRatio: number;
  avgBitrateKbps: number;
  dataPerMinuteMB: number;
  tierTransitions: number;
}

export class Qa06MetricsRecorder {
  private readonly rows: Qa06SampleRow[] = [];
  private startedAtMs: number | null = null;
  private firstBadVideoSampleMs: number | null = null;
  private degradeToAudioLatencyMs: number | null = null;
  private lastTier: ConsultationTier | null = null;
  private tierTransitions = 0;

  record(
    snapshot: ParsedRtcSnapshot,
    tier: ConsultationTier,
    connectionState: string,
    event = '',
  ): Qa06SampleRow {
    if (this.startedAtMs === null) {
      this.startedAtMs = snapshot.timestampMs;
    }
    const elapsedMs = Math.max(0, snapshot.timestampMs - this.startedAtMs);

    if (this.lastTier !== null && this.lastTier !== tier) {
      this.tierTransitions += 1;
      if (
        this.lastTier === 'TIER_1_VIDEO_AUDIO' &&
        tier === 'TIER_2_AUDIO_ONLY' &&
        this.firstBadVideoSampleMs !== null &&
        this.degradeToAudioLatencyMs === null
      ) {
        this.degradeToAudioLatencyMs = Math.max(0, snapshot.timestampMs - this.firstBadVideoSampleMs);
      }
    }

    const isBadSample =
      !snapshot.mediaConnected ||
      snapshot.packetLossPercent >= 4 ||
      snapshot.rttMs >= 250 ||
      snapshot.availableBitrateKbps < 200;

    if (tier === 'TIER_1_VIDEO_AUDIO') {
      if (isBadSample) {
        if (this.firstBadVideoSampleMs === null) {
          this.firstBadVideoSampleMs = snapshot.timestampMs;
        }
      } else {
        this.firstBadVideoSampleMs = null;
      }
    }

    this.lastTier = tier;

    const row: Qa06SampleRow = {
      timestampMs: snapshot.timestampMs,
      elapsedMs,
      tier,
      connectionState,
      packetLossPercent: snapshot.packetLossPercent,
      rttMs: snapshot.rttMs,
      availableBitrateKbps: snapshot.availableBitrateKbps,
      jitterMs: snapshot.jitterMs,
      freezeCount: snapshot.freezeCount,
      totalFreezesDurationSec: snapshot.totalFreezesDurationSec,
      bytesReceived: snapshot.bytesReceived,
      bytesSent: snapshot.bytesSent,
      audioIntelligibleEstimate: snapshot.audioIntelligibleEstimate,
      event,
    };

    this.rows.push(row);
    return row;
  }

  getRows(): readonly Qa06SampleRow[] {
    return this.rows;
  }

  getSummary(): Qa06Summary {
    const timePerTierMs: Record<ConsultationTier, number> = {
      TIER_1_VIDEO_AUDIO: 0,
      TIER_2_AUDIO_ONLY: 0,
      TIER_3_ASYNC_MESSAGING: 0,
    };

    if (this.rows.length === 0) {
      return {
        sampleCount: 0,
        totalDurationMs: 0,
        degradeToAudioLatencyMs: null,
        timePerTierMs,
        intelligibleAudioPercent: 0,
        freezeRatio: 0,
        avgBitrateKbps: 0,
        dataPerMinuteMB: 0,
        tierTransitions: 0,
      };
    }

    let intelligibleCount = 0;
    let bitrateSum = 0;

    for (let i = 0; i < this.rows.length; i += 1) {
      const row = this.rows[i]!;
      if (row.audioIntelligibleEstimate) intelligibleCount += 1;
      bitrateSum += row.availableBitrateKbps;

      if (i > 0) {
        const prev = this.rows[i - 1]!;
        const dt = Math.max(0, row.timestampMs - prev.timestampMs);
        timePerTierMs[prev.tier] += dt;
      }
    }

    const first = this.rows[0]!;
    const last = this.rows[this.rows.length - 1]!;
    const totalDurationMs = Math.max(0, last.timestampMs - first.timestampMs);
    const totalDurationSec = totalDurationMs / 1000;

    const totalDeltaBytes =
      Math.max(0, last.bytesReceived - first.bytesReceived) +
      Math.max(0, last.bytesSent - first.bytesSent);
    const dataPerMinuteMB =
      totalDurationSec > 0 ? round2((totalDeltaBytes / (1024 * 1024)) / (totalDurationSec / 60)) : 0;

    const deltaFreezeSec = Math.max(0, last.totalFreezesDurationSec - first.totalFreezesDurationSec);
    const freezeRatio = totalDurationSec > 0 ? round2(deltaFreezeSec / totalDurationSec) : 0;

    return {
      sampleCount: this.rows.length,
      totalDurationMs,
      degradeToAudioLatencyMs: this.degradeToAudioLatencyMs,
      timePerTierMs,
      intelligibleAudioPercent: round2((intelligibleCount / this.rows.length) * 100),
      freezeRatio,
      avgBitrateKbps: round2(bitrateSum / this.rows.length),
      dataPerMinuteMB,
      tierTransitions: this.tierTransitions,
    };
  }

  toCsv(): string {
    const header = [
      'timestamp_ms',
      'elapsed_ms',
      'tier',
      'connection_state',
      'packet_loss_pct',
      'rtt_ms',
      'available_bitrate_kbps',
      'jitter_ms',
      'freeze_count',
      'total_freezes_duration_sec',
      'bytes_received',
      'bytes_sent',
      'audio_intelligible_est',
      'event',
    ].join(',');

    const lines = this.rows.map((r) =>
      [
        r.timestampMs,
        r.elapsedMs,
        csvCell(r.tier),
        csvCell(r.connectionState),
        r.packetLossPercent,
        r.rttMs,
        r.availableBitrateKbps,
        r.jitterMs,
        r.freezeCount,
        r.totalFreezesDurationSec,
        r.bytesReceived,
        r.bytesSent,
        r.audioIntelligibleEstimate ? 'true' : 'false',
        csvCell(r.event),
      ].join(','),
    );

    return [header, ...lines].join('\n');
  }

  reset(): void {
    this.rows.length = 0;
    this.startedAtMs = null;
    this.firstBadVideoSampleMs = null;
    this.degradeToAudioLatencyMs = null;
    this.lastTier = null;
    this.tierTransitions = 0;
  }
}

// ============================================================================
// Reusable Outbox Flush Runner (Auto-Retry Tier 3 Messages on Reconnect)
// ============================================================================

export type OutboxSendResult =
  | { status: 'ACKNOWLEDGED' }
  | { status: 'RETRY' }
  | { status: 'CONFLICT' }
  | { status: 'REJECTED' };

export async function flushOutboxQueue(
  queue: OutboxQueue,
  sendOperation: (record: OutboxRecord) => Promise<OutboxSendResult>,
  nowMs = Date.now(),
): Promise<{ flushed: number; failed: number; conflicted: number }> {
  const pending = await queue.listPending(nowMs);
  let flushed = 0;
  let failed = 0;
  let conflicted = 0;

  for (const record of pending) {
    await queue.markInFlight(record.operation_id);
    try {
      const outcome = await sendOperation(record);
      if (outcome.status === 'ACKNOWLEDGED') {
        await queue.markAcknowledged(record.operation_id);
        flushed += 1;
      } else if (outcome.status === 'CONFLICT') {
        await queue.markFailed(record.operation_id, 'CONFLICT');
        conflicted += 1;
      } else if (outcome.status === 'REJECTED') {
        await queue.markFailed(record.operation_id, 'REJECTED');
        failed += 1;
      } else {
        await queue.markFailed(record.operation_id, 'PENDING');
        failed += 1;
      }
    } catch {
      await queue.markFailed(record.operation_id, 'PENDING');
      failed += 1;
    }
  }

  return { flushed, failed, conflicted };
}

function finiteOrZero(value: number | undefined): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

function csvCell(value: string): string {
  if (/[",\n\r]/.test(value)) {
    return `"${value.replace(/"/g, '""')}"`;
  }
  return value;
}
