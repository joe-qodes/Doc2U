import { ApiError, Doc2UApiClient } from '@doc2u/api-client';
import {
  DEFAULT_TIER_POLICY,
  SEED_IDS,
  type ConsultationMessage,
  type ConsultationTier,
  type JoinTokenResponse,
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
  AudioSession,
  isTrackReference,
  LiveKitRoom,
  useLocalParticipant,
  useRemoteParticipants,
  useRoomContext,
  useTracks,
  VideoTrack,
} from '@livekit/react-native';
import { StatusBar } from 'expo-status-bar';
import {
  ConnectionState,
  RemoteTrackPublication,
  RoomEvent,
  Track,
  VideoPresets,
  VideoQuality,
} from 'livekit-client';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Button,
  SafeAreaView,
  ScrollView,
  Share,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import { getLocalDatabase } from './storage/local-database';
import { signedIn } from './signed-in';

const API_BASE_URL = process.env.EXPO_PUBLIC_API_BASE_URL ?? 'http://10.0.2.2:3000/api/v1';
const WS_URL = process.env.EXPO_PUBLIC_WS_URL ?? 'ws://10.0.2.2:3000/ws';

function ActiveRoomMediaView({
  tier,
  manualAudioOnly,
  micMuted,
  tierController,
  recorder,
  onAutoTierChange,
  onTelemetryUpdate,
  onConnectionStateChange,
}: {
  tier: ConsultationTier;
  manualAudioOnly: boolean;
  micMuted: boolean;
  tierController: AdaptiveTierController;
  recorder: Qa06MetricsRecorder;
  onAutoTierChange: (nextTier: ConsultationTier, reason: string) => void;
  onTelemetryUpdate: (snapshot: ParsedRtcSnapshot, summary: Qa06Summary) => void;
  onConnectionStateChange: (state: 'CONNECTED' | 'RECONNECTING') => void;
}) {
  const room = useRoomContext();
  const { localParticipant } = useLocalParticipant();
  const remoteParticipants = useRemoteParticipants();
  const tracks = useTracks([Track.Source.Camera], { onlySubscribed: true });
  const prevSnapshotRef = useRef<ParsedRtcSnapshot | null>(null);
  // The user's audio-only choice always wins over any tier value
  const videoEnabled = tier === 'TIER_1_VIDEO_AUDIO' && !manualAudioOnly;

  useEffect(() => {
    void localParticipant.setMicrophoneEnabled(!micMuted).catch(() => undefined);
  }, [localParticipant, micMuted]);

  useEffect(() => {
    void localParticipant.setCameraEnabled(videoEnabled).catch(() => undefined);
  }, [localParticipant, videoEnabled]);

  const syncRemoteVideoPublications = useCallback(() => {
    for (const participant of room.remoteParticipants.values()) {
      for (const pub of participant.videoTrackPublications.values()) {
        if (pub instanceof RemoteTrackPublication) {
          pub.setSubscribed(true);
          pub.setEnabled(videoEnabled);
          if (videoEnabled) {
            pub.setVideoQuality(VideoQuality.LOW);
          }
        }
      }
    }
  }, [room, videoEnabled]);

  // Explicitly pause/resume incoming remote video streams on the SFU when tier or remote tracks change
  useEffect(() => {
    syncRemoteVideoPublications();
  }, [remoteParticipants, tracks.length, syncRemoteVideoPublications]);

  // Track LiveKit automatic reconnection and late remote track subscriptions cleanly
  useEffect(() => {
    const onReconnecting = () => onConnectionStateChange('RECONNECTING');
    const onReconnected = () => {
      onConnectionStateChange('CONNECTED');
      void localParticipant.setMicrophoneEnabled(!micMuted).catch(() => undefined);
      void localParticipant.setCameraEnabled(videoEnabled).catch(() => undefined);
      syncRemoteVideoPublications();
    };
    const onTrackSubscribed = () => {
      syncRemoteVideoPublications();
    };
    room.on(RoomEvent.Reconnecting, onReconnecting);
    room.on(RoomEvent.Reconnected, onReconnected);
    room.on(RoomEvent.TrackSubscribed, onTrackSubscribed);
    return () => {
      room.off(RoomEvent.Reconnecting, onReconnecting);
      room.off(RoomEvent.Reconnected, onReconnected);
      room.off(RoomEvent.TrackSubscribed, onTrackSubscribed);
    };
  }, [
    room,
    localParticipant,
    micMuted,
    videoEnabled,
    onConnectionStateChange,
    syncRemoteVideoPublications,
  ]);

  // Real 2-second WebRTC getStats() polling loop (shared AdaptiveTierController & QA-06 recorder)
  useEffect(() => {
    prevSnapshotRef.current = null;
    let cancelled = false;
    let inFlight = false;

    const interval = setInterval(() => {
      if (inFlight || cancelled) return;
      inFlight = true;
      void (async () => {
        try {
          const mediaConnected = room.state === ConnectionState.Connected;
          const promises: Promise<unknown>[] = [];

          if (mediaConnected) {
            for (const pub of room.localParticipant.trackPublications.values()) {
              if (pub.track) {
                promises.push(pub.track.getRTCStatsReport().catch(() => undefined));
              }
            }
            for (const p of room.remoteParticipants.values()) {
              for (const pub of p.trackPublications.values()) {
                if (pub.track) {
                  promises.push(pub.track.getRTCStatsReport().catch(() => undefined));
                }
              }
            }
          }

          const resolved = await Promise.all(promises);
          if (cancelled) return;
          const reports = resolved.filter(Boolean) as unknown as StatsReportLike[];
          const snapshot = parseWebRtcStatsReports(
            reports,
            prevSnapshotRef.current,
            Date.now(),
            mediaConnected,
          );
          prevSnapshotRef.current = snapshot;

          const decision = tierController.evaluate(snapshot);
          recorder.record(
            snapshot,
            decision.tier,
            room.state,
            decision.changed ? `auto:${decision.tier}` : '',
          );
          onTelemetryUpdate(snapshot, recorder.getSummary());

          if (decision.changed) {
            const reason =
              decision.tier === 'TIER_2_AUDIO_ONLY'
                ? `Auto-switched to Audio-Only (${snapshot.packetLossPercent}% loss, ${snapshot.rttMs}ms RTT).`
                : decision.tier === 'TIER_1_VIDEO_AUDIO'
                  ? 'Link stable for 20s — restored video on lowest simulcast layer.'
                  : 'No media for 15s — switched to Tier 3 messaging fallback.';
            onAutoTierChange(decision.tier, reason);
          }
        } catch {
          // Ignore transient stats errors while room is reconnecting or closing
        } finally {
          inFlight = false;
        }
      })();
    }, DEFAULT_TIER_POLICY.sampleIntervalMs);

    return () => {
      cancelled = true;
      clearInterval(interval);
    };
  }, [room, tierController, recorder, onAutoTierChange, onTelemetryUpdate]);

  const remoteCameraTrack = tracks.find((t) => isTrackReference(t) && !t.participant.isLocal);
  const localCameraTrack = tracks.find((t) => isTrackReference(t) && t.participant.isLocal);

  return (
    <View style={styles.mediaBox}>
      <Text style={styles.meta}>
        Remote participants: {remoteParticipants.length} | Mic: {micMuted ? 'Muted' : 'Live'} |{' '}
        Mode: {manualAudioOnly ? 'Manual Audio-Only' : tier}
      </Text>

      {videoEnabled && (
        <View style={styles.videoGrid}>
          {remoteCameraTrack && isTrackReference(remoteCameraTrack) ? (
            <VideoTrack
              key={remoteCameraTrack.publication.trackSid}
              trackRef={remoteCameraTrack}
              style={styles.remoteVideo}
              objectFit="cover"
              zOrder={0}
            />
          ) : (
            <View style={[styles.remoteVideo, styles.videoPlaceholder]}>
              <Text style={styles.placeholderText}>Waiting for clinician video...</Text>
            </View>
          )}

          {localCameraTrack && isTrackReference(localCameraTrack) && (
            <VideoTrack
              key={localCameraTrack.publication.trackSid}
              trackRef={localCameraTrack}
              style={styles.localVideo}
              objectFit="cover"
              mirror={true}
              zOrder={1}
            />
          )}
        </View>
      )}
    </View>
  );
}

export function App() {
  const [consultationId, setConsultationId] = useState('');
  const [callState, setCallState] = useState<
    'IDLE' | 'WAITING' | 'CONNECTING' | 'CONNECTED' | 'RECONNECTING' | 'ENDED'
  >('IDLE');
  const [tier, setTier] = useState<ConsultationTier>('TIER_2_AUDIO_ONLY');
  const [manualAudioOnly, setManualAudioOnly] = useState(true);
  const [forceLowResVideo, setForceLowResVideo] = useState(false);
  const [micMuted, setMicMuted] = useState(false);
  const [readyCount, setReadyCount] = useState(0);
  const [pendingOutboxCount, setPendingOutboxCount] = useState(0);
  const [joinSession, setJoinSession] = useState<JoinTokenResponse | null>(null);
  const [latestSnapshot, setLatestSnapshot] = useState<ParsedRtcSnapshot | null>(null);
  const [qaSummary, setQaSummary] = useState<Qa06Summary | null>(null);
  const [statusMessage, setStatusMessage] = useState(
    'Open a consultation or paste Consultation UUID from Web.',
  );

  const [messages, setMessages] = useState<ConsultationMessage[]>([]);
  const [draftMessage, setDraftMessage] = useState('');

  const [storageStatus, setStorageStatus] = useState('Opening encrypted storage…');

  const wsRef = useRef<WebSocket | null>(null);
  const wsRetryRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const wsAttemptRef = useRef(0);
  const activeConsultationIdRef = useRef('');
  const tierControllerRef = useRef(new AdaptiveTierController('TIER_2_AUDIO_ONLY'));
  const recorderRef = useRef(new Qa06MetricsRecorder());
  const outboxRef = useRef(new InMemoryOutboxQueue());

  const api = useMemo(
    () =>
      new Doc2UApiClient({
        baseUrl: API_BASE_URL,
        getAuthHeaders: (): Record<string, string> =>
          signedIn
            ? { authorization: `Bearer ${signedIn.token}` }
            : {
                'x-dev-user-id': SEED_IDS.PATIENT_A_ID,
                'x-dev-hospital-id': SEED_IDS.HOSPITAL_A_ID,
                'x-dev-role': 'PATIENT',
              },
      }),
    [],
  );

  const refreshMessages = useCallback(
    async (targetId: string) => {
      if (!targetId) return;
      try {
        const list = await api.listMessages(targetId);
        setMessages(list);
      } catch {
        // Ignore transient offline failures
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
        await api.sendMessage(record.resource_id, { client_message_id: clientMessageId, body });
        return { status: 'ACKNOWLEDGED' };
      } catch (err) {
        return outboxResultForHttpStatus(err instanceof ApiError ? err.status : undefined);
      }
    });

    const remaining = (await outboxRef.current.listPending(Date.now() + 86_400_000)).length;
    setPendingOutboxCount(remaining);
    if (result.rejected > 0) {
      setStatusMessage(`${result.rejected} message(s) were refused by the server and not sent.`);
    }
    if (result.flushed > 0 && activeConsultationIdRef.current) {
      await refreshMessages(activeConsultationIdRef.current);
      setStatusMessage(`Flushed ${result.flushed} queued message(s).`);
    }
  }, [api, refreshMessages]);

  useEffect(() => {
    activeConsultationIdRef.current = consultationId.trim();
  }, [consultationId]);

  useEffect(() => {
    const timer = setInterval(() => {
      void flushPendingMessages();
    }, 5_000);
    return () => {
      clearInterval(timer);
    };
  }, [flushPendingMessages]);

  useEffect(() => {
    return () => {
      clearTimeout(wsRetryRef.current);
      wsRef.current?.close();
      wsRef.current = null;
      void AudioSession.stopAudioSession();
    };
  }, []);

  useEffect(() => {
    getLocalDatabase().then(
      () => setStorageStatus('Encrypted storage ready'),
      (err: unknown) =>
        setStorageStatus(err instanceof Error ? err.message : 'Encrypted storage unavailable'),
    );
  }, []);

  function buildWsUrl(): string {
    const sep = WS_URL.includes('?') ? '&' : '?';
    return (
      `${WS_URL}${sep}dev_user_id=${encodeURIComponent(SEED_IDS.PATIENT_A_ID)}` +
      `&dev_hospital_id=${encodeURIComponent(SEED_IDS.HOSPITAL_A_ID)}` +
      `&dev_role=PATIENT`
    );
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
          setForceLowResVideo(false);
          setJoinSession(null);
          void AudioSession.stopAudioSession();
          setCallState('ENDED');
          setStatusMessage('Consultation ended for everyone.');
        }
      } else if (parsed.type === 'consultation.tier') {
        // A peer's video/audio choice must never change this device's media. An explicit switch
        // to Tier 3 ends the call for both sides.
        if (parsed.tier === 'TIER_3_ASYNC_MESSAGING') {
          setForceLowResVideo(false);
          setTier(parsed.tier);
          setJoinSession(null);
          void AudioSession.stopAudioSession();
          setCallState('WAITING');
          setStatusMessage('Session switched to Tier 3 asynchronous messaging.');
        }
      } else if (parsed.type === 'message.delivered') {
        void refreshMessages(targetConsultationId);
      } else if (parsed.type === 'error') {
        setStatusMessage(`Waiting room error (${parsed.code}): ${parsed.message}`);
      }
    };
  }

  const sendTierSignal = useCallback((nextTier: ConsultationTier) => {
    const id = activeConsultationIdRef.current;
    if (wsRef.current?.readyState === WebSocket.OPEN && id) {
      wsRef.current.send(
        JSON.stringify({
          type: 'consultation.tier',
          consultation_id: id,
          tier: nextTier,
        }),
      );
    }
  }, []);

  const handleAutoTierChange = useCallback(
    (nextTier: ConsultationTier, reason: string) => {
      setTier(nextTier);
      setStatusMessage(reason);
      // Automatic Tier 3 stays local: announcing it would end the call for the other person
      if (nextTier !== 'TIER_3_ASYNC_MESSAGING') sendTierSignal(nextTier);
    },
    [sendTierSignal],
  );

  const handleTelemetryUpdate = useCallback((snapshot: ParsedRtcSnapshot, summary: Qa06Summary) => {
    setLatestSnapshot(snapshot);
    setQaSummary(summary);
  }, []);

  const handleRoomConnectionStateChange = useCallback(
    (state: 'CONNECTED' | 'RECONNECTING') => {
      setCallState(state);
      if (state === 'RECONNECTING') {
        setStatusMessage('Connection interrupted — attempting automatic reconnection...');
      } else {
        setStatusMessage('Reconnected automatically! Audio-first link restored.');
        void flushPendingMessages();
      }
    },
    [flushPendingMessages],
  );

  async function handleOpenFromSeededAppointment() {
    try {
      const created = await api.createConsultation({
        appointment_id: signedIn?.appointmentId ?? SEED_IDS.APPOINTMENT_A_ID,
      });
      setConsultationId(created.id);
      const localTier: ConsultationTier =
        created.current_tier === 'TIER_3_ASYNC_MESSAGING'
          ? 'TIER_3_ASYNC_MESSAGING'
          : manualAudioOnly
            ? 'TIER_2_AUDIO_ONLY'
            : 'TIER_1_VIDEO_AUDIO';
      setTier(localTier);
      connectWaitingRoom(created.id);
      await refreshMessages(created.id);
      setStatusMessage(`Waiting room joined (${created.id.slice(0, 8)}...).`);
    } catch (err) {
      setStatusMessage(err instanceof Error ? err.message : 'Failed to open consultation');
    }
  }

  async function handleJoinCall() {
    const trimmed = consultationId.trim();
    if (!trimmed) {
      setStatusMessage('Open or paste a Consultation UUID first.');
      return;
    }

    try {
      setCallState('CONNECTING');
      if (!wsRef.current || wsRef.current.readyState !== WebSocket.OPEN) {
        connectWaitingRoom(trimmed);
      }
      await refreshMessages(trimmed);
      await AudioSession.startAudioSession();

      const join = await api.getJoinToken(trimmed);
      setForceLowResVideo(false);
      tierControllerRef.current = new AdaptiveTierController('TIER_2_AUDIO_ONLY');
      const activeTier = tierControllerRef.current.setManualAudioOnly(manualAudioOnly, true);
      recorderRef.current.reset();
      setJoinSession(join);
      setMicMuted(false);
      setTier(activeTier);
    } catch (err) {
      setCallState('IDLE');
      setStatusMessage(err instanceof Error ? err.message : 'Failed to join call');
    }
  }

  function handleToggleAudioOnly() {
    const nextAudioOnly = !manualAudioOnly;
    setManualAudioOnly(nextAudioOnly);
    if (nextAudioOnly) {
      setForceLowResVideo(false);
    }
    const nextTier = tierControllerRef.current.setManualAudioOnly(nextAudioOnly, true);
    setTier(nextTier);
    if (nextTier !== 'TIER_3_ASYNC_MESSAGING') sendTierSignal(nextTier);
  }

  function handleToggleForceLowResVideo() {
    const nextForce = !forceLowResVideo;
    setForceLowResVideo(nextForce);
    if (nextForce) {
      setManualAudioOnly(false);
    }
    const nextTier = tierControllerRef.current.setForceLowResVideo(nextForce);
    setTier(nextTier);
    if (nextTier !== 'TIER_3_ASYNC_MESSAGING') sendTierSignal(nextTier);
    setStatusMessage(
      nextForce
        ? 'Low-Res Video Check enabled — holding lowest simulcast layer on weak 3G.'
        : 'Returned to automatic adaptive tiers.',
    );
  }

  async function handleLeave() {
    setForceLowResVideo(false);
    setJoinSession(null);
    await AudioSession.stopAudioSession();
    setCallState('ENDED');
    setStatusMessage('Call ended.');
  }

  async function handleEndForEveryone() {
    const id = activeConsultationIdRef.current;
    const socketOpen = wsRef.current?.readyState === WebSocket.OPEN && Boolean(id);

    if (socketOpen) {
      wsRef.current!.send(
        JSON.stringify({
          type: 'consultation.end',
          consultation_id: id,
        }),
      );
    }

    setForceLowResVideo(false);
    setJoinSession(null);
    await AudioSession.stopAudioSession();

    if (socketOpen) {
      setStatusMessage('Ending consultation for everyone…');
    } else {
      setCallState('ENDED');
      setStatusMessage(
        'Call ended on this device. Waiting room is offline — the other person was not notified.',
      );
    }
  }

  async function handleShareCsv() {
    const csv = recorderRef.current.toCsv();
    await Share.share({
      title: 'Doc2U QA-06 WebRTC Telemetry CSV',
      message: csv,
    });
  }

  async function handleSendMessage() {
    const trimmed = consultationId.trim();
    const body = draftMessage.trim();
    if (!trimmed || !body) return;

    const clientMessageId = crypto.randomUUID();
    setDraftMessage('');

    await outboxRef.current.enqueue({
      operation_id: clientMessageId,
      resource_type: 'CONSULTATION_MESSAGE_CREATE',
      resource_id: trimmed,
      base_version: 0,
      payload: { client_message_id: clientMessageId, body },
    });
    setPendingOutboxCount((await outboxRef.current.listPending(Date.now() + 86_400_000)).length);
    await flushPendingMessages();
  }

  return (
    <SafeAreaView style={styles.container}>
      <StatusBar style="dark" />
      <ScrollView contentContainerStyle={styles.scroll}>
        <Text style={styles.title}>Doc2U Telehealth — Android</Text>
        <Text style={styles.meta}>
          State: {callState} | Tier: {tier} | Ready: {readyCount} | Queued: {pendingOutboxCount}
        </Text>
        <Text style={styles.meta}>{storageStatus}</Text>
        <Text style={styles.status}>{statusMessage}</Text>

        {tier === 'TIER_3_ASYNC_MESSAGING' && (
          <View style={styles.warningBanner}>
            <Text style={styles.warningText}>
              Tier 3 Async Messaging (Not a live call). For urgent emergencies, seek immediate
              in-person hospital care.
            </Text>
          </View>
        )}

        <TextInput
          style={styles.input}
          placeholder="Consultation UUID"
          value={consultationId}
          onChangeText={setConsultationId}
          autoCapitalize="none"
        />

        <View style={styles.buttons}>
          <Button
            title="1. Open Seeded Consultation & Waiting Room"
            onPress={() => void handleOpenFromSeededAppointment()}
          />
          <Button
            title="2. Join LiveKit Call"
            onPress={() => void handleJoinCall()}
            disabled={!consultationId.trim()}
          />
          <Button
            title={manualAudioOnly ? 'Switch to Video + Audio' : 'Switch to Audio-Only'}
            onPress={handleToggleAudioOnly}
          />
          <Button
            title={forceLowResVideo ? 'Exit Low-Res Video Check' : 'Low-Res Video Check'}
            onPress={handleToggleForceLowResVideo}
            disabled={callState !== 'CONNECTED'}
          />
          <Button
            title={micMuted ? 'Unmute Mic' : 'Mute Mic'}
            onPress={() => setMicMuted((m) => !m)}
            disabled={callState !== 'CONNECTED'}
          />
          <Button title="End Call" onPress={() => void handleLeave()} disabled={!joinSession} />
          <Button
            title="End Call for Everyone"
            onPress={() => void handleEndForEveryone()}
            disabled={!consultationId.trim()}
          />
        </View>

        {joinSession && (
          <LiveKitRoom
            serverUrl={joinSession.livekit_url}
            token={joinSession.token}
            connect={true}
            audio={true}
            video={!manualAudioOnly}
            options={{
              adaptiveStream: false,
              dynacast: true,
              videoCaptureDefaults: {
                resolution: { width: 640, height: 360, frameRate: 15 },
              },
              publishDefaults: {
                simulcast: true,
                videoSimulcastLayers: [VideoPresets.h90, VideoPresets.h180],
                videoEncoding: { maxBitrate: 350_000, maxFramerate: 15 },
              },
            }}
            onConnected={() => {
              setCallState('CONNECTED');
              setStatusMessage(
                `Connected (${manualAudioOnly ? 'Audio-Only' : 'Video + Audio'}). QA-06 stats active.`,
              );
              void flushPendingMessages();
            }}
            onDisconnected={() => {
              setForceLowResVideo(false);
              setJoinSession(null);
              setCallState('ENDED');
              void AudioSession.stopAudioSession();
            }}
            onError={(err) => {
              setStatusMessage(err.message);
            }}
          >
            <ActiveRoomMediaView
              tier={tier}
              manualAudioOnly={manualAudioOnly}
              micMuted={micMuted}
              tierController={tierControllerRef.current}
              recorder={recorderRef.current}
              onAutoTierChange={handleAutoTierChange}
              onTelemetryUpdate={handleTelemetryUpdate}
              onConnectionStateChange={handleRoomConnectionStateChange}
            />
          </LiveKitRoom>
        )}

        <View style={styles.telemetryBox}>
          <Text style={styles.sectionTitle}>QA-06 Network Telemetry (2s)</Text>
          {latestSnapshot ? (
            <Text style={styles.meta}>
              Loss: {latestSnapshot.packetLossPercent}% | RTT: {latestSnapshot.rttMs} ms | Bitrate:{' '}
              {latestSnapshot.availableBitrateKbps ?? 'n/a'} kbps
              {qaSummary
                ? `\nSamples: ${qaSummary.sampleCount} | Intelligible: ${qaSummary.intelligibleAudioPercent}% | Degrade: ${
                    qaSummary.degradeToAudioLatencyMs === null
                      ? '—'
                      : `${(qaSummary.degradeToAudioLatencyMs / 1000).toFixed(1)}s`
                  }`
                : ''}
            </Text>
          ) : (
            <Text style={styles.meta}>Join a call to record live metrics.</Text>
          )}
          <Button
            title="Share QA-06 CSV"
            onPress={() => void handleShareCsv()}
            disabled={!qaSummary || qaSummary.sampleCount === 0}
          />
        </View>

        <View style={styles.chatBox}>
          <Text style={styles.sectionTitle}>Consultation Messages</Text>
          {messages.length === 0 ? (
            <Text style={styles.meta}>No messages yet.</Text>
          ) : (
            messages.map((m) => (
              <Text key={m.id} style={styles.messageRow}>
                {m.sender_id === SEED_IDS.CLINICIAN_A_ID ? 'Clinician: ' : 'Patient: '}
                {m.body}
              </Text>
            ))
          )}
          <View style={styles.chatInputRow}>
            <TextInput
              style={[styles.input, styles.chatInput]}
              placeholder="Message..."
              value={draftMessage}
              onChangeText={setDraftMessage}
              maxLength={2000}
            />
            <Button
              title="Send"
              onPress={() => void handleSendMessage()}
              disabled={!consultationId.trim() || !draftMessage.trim()}
            />
          </View>
        </View>
      </ScrollView>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: '#ffffff' },
  scroll: { padding: 18, gap: 12 },
  title: { fontSize: 21, fontWeight: '700', color: '#0f172a' },
  sectionTitle: { fontSize: 15, fontWeight: '600', color: '#0f172a', marginBottom: 4 },
  meta: { fontSize: 13, color: '#334155' },
  status: { fontSize: 13, color: '#0f766e' },
  warningBanner: {
    backgroundColor: '#fef3c7',
    borderColor: '#f59e0b',
    borderWidth: 1,
    borderRadius: 6,
    padding: 10,
  },
  warningText: { color: '#92400e', fontSize: 13 },
  input: {
    borderWidth: 1,
    borderColor: '#cbd5e1',
    borderRadius: 6,
    padding: 10,
  },
  buttons: { gap: 8 },
  mediaBox: {
    borderWidth: 1,
    borderColor: '#cbd5e1',
    borderRadius: 8,
    padding: 10,
    gap: 8,
  },
  telemetryBox: {
    borderWidth: 1,
    borderColor: '#cbd5e1',
    borderRadius: 8,
    padding: 12,
    gap: 8,
    backgroundColor: '#f8fafc',
  },
  videoGrid: { gap: 8 },
  remoteVideo: {
    width: '100%',
    height: 220,
    backgroundColor: '#0f172a',
    borderRadius: 8,
  },
  localVideo: {
    width: 120,
    height: 90,
    backgroundColor: '#1e293b',
    borderRadius: 8,
    alignSelf: 'flex-end',
  },
  videoPlaceholder: {
    justifyContent: 'center',
    alignItems: 'center',
  },
  placeholderText: { color: '#cbd5e1', fontSize: 13 },
  chatBox: {
    borderWidth: 1,
    borderColor: '#cbd5e1',
    borderRadius: 8,
    padding: 12,
    gap: 6,
  },
  messageRow: { fontSize: 13, color: '#1e293b' },
  chatInputRow: { flexDirection: 'row', gap: 8, alignItems: 'center', marginTop: 4 },
  chatInput: { flex: 1 },
});
