import { Doc2UApiClient } from '@doc2u/api-client';
import {
  SEED_IDS,
  type ConsultationMessage,
  type ConsultationTier,
  type JoinTokenResponse,
  type ServerWsEvent,
} from '@doc2u/contracts';
import { InMemoryOutboxQueue } from '@doc2u/sync-core';
import {
  AudioSession,
  isTrackReference,
  LiveKitRoom,
  useLocalParticipant,
  useRemoteParticipants,
  useTracks,
  VideoTrack,
} from '@livekit/react-native';
import { StatusBar } from 'expo-status-bar';
import { RemoteTrackPublication, Track } from 'livekit-client';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Button,
  SafeAreaView,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import { getLocalDatabase } from './storage/local-database';

const API_BASE_URL =
  process.env.EXPO_PUBLIC_API_BASE_URL ?? 'http://10.0.2.2:3000/api/v1';
const WS_URL = process.env.EXPO_PUBLIC_WS_URL ?? 'ws://10.0.2.2:3000/ws';

function ActiveRoomMediaView({
  manualAudioOnly,
  micMuted,
}: {
  manualAudioOnly: boolean;
  micMuted: boolean;
}) {
  const { localParticipant } = useLocalParticipant();
  const remoteParticipants = useRemoteParticipants();
  const tracks = useTracks([Track.Source.Camera], { onlySubscribed: true });

  useEffect(() => {
    void localParticipant.setMicrophoneEnabled(!micMuted);
  }, [localParticipant, micMuted]);

  useEffect(() => {
    void localParticipant.setCameraEnabled(!manualAudioOnly);
  }, [localParticipant, manualAudioOnly]);

  // Explicitly pause/resume incoming remote video streams on the SFU when toggling Audio-Only
  useEffect(() => {
    for (const participant of remoteParticipants) {
      for (const pub of participant.videoTrackPublications.values()) {
        if (pub instanceof RemoteTrackPublication) {
          pub.setSubscribed(true);
          pub.setEnabled(!manualAudioOnly);
        }
      }
    }
  }, [remoteParticipants, manualAudioOnly, tracks.length]);

  const remoteCameraTrack = tracks.find(
    (t) => isTrackReference(t) && !t.participant.isLocal,
  );
  const localCameraTrack = tracks.find(
    (t) => isTrackReference(t) && t.participant.isLocal,
  );

  return (
    <View style={styles.mediaBox}>
      <Text style={styles.meta}>
        Remote participants in room: {remoteParticipants.length} | Mic:{' '}
        {micMuted ? 'Muted' : 'Live'}
      </Text>

      {!manualAudioOnly && (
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
    'IDLE' | 'WAITING' | 'CONNECTING' | 'CONNECTED' | 'ENDED'
  >('IDLE');
  const [tier, setTier] = useState<ConsultationTier>('TIER_2_AUDIO_ONLY');
  const [manualAudioOnly, setManualAudioOnly] = useState(true);
  const [micMuted, setMicMuted] = useState(false);
  const [readyCount, setReadyCount] = useState(0);
  const [joinSession, setJoinSession] = useState<JoinTokenResponse | null>(null);
  const [statusMessage, setStatusMessage] = useState(
    'Open a consultation or paste Consultation UUID from Web.',
  );

  const [messages, setMessages] = useState<ConsultationMessage[]>([]);
  const [draftMessage, setDraftMessage] = useState('');

  const [storageStatus, setStorageStatus] = useState('Opening encrypted storage…');

  const wsRef = useRef<WebSocket | null>(null);
  const outboxRef = useRef(new InMemoryOutboxQueue());

  const api = useMemo(
    () =>
      new Doc2UApiClient({
        baseUrl: API_BASE_URL,
        getAuthHeaders: () => ({
          'x-dev-user-id': SEED_IDS.PATIENT_A_ID,
          'x-dev-hospital-id': SEED_IDS.HOSPITAL_A_ID,
          'x-dev-role': 'PATIENT',
        }),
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

  useEffect(() => {
    return () => {
      wsRef.current?.close();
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
    wsRef.current?.close();
    const ws = new WebSocket(buildWsUrl());
    wsRef.current = ws;

    ws.onopen = () => {
      if (wsRef.current !== ws) return;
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
      setCallState((prev) => (prev === 'CONNECTED' ? prev : 'WAITING'));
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
      } else if (parsed.type === 'consultation.tier') {
        setTier(parsed.tier);
        if (parsed.tier === 'TIER_3_ASYNC_MESSAGING') {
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

  async function handleOpenFromSeededAppointment() {
    try {
      const created = await api.createConsultation({
        appointment_id: SEED_IDS.APPOINTMENT_A_ID,
      });
      setConsultationId(created.id);
      setTier(created.current_tier);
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
      setJoinSession(join);
      setMicMuted(false);
      setTier(manualAudioOnly ? 'TIER_2_AUDIO_ONLY' : 'TIER_1_VIDEO_AUDIO');
    } catch (err) {
      setCallState('IDLE');
      setStatusMessage(err instanceof Error ? err.message : 'Failed to join call');
    }
  }

  function handleToggleAudioOnly() {
    const nextAudioOnly = !manualAudioOnly;
    setManualAudioOnly(nextAudioOnly);
    const nextTier: ConsultationTier = nextAudioOnly
      ? 'TIER_2_AUDIO_ONLY'
      : 'TIER_1_VIDEO_AUDIO';
    setTier(nextTier);

    if (wsRef.current?.readyState === WebSocket.OPEN && consultationId.trim()) {
      wsRef.current.send(
        JSON.stringify({
          type: 'consultation.tier',
          consultation_id: consultationId.trim(),
          tier: nextTier,
        }),
      );
    }
  }

  async function handleLeave() {
    setJoinSession(null);
    await AudioSession.stopAudioSession();
    setCallState('ENDED');
    setStatusMessage('Call ended.');
  }

  async function handleSendMessage() {
    const trimmed = consultationId.trim();
    const body = draftMessage.trim();
    if (!trimmed || !body) return;

    const clientMessageId = crypto.randomUUID();
    setDraftMessage('');

    const queued = await outboxRef.current.enqueue({
      operation_id: clientMessageId,
      resource_type: 'CONSULTATION_MESSAGE_CREATE',
      resource_id: trimmed,
      base_version: 0,
      payload: { client_message_id: clientMessageId, body },
    });

    try {
      await outboxRef.current.markInFlight(queued.operation_id);
      await api.sendMessage(trimmed, { client_message_id: clientMessageId, body });
      await outboxRef.current.markAcknowledged(queued.operation_id);
      await refreshMessages(trimmed);
    } catch {
      await outboxRef.current.markFailed(queued.operation_id, 'PENDING');
      setStatusMessage('Message saved to outbox; will retry on reconnect.');
    }
  }

  return (
    <SafeAreaView style={styles.container}>
      <StatusBar style="dark" />
      <ScrollView contentContainerStyle={styles.scroll}>
        <Text style={styles.title}>Doc2U Telehealth — Android</Text>
        <Text style={styles.meta}>
          State: {callState} | Tier: {tier} | Waiting Ready: {readyCount}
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
            title={micMuted ? 'Unmute Mic' : 'Mute Mic'}
            onPress={() => setMicMuted((m) => !m)}
            disabled={callState !== 'CONNECTED'}
          />
          <Button
            title="End Call"
            onPress={() => void handleLeave()}
            disabled={!joinSession}
          />
        </View>

        {joinSession && (
          <LiveKitRoom
            serverUrl={joinSession.livekit_url}
            token={joinSession.token}
            connect={true}
            audio={true}
            video={!manualAudioOnly}
            options={{ adaptiveStream: false, dynacast: true }}
            onConnected={() => {
              setCallState('CONNECTED');
              setStatusMessage(
                `Connected (${manualAudioOnly ? 'Audio-Only' : 'Video + Audio'}).`,
              );
            }}
            onDisconnected={() => {
              setJoinSession(null);
              setCallState('ENDED');
              void AudioSession.stopAudioSession();
            }}
            onError={(err) => {
              setStatusMessage(err.message);
            }}
          >
            <ActiveRoomMediaView manualAudioOnly={manualAudioOnly} micMuted={micMuted} />
          </LiveKitRoom>
        )}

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
