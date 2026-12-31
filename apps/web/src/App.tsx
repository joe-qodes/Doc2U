import { Doc2UApiClient } from '@doc2u/api-client';
import {
  SEED_IDS,
  type ConsultationMessage,
  type ConsultationTier,
  type Role,
  type ServerWsEvent,
} from '@doc2u/contracts';
import { AdaptiveTierController, InMemoryOutboxQueue } from '@doc2u/sync-core';
import { Room, RoomEvent, Track, type LocalVideoTrack, type RemoteTrack } from 'livekit-client';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { API_BASE_URL } from './dev-session';
import { NotesPanel } from './features/notes/NotesPanel';
import { notesWorkspace } from './features/notes/compose';
import { prescriptionComposer } from './features/prescriptions/compose';
import { PrescriptionForm } from './features/prescriptions/PrescriptionForm';

const WS_URL = import.meta.env.VITE_WS_URL ?? 'ws://localhost:3000/ws';

export function App() {
  const [devRole, setDevRole] = useState< Extract<Role, 'CLINICIAN' | 'PATIENT'> >('CLINICIAN');
  const [appointmentId, setAppointmentId] = useState<string>(SEED_IDS.APPOINTMENT_A_ID);
  const [consultationId, setConsultationId] = useState('');
  const [callState, setCallState] = useState<
    'IDLE' | 'WAITING' | 'CONNECTING' | 'CONNECTED' | 'ENDED'
  >('IDLE');
  const [tier, setTier] = useState<ConsultationTier>('TIER_2_AUDIO_ONLY');
  const [manualAudioOnly, setManualAudioOnly] = useState(true);
  const [micMuted, setMicMuted] = useState(false);
  const [readyCount, setReadyCount] = useState(0);
  const [remoteCount, setRemoteCount] = useState(0);
  const [statusLog, setStatusLog] = useState<string>('Ready to open or join a consultation.');

  // Tier 3 asynchronous fallback messaging state
  const [messages, setMessages] = useState<ConsultationMessage[]>([]);
  const [draftMessage, setDraftMessage] = useState('');

  const roomRef = useRef<Room | null>(null);
  const wsRef = useRef<WebSocket | null>(null);
  const remoteAudioRef = useRef<HTMLAudioElement | null>(null);
  const remoteVideoRef = useRef<HTMLVideoElement | null>(null);
  const localVideoRef = useRef<HTMLVideoElement | null>(null);
  const tierControllerRef = useRef(new AdaptiveTierController('TIER_2_AUDIO_ONLY'));
  const outboxRef = useRef(new InMemoryOutboxQueue());

  const actorUserId =
    devRole === 'CLINICIAN' ? SEED_IDS.CLINICIAN_A_ID : SEED_IDS.PATIENT_A_ID;

  const api = useMemo(
    () =>
      new Doc2UApiClient({
        baseUrl: API_BASE_URL,
        getAuthHeaders: () => ({
          'x-dev-user-id': actorUserId,
          'x-dev-hospital-id': SEED_IDS.HOSPITAL_A_ID,
          'x-dev-role': devRole,
        }),
      }),
    [actorUserId, devRole],
  );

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

  useEffect(() => {
    return () => {
      void roomRef.current?.disconnect();
      wsRef.current?.close();
    };
  }, []);

  function attachLocalVideoPreview(room: Room, enabled: boolean) {
    if (!localVideoRef.current) return;
    const pub = room.localParticipant.getTrackPublication(Track.Source.Camera);
    const track = pub?.videoTrack as LocalVideoTrack | undefined;
    if (enabled && track) {
      track.attach(localVideoRef.current);
    } else {
      localVideoRef.current.srcObject = null;
    }
  }

  function buildWsUrl(): string {
    const url = new URL(WS_URL);
    url.searchParams.set('dev_user_id', actorUserId);
    url.searchParams.set('dev_hospital_id', SEED_IDS.HOSPITAL_A_ID);
    url.searchParams.set('dev_role', devRole);
    return url.toString();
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
        if (parsed.tier === 'TIER_3_ASYNC_MESSAGING' && roomRef.current) {
          void roomRef.current.disconnect();
          roomRef.current = null;
          setRemoteCount(0);
          setCallState('WAITING');
          setStatusLog('Peer switched session to Tier 3 asynchronous messaging.');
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
      setTier(created.current_tier);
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
      setTier(found.current_tier);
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

      await roomRef.current?.disconnect();
      const room = new Room({
        adaptiveStream: true,
        dynacast: true,
        videoCaptureDefaults: {
          resolution: { width: 640, height: 360, frameRate: 15 },
        },
      });
      roomRef.current = room;

      const syncParticipantCount = () => {
        setRemoteCount(room.remoteParticipants.size);
      };

      room.on(RoomEvent.ParticipantConnected, syncParticipantCount);
      room.on(RoomEvent.ParticipantDisconnected, syncParticipantCount);

      room.on(RoomEvent.TrackSubscribed, (track: RemoteTrack) => {
        if (track.kind === Track.Kind.Audio && remoteAudioRef.current) {
          track.attach(remoteAudioRef.current);
        }
        if (track.kind === Track.Kind.Video && remoteVideoRef.current) {
          track.attach(remoteVideoRef.current);
        }
      });

      room.on(RoomEvent.TrackUnsubscribed, (track: RemoteTrack) => {
        track.detach();
      });

      room.on(RoomEvent.Disconnected, () => {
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

      const activeTier: ConsultationTier = manualAudioOnly
        ? 'TIER_2_AUDIO_ONLY'
        : 'TIER_1_VIDEO_AUDIO';
      setTier(activeTier);
      setCallState('CONNECTED');
      setStatusLog(
        `Connected to LiveKit (${manualAudioOnly ? 'Tier 2: Audio-Only' : 'Tier 1: Video + Audio'}).`,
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
    const nextTier = tierControllerRef.current.setManualAudioOnly(nextAudioOnly, true);
    setTier(nextTier);

    if (roomRef.current) {
      await roomRef.current.localParticipant.setCameraEnabled(!nextAudioOnly);
      attachLocalVideoPreview(roomRef.current, !nextAudioOnly);
    }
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

  async function handleSwitchToTier3Fallback() {
    await roomRef.current?.disconnect();
    roomRef.current = null;
    setTier('TIER_3_ASYNC_MESSAGING');
    setCallState('WAITING');
    setStatusLog('Switched to Tier 3 asynchronous store-and-forward messaging.');
    if (wsRef.current?.readyState === WebSocket.OPEN && consultationId.trim()) {
      wsRef.current.send(
        JSON.stringify({
          type: 'consultation.tier',
          consultation_id: consultationId.trim(),
          tier: 'TIER_3_ASYNC_MESSAGING',
        }),
      );
    }
  }

  async function handleLeaveCall() {
    await roomRef.current?.disconnect();
    roomRef.current = null;
    setCallState('ENDED');
    setRemoteCount(0);
  }

  async function handleSendMessage() {
    const trimmedId = consultationId.trim();
    const body = draftMessage.trim();
    if (!trimmedId || !body) return;

    const clientMessageId = crypto.randomUUID();
    setDraftMessage('');

    const queued = await outboxRef.current.enqueue({
      operation_id: clientMessageId,
      resource_type: 'CONSULTATION_MESSAGE_CREATE',
      resource_id: trimmedId,
      base_version: 0,
      payload: { client_message_id: clientMessageId, body },
    });

    try {
      await outboxRef.current.markInFlight(queued.operation_id);
      await api.sendMessage(trimmedId, {
        client_message_id: clientMessageId,
        body,
      });
      await outboxRef.current.markAcknowledged(queued.operation_id);
      await refreshMessages(trimmedId);
    } catch {
      await outboxRef.current.markFailed(queued.operation_id, 'PENDING');
      setStatusLog('Message saved to local outbox; will retry on reconnection.');
    }
  }

  return (
    <main
      style={{
        fontFamily: 'system-ui, sans-serif',
        maxWidth: 820,
        margin: '1.5rem auto',
        padding: '0 1rem',
      }}
    >
      <header style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
        <div>
          <h1 style={{ margin: 0 }}>Doc2U Telehealth — Web PWA</h1>
          <p style={{ margin: '4px 0 0', color: '#475569', fontSize: 14 }}>
            Audio-first adaptive teleconsultation (LiveKit SFU + /ws waiting room)
          </p>
        </div>
        <label style={{ fontSize: 13 }}>
          Dev Role:{' '}
          <select
            value={devRole}
            onChange={(e) => setDevRole(e.target.value as 'CLINICIAN' | 'PATIENT')}
            disabled={callState === 'CONNECTED'}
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
          <strong>Waiting Room Ready:</strong> {readyCount} | <strong>Remote Peers:</strong>{' '}
          {remoteCount}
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
            onClick={() => void handleSwitchToTier3Fallback()}
            disabled={!consultationId.trim()}
          >
            Fallback Chat (Tier 3)
          </button>
          <button
            type="button"
            onClick={() => void handleLeaveCall()}
            disabled={callState !== 'CONNECTED'}
          >
            End Call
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
