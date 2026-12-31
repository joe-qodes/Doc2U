import { ApiError, Doc2UApiClient } from '@doc2u/api-client';
import {
  DEFAULT_TIER_POLICY,
  SEED_IDS,
  type ConsultationMessage,
  type ConsultationTier,
  type Role,
  type ServerWsEvent,
} from '@doc2u/contracts';
import {
  AdaptiveTierController,
  computeBackoffWithJitterMs,
  flushOutboxQueue,
  InMemoryOutboxQueue,
  outboxResultForHttpStatus,
  parseWebRtcStatsReports,
  Qa06MetricsRecorder,
  type ParsedRtcSnapshot,
  type Qa06Summary,
  type StatsReportLike,
} from '@doc2u/sync-core';
import {
  ConnectionState,
  Room,
  RoomEvent,
  Track,
  VideoPresets,
  VideoQuality,
  type LocalVideoTrack,
  type RemoteTrack,
  type RemoteTrackPublication,
} from 'livekit-client';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { API_BASE_URL, signedIn } from './dev-session';
import { NotesPanel } from './features/notes/NotesPanel';
import { notesWorkspace } from './features/notes/compose';
import { prescriptionComposer } from './features/prescriptions/compose';
import { PrescriptionForm } from './features/prescriptions/PrescriptionForm';

const WS_URL = import.meta.env.VITE_WS_URL ?? 'ws://localhost:3000/ws';

async function collectRoomStatsReports(room: Room): Promise<StatsReportLike[]> {
  const promises: Promise<RTCStatsReport | undefined>[] = [];

  for (const pub of room.localParticipant.trackPublications.values()) {
    if (pub.track) {
      promises.push(pub.track.getRTCStatsReport().catch(() => undefined));
    }
  }
  for (const participant of room.remoteParticipants.values()) {
    for (const pub of participant.trackPublications.values()) {
      if (pub.track) {
        promises.push(pub.track.getRTCStatsReport().catch(() => undefined));
      }
    }
  }

  const resolved = await Promise.all(promises);
  return resolved.filter((r): r is RTCStatsReport => Boolean(r)) as unknown as StatsReportLike[];
}

export function App() {
  const [devRole, setDevRole] = useState<Extract<Role, 'CLINICIAN' | 'PATIENT'>>(
    signedIn?.role ?? 'CLINICIAN',
  );
  const [appointmentId, setAppointmentId] = useState<string>(
    signedIn?.appointmentId ?? SEED_IDS.APPOINTMENT_A_ID,
  );
  const [consultationId, setConsultationId] = useState('');
  const [callState, setCallState] = useState<
    'IDLE' | 'WAITING' | 'CONNECTING' | 'CONNECTED' | 'RECONNECTING' | 'ENDED'
  >('IDLE');
  const [tier, setTier] = useState<ConsultationTier>('TIER_2_AUDIO_ONLY');
  const [manualAudioOnly, setManualAudioOnly] = useState(true);
  const [forceLowResVideo, setForceLowResVideo] = useState(false);
  const [micMuted, setMicMuted] = useState(false);
  const [readyCount, setReadyCount] = useState(0);
  const [remoteCount, setRemoteCount] = useState(0);
  const [pendingOutboxCount, setPendingOutboxCount] = useState(0);
  const [statusLog, setStatusLog] = useState<string>('Ready to open or join a consultation.');

  // Live QA-06 network telemetry state
  const [latestSnapshot, setLatestSnapshot] = useState<ParsedRtcSnapshot | null>(null);
  const [qaSummary, setQaSummary] = useState<Qa06Summary | null>(null);

  // Tier 3 asynchronous fallback messaging state
  const [messages, setMessages] = useState<ConsultationMessage[]>([]);
  const [draftMessage, setDraftMessage] = useState('');

  const roomRef = useRef<Room | null>(null);
  const wsRef = useRef<WebSocket | null>(null);
  const wsRetryRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const wsAttemptRef = useRef(0);
  const statsTimerRef = useRef<number | null>(null);
  const prevSnapshotRef = useRef<ParsedRtcSnapshot | null>(null);
  const lastTierRef = useRef<ConsultationTier>('TIER_2_AUDIO_ONLY');
  const activeConsultationIdRef = useRef<string>('');
  const remoteAudioRef = useRef<HTMLAudioElement | null>(null);
  const remoteVideoRef = useRef<HTMLVideoElement | null>(null);
  const localVideoRef = useRef<HTMLVideoElement | null>(null);
  const tierControllerRef = useRef(new AdaptiveTierController('TIER_2_AUDIO_ONLY'));
  const recorderRef = useRef(new Qa06MetricsRecorder());
  const outboxRef = useRef(new InMemoryOutboxQueue());

  const actorUserId =
    signedIn?.userId ?? (devRole === 'CLINICIAN' ? SEED_IDS.CLINICIAN_A_ID : SEED_IDS.PATIENT_A_ID);

  const api = useMemo(
    () =>
      new Doc2UApiClient({
        baseUrl: API_BASE_URL,
        getAuthHeaders: (): Record<string, string> =>
          signedIn
            ? { authorization: `Bearer ${signedIn.token}` }
            : {
                'x-dev-user-id': actorUserId,
                'x-dev-hospital-id': SEED_IDS.HOSPITAL_A_ID,
                'x-dev-role': devRole,
              },
      }),
    [actorUserId, devRole],
  );

  const stopStatsPolling = useCallback(() => {
    if (statsTimerRef.current !== null) {
      window.clearInterval(statsTimerRef.current);
      statsTimerRef.current = null;
    }
  }, []);

  const refreshMessages = useCallback(
    async (targetId: string) => {
      if (!targetId) return;
      try {
        const list = await api.listMessages(targetId);
        setMessages(list);
      } catch {
        // Ignore transient offline errors; outbox holds pending items
      }
    },
    [api],
  );

  const flushPendingMessages = useCallback(async () => {
    const result = await flushOutboxQueue(outboxRef.current, async (record) => {
      if (record.resource_type !== 'CONSULTATION_MESSAGE_CREATE') {
        return { status: 'REJECTED' };
      }
      const clientMessageId = String(record.payload.client_message_id ?? record.operation_id);
      const body = String(record.payload.body ?? '');
      try {
        await api.sendMessage(record.resource_id, {
          client_message_id: clientMessageId,
          body,
        });
        return { status: 'ACKNOWLEDGED' };
      } catch (err) {
        return outboxResultForHttpStatus(err instanceof ApiError ? err.status : undefined);
      }
    });

    const remaining = (await outboxRef.current.listPending(Date.now() + 86_400_000)).length;
    setPendingOutboxCount(remaining);

    if (result.rejected > 0) {
      setStatusLog(`${result.rejected} message(s) were refused by the server and not sent.`);
    }
    if (result.flushed > 0 && activeConsultationIdRef.current) {
      await refreshMessages(activeConsultationIdRef.current);
      setStatusLog(`Flushed ${result.flushed} queued message(s) after reconnection.`);
    }
  }, [api, refreshMessages]);

  // Tiers 1 and 2 are per device. Tier 3 ends the call for both sides, so only an explicit
  // user choice may send it, never the automatic fallback.
  const sendTierSignal = useCallback((targetConsultationId: string, nextTier: ConsultationTier) => {
    if (wsRef.current?.readyState === WebSocket.OPEN && targetConsultationId) {
      wsRef.current.send(
        JSON.stringify({
          type: 'consultation.tier',
          consultation_id: targetConsultationId,
          tier: nextTier,
        }),
      );
    }
  }, []);

  const attachLocalVideoPreview = useCallback((room: Room, enabled: boolean) => {
    if (!localVideoRef.current) return;
    const pub = room.localParticipant.getTrackPublication(Track.Source.Camera);
    const track = pub?.videoTrack as LocalVideoTrack | undefined;
    if (enabled && track) {
      track.attach(localVideoRef.current);
    } else {
      localVideoRef.current.srcObject = null;
    }
  }, []);

  const applyTierToMedia = useCallback(
    async (room: Room, nextTier: ConsultationTier, isRecoveryToVideo = false) => {
      const enableVideo = nextTier === 'TIER_1_VIDEO_AUDIO';
      try {
        await room.localParticipant.setCameraEnabled(enableVideo);
      } catch {
        // Ignore transient camera toggle failures while room is reconnecting or closing
      }
      attachLocalVideoPreview(room, enableVideo);

      for (const participant of room.remoteParticipants.values()) {
        for (const pub of participant.videoTrackPublications.values()) {
          pub.setEnabled(enableVideo);
          if (enableVideo && isRecoveryToVideo) {
            // Build Plan p. 12: After 20s of good samples, try the lowest simulcast video layer
            pub.setVideoQuality(VideoQuality.LOW);
          }
        }
      }
    },
    [attachLocalVideoPreview],
  );

  const startStatsPolling = useCallback(
    (room: Room, targetConsultationId: string) => {
      stopStatsPolling();
      prevSnapshotRef.current = null;
      let inFlight = false;

      statsTimerRef.current = window.setInterval(() => {
        if (inFlight || roomRef.current !== room) return;
        inFlight = true;
        void (async () => {
          try {
            const mediaConnected = room.state === ConnectionState.Connected;
            const reports = mediaConnected ? await collectRoomStatsReports(room) : [];
            if (roomRef.current !== room) return;
            const nowMs = Date.now();

            const snapshot = parseWebRtcStatsReports(
              reports,
              prevSnapshotRef.current,
              nowMs,
              mediaConnected,
            );
            prevSnapshotRef.current = snapshot;
            setLatestSnapshot(snapshot);

            const decision = tierControllerRef.current.evaluate(snapshot);
            const previousTier = lastTierRef.current;
            const eventNote = decision.changed ? `auto:${previousTier}->${decision.tier}` : '';

            recorderRef.current.record(snapshot, decision.tier, room.state, eventNote);
            setQaSummary(recorderRef.current.getSummary());

            if (decision.changed) {
              lastTierRef.current = decision.tier;
              setTier(decision.tier);
              if (decision.tier !== 'TIER_3_ASYNC_MESSAGING') {
                sendTierSignal(targetConsultationId, decision.tier);
              }

              if (decision.tier === 'TIER_2_AUDIO_ONLY') {
                await applyTierToMedia(room, 'TIER_2_AUDIO_ONLY');
                setStatusLog(
                  previousTier === 'TIER_1_VIDEO_AUDIO'
                    ? `Weak link detected (${snapshot.packetLossPercent}% loss, ${snapshot.rttMs} ms RTT, ${snapshot.availableBitrateKbps ?? 'unknown'} kbps) — auto-switched to Audio-Only to protect voice.`
                    : 'Media recovered — resumed Audio-Only first.',
                );
              } else if (decision.tier === 'TIER_1_VIDEO_AUDIO') {
                await applyTierToMedia(room, 'TIER_1_VIDEO_AUDIO', true);
                setStatusLog('Link stable for 20s — restored video on lowest simulcast layer.');
              } else if (decision.tier === 'TIER_3_ASYNC_MESSAGING') {
                await applyTierToMedia(room, 'TIER_3_ASYNC_MESSAGING');
                setStatusLog(
                  'No media for 15s — switched to Tier 3 asynchronous messaging fallback.',
                );
              }
            }
          } catch {
            // Ignore transient stats errors while room is reconnecting or disconnecting
          } finally {
            inFlight = false;
          }
        })();
      }, DEFAULT_TIER_POLICY.sampleIntervalMs);
    },
    [applyTierToMedia, sendTierSignal, stopStatsPolling],
  );

  // Sync triggers: reconnect / online / visibilitychange (no Chromium-only Background Sync)
  useEffect(() => {
    const triggerFlush = () => {
      void flushPendingMessages();
    };
    const onVisibility = () => {
      if (document.visibilityState === 'visible') triggerFlush();
    };

    window.addEventListener('online', triggerFlush);
    document.addEventListener('visibilitychange', onVisibility);
    const retryTimer = window.setInterval(triggerFlush, 5_000);

    return () => {
      window.removeEventListener('online', triggerFlush);
      document.removeEventListener('visibilitychange', onVisibility);
      window.clearInterval(retryTimer);
    };
  }, [flushPendingMessages]);

  useEffect(() => {
    activeConsultationIdRef.current = consultationId.trim();
  }, [consultationId]);

  useEffect(() => {
    return () => {
      stopStatsPolling();
      void roomRef.current?.disconnect();
      clearTimeout(wsRetryRef.current);
      wsRef.current?.close();
      wsRef.current = null;
    };
  }, [stopStatsPolling]);

  function handleRoleChange(nextRole: 'CLINICIAN' | 'PATIENT') {
    // Cleanly close previous role's waiting room socket so stale identity never lingers
    if (wsRef.current) {
      wsRef.current.close();
      wsRef.current = null;
      setReadyCount(0);
    }
    setDevRole(nextRole);
    setStatusLog(`Switched dev role to ${nextRole}. Rejoin waiting room if needed.`);
  }

  function buildWsUrl(): string {
    const url = new URL(WS_URL);
    url.searchParams.set('dev_user_id', actorUserId);
    url.searchParams.set('dev_hospital_id', SEED_IDS.HOSPITAL_A_ID);
    url.searchParams.set('dev_role', devRole);
    return url.toString();
  }

  function connectWaitingRoom(targetConsultationId: string) {
    clearTimeout(wsRetryRef.current);
    wsRef.current?.close();
    const ws = signedIn
      ? new WebSocket(WS_URL, ['bearer', signedIn.token])
      : new WebSocket(buildWsUrl());
    wsRef.current = ws;

    ws.onopen = () => {
      if (wsRef.current !== ws) return;
      wsAttemptRef.current = 0;
      ws.send(
        JSON.stringify({
          type: 'consultation.subscribe',
          consultation_id: targetConsultationId,
        }),
      );
      ws.send(
        JSON.stringify({
          type: 'consultation.ready',
          consultation_id: targetConsultationId,
        }),
      );
      setCallState((prev) => (prev === 'CONNECTED' || prev === 'RECONNECTING' ? prev : 'WAITING'));
    };

    ws.onclose = (event) => {
      // Ignore sockets we replaced or closed ourselves, and rejected logins (1008)
      if (wsRef.current !== ws || event.code === 1008) return;
      const delayMs = computeBackoffWithJitterMs(wsAttemptRef.current, 1_000, 30_000);
      wsAttemptRef.current += 1;
      wsRetryRef.current = setTimeout(() => {
        if (wsRef.current === ws) connectWaitingRoom(targetConsultationId);
      }, delayMs);
    };

    ws.onmessage = (event) => {
      if (wsRef.current !== ws) return;
      let parsed: ServerWsEvent;
      try {
        parsed = JSON.parse(String(event.data)) as ServerWsEvent;
      } catch {
        return;
      }
      if (parsed.type === 'consultation.state') {
        setReadyCount(parsed.ready_participant_count);
        if (parsed.status === 'ENDED') {
          stopStatsPolling();
          void roomRef.current?.disconnect();
          roomRef.current = null;
          setForceLowResVideo(false);
          setRemoteCount(0);
          setCallState('ENDED');
          setStatusLog('Consultation ended for everyone.');
        }
      } else if (parsed.type === 'consultation.tier') {
        // A peer's video/audio choice must never change this device's media
        if (parsed.tier === 'TIER_3_ASYNC_MESSAGING') {
          void leaveCallForTier3('Peer switched session to Tier 3 asynchronous messaging.');
        }
      } else if (parsed.type === 'message.delivered') {
        void refreshMessages(targetConsultationId);
      } else if (parsed.type === 'error') {
        setStatusLog(`Waiting room error (${parsed.code}): ${parsed.message}`);
      }
    };
  }

  async function handleOpenConsultation() {
    try {
      const created = await api.createConsultation({ appointment_id: appointmentId.trim() });
      setConsultationId(created.id);
      const localTier: ConsultationTier =
        created.current_tier === 'TIER_3_ASYNC_MESSAGING'
          ? 'TIER_3_ASYNC_MESSAGING'
          : manualAudioOnly
            ? 'TIER_2_AUDIO_ONLY'
            : 'TIER_1_VIDEO_AUDIO';
      lastTierRef.current = localTier;
      setTier(localTier);
      setStatusLog(`Consultation ready (ID: ${created.id}). Waiting room joined.`);
      connectWaitingRoom(created.id);
      await refreshMessages(created.id);
    } catch (err) {
      setStatusLog(err instanceof Error ? err.message : 'Failed to open consultation');
    }
  }

  async function handleJoinWaitingRoomOnly() {
    const trimmed = consultationId.trim();
    if (!trimmed) {
      setStatusLog('Enter a Consultation UUID first.');
      return;
    }
    try {
      const found = await api.getConsultation(trimmed);
      const localTier: ConsultationTier =
        found.current_tier === 'TIER_3_ASYNC_MESSAGING'
          ? 'TIER_3_ASYNC_MESSAGING'
          : manualAudioOnly
            ? 'TIER_2_AUDIO_ONLY'
            : 'TIER_1_VIDEO_AUDIO';
      lastTierRef.current = localTier;
      setTier(localTier);
      connectWaitingRoom(trimmed);
      await refreshMessages(trimmed);
      setStatusLog(`Joined waiting room for consultation ${trimmed.slice(0, 8)}...`);
    } catch (err) {
      setStatusLog(err instanceof Error ? err.message : 'Consultation not found');
    }
  }

  async function handleJoinCall() {
    const trimmed = consultationId.trim();
    if (!trimmed) {
      setStatusLog('Open or paste a Consultation UUID first.');
      return;
    }

    try {
      setCallState('CONNECTING');
      if (!wsRef.current || wsRef.current.readyState !== WebSocket.OPEN) {
        connectWaitingRoom(trimmed);
      }
      await refreshMessages(trimmed);

      const join = await api.getJoinToken(trimmed);

      stopStatsPolling();
      await roomRef.current?.disconnect();

      // Reset adaptive tier state before connecting so TrackSubscribed never reads a stale tier
      // or low-res override from the previous call.
      setForceLowResVideo(false);
      tierControllerRef.current = new AdaptiveTierController('TIER_2_AUDIO_ONLY');
      const activeTier = tierControllerRef.current.setManualAudioOnly(manualAudioOnly, true);
      lastTierRef.current = activeTier;
      setTier(activeTier);

      const room = new Room({
        adaptiveStream: true,
        dynacast: true,
        videoCaptureDefaults: {
          resolution: { width: 640, height: 360, frameRate: 15 },
        },
        publishDefaults: {
          simulcast: true,
          videoSimulcastLayers: [VideoPresets.h90, VideoPresets.h180],
          videoEncoding: { maxBitrate: 350_000, maxFramerate: 15 },
        },
      });
      roomRef.current = room;

      const syncParticipantCount = () => {
        setRemoteCount(room.remoteParticipants.size);
      };

      room.on(RoomEvent.ParticipantConnected, syncParticipantCount);
      room.on(RoomEvent.ParticipantDisconnected, syncParticipantCount);

      room.on(
        RoomEvent.TrackSubscribed,
        (track: RemoteTrack, publication: RemoteTrackPublication) => {
          if (track.kind === Track.Kind.Audio && remoteAudioRef.current) {
            track.attach(remoteAudioRef.current);
          }
          if (track.kind === Track.Kind.Video) {
            const enableVideo = lastTierRef.current === 'TIER_1_VIDEO_AUDIO';
            publication.setEnabled(enableVideo);
            if (enableVideo && tierControllerRef.current.isForceLowResVideo) {
              publication.setVideoQuality(VideoQuality.LOW);
            }
            if (remoteVideoRef.current) {
              track.attach(remoteVideoRef.current);
            }
          }
        },
      );

      room.on(RoomEvent.TrackUnsubscribed, (track: RemoteTrack) => {
        track.detach();
      });

      room.on(RoomEvent.Reconnecting, () => {
        setCallState('RECONNECTING');
        setStatusLog('Connection interrupted — attempting automatic reconnection...');
      });

      room.on(RoomEvent.Reconnected, () => {
        setCallState('CONNECTED');
        setStatusLog('Reconnected automatically! Audio-first link restored.');
        void applyTierToMedia(
          room,
          lastTierRef.current,
          tierControllerRef.current.isForceLowResVideo,
        );
        void flushPendingMessages();
      });

      room.on(RoomEvent.Disconnected, () => {
        stopStatsPolling();
        setForceLowResVideo(false);
        setCallState('ENDED');
        setRemoteCount(0);
        setStatusLog('Call disconnected.');
      });

      await room.connect(join.livekit_url, join.token);
      syncParticipantCount();

      // ADR-003: Audio-first join; camera enabled only when not in Audio-Only mode
      await room.localParticipant.setMicrophoneEnabled(true);
      setMicMuted(false);
      await room.localParticipant.setCameraEnabled(!manualAudioOnly);
      attachLocalVideoPreview(room, !manualAudioOnly);

      setCallState('CONNECTED');
      recorderRef.current.reset();
      startStatsPolling(room, trimmed);
      setStatusLog(
        `Connected to LiveKit (${manualAudioOnly ? 'Tier 2: Audio-Only' : 'Tier 1: Video + Audio'}). QA-06 stats polling active (2s).`,
      );
    } catch (err) {
      setCallState('IDLE');
      setStatusLog(err instanceof Error ? err.message : 'Failed to join LiveKit room');
    }
  }

  async function handleToggleMute() {
    if (!roomRef.current) return;
    const nextMuted = !micMuted;
    await roomRef.current.localParticipant.setMicrophoneEnabled(!nextMuted);
    setMicMuted(nextMuted);
  }

  async function handleToggleAudioOnly() {
    const nextAudioOnly = !manualAudioOnly;
    setManualAudioOnly(nextAudioOnly);
    if (nextAudioOnly) {
      setForceLowResVideo(false);
    }
    const nextTier = tierControllerRef.current.setManualAudioOnly(nextAudioOnly, true);
    lastTierRef.current = nextTier;
    setTier(nextTier);

    if (roomRef.current) {
      await applyTierToMedia(roomRef.current, nextTier);
    }
    if (nextTier !== 'TIER_3_ASYNC_MESSAGING') {
      sendTierSignal(consultationId.trim(), nextTier);
    }
  }

  async function handleToggleForceLowResVideo() {
    const nextForce = !forceLowResVideo;
    setForceLowResVideo(nextForce);
    if (nextForce) {
      setManualAudioOnly(false);
    }
    const nextTier = tierControllerRef.current.setForceLowResVideo(nextForce);
    lastTierRef.current = nextTier;
    setTier(nextTier);

    if (roomRef.current) {
      await applyTierToMedia(roomRef.current, nextTier, nextForce);
    }
    if (nextTier !== 'TIER_3_ASYNC_MESSAGING') {
      sendTierSignal(consultationId.trim(), nextTier);
    }
    setStatusLog(
      nextForce
        ? 'Low-Res Video Check enabled — holding lowest simulcast layer (90–160 kbps) on weak 3G.'
        : 'Low-Res Video Check disabled — returned to automatic adaptive tiers.',
    );
  }

  async function leaveCallForTier3(reason: string) {
    stopStatsPolling();
    await roomRef.current?.disconnect();
    roomRef.current = null;
    setForceLowResVideo(false);
    lastTierRef.current = 'TIER_3_ASYNC_MESSAGING';
    setTier('TIER_3_ASYNC_MESSAGING');
    setRemoteCount(0);
    setCallState('WAITING');
    setStatusLog(reason);
  }

  async function handleSwitchToTier3Fallback() {
    await leaveCallForTier3('Switched to Tier 3 asynchronous store-and-forward messaging.');
    sendTierSignal(consultationId.trim(), 'TIER_3_ASYNC_MESSAGING');
  }

  async function handleLeaveCall() {
    stopStatsPolling();
    await roomRef.current?.disconnect();
    roomRef.current = null;
    setForceLowResVideo(false);
    setCallState('ENDED');
    setRemoteCount(0);
  }

  async function handleEndCallForEveryone() {
    const targetId = consultationId.trim();
    const socketOpen = wsRef.current?.readyState === WebSocket.OPEN && Boolean(targetId);

    if (socketOpen) {
      wsRef.current!.send(
        JSON.stringify({
          type: 'consultation.end',
          consultation_id: targetId,
        }),
      );
    }

    stopStatsPolling();
    await roomRef.current?.disconnect();
    roomRef.current = null;
    setForceLowResVideo(false);
    setRemoteCount(0);

    if (socketOpen) {
      setStatusLog('Ending consultation for everyone…');
    } else {
      setCallState('ENDED');
      setStatusLog(
        'Call ended on this device. Waiting room is offline — the other person was not notified.',
      );
    }
  }

  function handleResetQa06() {
    recorderRef.current.reset();
    setQaSummary(null);
    setStatusLog('QA-06 metrics recorder reset.');
  }

  function handleExportQa06Csv() {
    const csv = recorderRef.current.toCsv();
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `doc2u-qa06-${new Date().toISOString().replace(/[:.]/g, '-')}.csv`;
    a.click();
    URL.revokeObjectURL(url);
    setStatusLog('Exported QA-06 WebRTC metrics CSV (no clinical text included).');
  }

  async function handleSendMessage() {
    const trimmedId = consultationId.trim();
    const body = draftMessage.trim();
    if (!trimmedId || !body) return;

    const clientMessageId = crypto.randomUUID();
    setDraftMessage('');

    await outboxRef.current.enqueue({
      operation_id: clientMessageId,
      resource_type: 'CONSULTATION_MESSAGE_CREATE',
      resource_id: trimmedId,
      base_version: 0,
      payload: { client_message_id: clientMessageId, body },
    });
    setPendingOutboxCount((await outboxRef.current.listPending(Date.now() + 86_400_000)).length);
    await flushPendingMessages();
  }

  return (
    <main
      style={{
        fontFamily: 'system-ui, sans-serif',
        maxWidth: 860,
        margin: '1.5rem auto',
        padding: '0 1rem',
      }}
    >
      <header style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
        <div>
          <h1 style={{ margin: 0 }}>Doc2U Telehealth — Web PWA</h1>
          <p style={{ margin: '4px 0 0', color: '#475569', fontSize: 14 }}>
            Audio-first adaptive teleconsultation (LiveKit SFU + /ws waiting room + QA-06 telemetry)
          </p>
        </div>
        <label style={{ fontSize: 13 }}>
          Dev Role:{' '}
          <select
            value={devRole}
            onChange={(e) => handleRoleChange(e.target.value as 'CLINICIAN' | 'PATIENT')}
            disabled={
              signedIn !== null || callState === 'CONNECTED' || callState === 'RECONNECTING'
            }
          >
            <option value="CLINICIAN">CLINICIAN (Tab 1)</option>
            <option value="PATIENT">PATIENT (Tab 2)</option>
          </select>
        </label>
      </header>

      {tier === 'TIER_3_ASYNC_MESSAGING' && (
        <div
          role="alert"
          style={{
            background: '#fef3c7',
            border: '1px solid #f59e0b',
            borderRadius: 8,
            padding: '0.75rem 1rem',
            marginTop: '1rem',
            color: '#92400e',
            fontSize: 14,
          }}
        >
          <strong>Tier 3 — Asynchronous Messaging (Not a Live Call):</strong> Network cannot sustain
          live audio. Messages are queued safely. Direct urgent or emergency cases to immediate
          in-person hospital care.
        </div>
      )}

      <section
        style={{
          border: '1px solid #cbd5e1',
          borderRadius: 8,
          padding: '0.9rem 1rem',
          margin: '1rem 0',
          background: '#f8fafc',
        }}
      >
        <div style={{ fontSize: 14 }}>
          <strong>Call State:</strong> {callState} | <strong>Tier:</strong> {tier} |{' '}
          <strong>Waiting Ready:</strong> {readyCount} | <strong>Remote Peers:</strong>{' '}
          {remoteCount} | <strong>Queued Msgs:</strong> {pendingOutboxCount}
        </div>
        <p style={{ margin: '6px 0 0', color: '#0f766e', fontSize: 14 }}>{statusLog}</p>
      </section>

      <section style={{ display: 'grid', gap: '0.75rem', marginBottom: '1rem' }}>
        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12 }}>
          <label style={{ fontSize: 13 }}>
            Appointment UUID
            <input
              value={appointmentId}
              onChange={(e) => setAppointmentId(e.target.value)}
              style={{ width: '100%', padding: 8, marginTop: 4, boxSizing: 'border-box' }}
            />
          </label>
          <label style={{ fontSize: 13 }}>
            Consultation UUID (copy to Android phone or Tab 2)
            <input
              value={consultationId}
              onChange={(e) => setConsultationId(e.target.value)}
              placeholder="Paste existing consultation UUID"
              style={{ width: '100%', padding: 8, marginTop: 4, boxSizing: 'border-box' }}
            />
          </label>
        </div>

        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
          <button type="button" onClick={() => void handleOpenConsultation()}>
            1. Open Consultation
          </button>
          <button
            type="button"
            onClick={() => void handleJoinWaitingRoomOnly()}
            disabled={!consultationId.trim()}
          >
            Join Waiting Room
          </button>
          <button
            type="button"
            onClick={() => void handleJoinCall()}
            disabled={!consultationId.trim()}
          >
            2. Join LiveKit Call
          </button>
          <button
            type="button"
            onClick={() => void handleToggleMute()}
            disabled={callState !== 'CONNECTED'}
          >
            {micMuted ? 'Unmute Mic' : 'Mute Mic'}
          </button>
          <button type="button" onClick={() => void handleToggleAudioOnly()}>
            {manualAudioOnly ? 'Enable Video (Tier 1)' : 'Audio-Only (Tier 2)'}
          </button>
          <button
            type="button"
            onClick={() => void handleToggleForceLowResVideo()}
            disabled={callState !== 'CONNECTED'}
          >
            {forceLowResVideo ? 'Exit Low-Res Video Check' : 'Low-Res Video Check'}
          </button>
          <button
            type="button"
            onClick={() => void handleSwitchToTier3Fallback()}
            disabled={!consultationId.trim()}
          >
            Fallback Chat (Tier 3)
          </button>
          <button
            type="button"
            onClick={() => void handleLeaveCall()}
            disabled={callState !== 'CONNECTED' && callState !== 'RECONNECTING'}
          >
            End Call
          </button>
          <button
            type="button"
            onClick={() => void handleEndCallForEveryone()}
            disabled={!consultationId.trim()}
          >
            End Call for Everyone
          </button>
        </div>
      </section>

      <audio ref={remoteAudioRef} autoPlay playsInline />

      <section
        style={{
          display: tier === 'TIER_1_VIDEO_AUDIO' ? 'grid' : 'none',
          gridTemplateColumns: '2fr 1fr',
          gap: 12,
          marginBottom: '1rem',
        }}
      >
        <div>
          <div style={{ fontSize: 12, color: '#475569', marginBottom: 4 }}>Remote Video</div>
          <video
            ref={remoteVideoRef}
            autoPlay
            playsInline
            style={{ width: '100%', height: 260, background: '#0f172a', borderRadius: 8 }}
          />
        </div>
        <div>
          <div style={{ fontSize: 12, color: '#475569', marginBottom: 4 }}>Local Preview</div>
          <video
            ref={localVideoRef}
            autoPlay
            muted
            playsInline
            style={{ width: '100%', height: 260, background: '#1e293b', borderRadius: 8 }}
          />
        </div>
      </section>

      <section
        style={{
          border: '1px solid #cbd5e1',
          borderRadius: 8,
          padding: '0.9rem 1rem',
          marginBottom: '1rem',
          background: '#f8fafc',
          fontSize: 13,
        }}
      >
        <div
          style={{
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'center',
            marginBottom: 6,
          }}
        >
          <strong>Live Network Telemetry & QA-06 Recorder (2s WebRTC Stats)</strong>
          <div style={{ display: 'flex', gap: 8 }}>
            <button type="button" onClick={handleResetQa06}>
              Reset Metrics
            </button>
            <button
              type="button"
              onClick={handleExportQa06Csv}
              disabled={!qaSummary || qaSummary.sampleCount === 0}
            >
              Export QA-06 CSV
            </button>
          </div>
        </div>
        {latestSnapshot ? (
          <div style={{ color: '#334155', lineHeight: 1.6 }}>
            <div>
              <strong>Loss:</strong> {latestSnapshot.packetLossPercent}% | <strong>RTT:</strong>{' '}
              {latestSnapshot.rttMs} ms | <strong>Avail. Bitrate:</strong>{' '}
              {latestSnapshot.availableBitrateKbps ?? 'n/a'} kbps | <strong>Jitter:</strong>{' '}
              {latestSnapshot.jitterMs} ms
            </div>
            {qaSummary && (
              <div>
                <strong>Samples:</strong> {qaSummary.sampleCount} |{' '}
                <strong>Degrade Latency:</strong>{' '}
                {qaSummary.degradeToAudioLatencyMs === null
                  ? '—'
                  : `${(qaSummary.degradeToAudioLatencyMs / 1000).toFixed(1)}s`}{' '}
                | <strong>Intelligible Audio:</strong> {qaSummary.intelligibleAudioPercent}% |{' '}
                <strong>Freeze Ratio:</strong> {(qaSummary.freezeRatio * 100).toFixed(1)}% |{' '}
                <strong>Data/min:</strong> {qaSummary.dataPerMinuteMB} MB
              </div>
            )}
          </div>
        ) : (
          <div style={{ color: '#64748b' }}>Join a LiveKit call to start collecting stats.</div>
        )}
      </section>

      <section
        style={{
          border: '1px solid #cbd5e1',
          borderRadius: 8,
          padding: '1rem',
        }}
      >
        <h2 style={{ margin: '0 0 8px', fontSize: 16 }}>
          Consultation Messages (Async Store-and-Forward)
        </h2>
        <div
          style={{
            maxHeight: 160,
            overflowY: 'auto',
            marginBottom: 8,
            fontSize: 14,
            color: '#1e293b',
          }}
        >
          {messages.length === 0 ? (
            <p style={{ color: '#64748b', margin: 0 }}>No messages yet.</p>
          ) : (
            messages.map((m) => (
              <div key={m.id} style={{ padding: '4px 0', borderBottom: '1px solid #f1f5f9' }}>
                <strong>
                  {m.sender_id === SEED_IDS.CLINICIAN_A_ID ? 'Clinician' : 'Patient'}:
                </strong>{' '}
                {m.body}
              </div>
            ))
          )}
        </div>
        <div style={{ display: 'flex', gap: 8 }}>
          <input
            value={draftMessage}
            onChange={(e) => setDraftMessage(e.target.value)}
            maxLength={2000}
            placeholder="Type message (works during call or Tier 3 fallback)..."
            style={{ flex: 1, padding: 8 }}
            disabled={!consultationId.trim()}
          />
          <button
            type="button"
            onClick={() => void handleSendMessage()}
            disabled={!consultationId.trim() || !draftMessage.trim()}
          >
            Send
          </button>
        </div>
      </section>

      {devRole === 'CLINICIAN' && (
        <>
          <NotesPanel workspace={notesWorkspace} consultationId={consultationId} />
          <PrescriptionForm composer={prescriptionComposer} consultationId={consultationId} />
        </>
      )}
    </main>
  );
}
