import { Doc2UApiClient } from '@doc2u/api-client';
import type { ConsultationTier, ServerWsEvent } from '@doc2u/contracts';
import { AdaptiveTierController } from '@doc2u/sync-core';
import { Room, RoomEvent, Track, type RemoteTrack } from 'livekit-client';
import { useEffect, useMemo, useRef, useState } from 'react';

const API_BASE_URL = import.meta.env.VITE_API_BASE_URL ?? 'http://localhost:3000/api/v1';
const WS_URL = import.meta.env.VITE_WS_URL ?? 'ws://localhost:3000/ws';

export function App() {
  const [appointmentId, setAppointmentId] = useState('33333333-3333-4333-8333-333333333333');
  const [consultationId, setConsultationId] = useState('');
  const [callState, setCallState] = useState<'IDLE' | 'WAITING' | 'CONNECTING' | 'CONNECTED'>(
    'IDLE',
  );
  const [tier, setTier] = useState<ConsultationTier>('TIER_2_AUDIO_ONLY');
  const [manualAudioOnly, setManualAudioOnly] = useState(true);
  const [readyCount, setReadyCount] = useState(0);
  const [statusLog, setStatusLog] = useState<string>('Ready to open or join a consultation.');

  const roomRef = useRef<Room | null>(null);
  const wsRef = useRef<WebSocket | null>(null);
  const remoteAudioRef = useRef<HTMLAudioElement | null>(null);
  const remoteVideoRef = useRef<HTMLVideoElement | null>(null);
  const tierControllerRef = useRef(new AdaptiveTierController('TIER_2_AUDIO_ONLY'));

  const api = useMemo(
    () =>
      new Doc2UApiClient({
        baseUrl: API_BASE_URL,
        getAuthHeaders: () => ({
          'x-dev-user-id': '11111111-1111-4111-8111-111111111111',
          'x-dev-hospital-id': 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
          'x-dev-role': 'CLINICIAN',
        }),
      }),
    [],
  );

  useEffect(() => {
    return () => {
      void roomRef.current?.disconnect();
      wsRef.current?.close();
    };
  }, []);

  function connectWaitingRoom(targetConsultationId: string) {
    wsRef.current?.close();
    const ws = new WebSocket(WS_URL);
    wsRef.current = ws;

    ws.onopen = () => {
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
      setCallState('WAITING');
    };

    ws.onmessage = (event) => {
      const parsed = JSON.parse(String(event.data)) as ServerWsEvent;
      if (parsed.type === 'consultation.state') {
        setReadyCount(parsed.ready_participant_count);
      } else if (parsed.type === 'consultation.tier') {
        setTier(parsed.tier);
      }
    };
  }

  async function handleOpenConsultation() {
    try {
      const created = await api.createConsultation({ appointment_id: appointmentId });
      setConsultationId(created.id);
      setTier(created.current_tier);
      setStatusLog(`Consultation opened (room ${created.room_name.slice(0, 8)}...).`);
      connectWaitingRoom(created.id);
    } catch (err) {
      setStatusLog(err instanceof Error ? err.message : 'Failed to open consultation');
    }
  }

  async function handleJoinCall() {
    if (!consultationId) {
      setStatusLog('Open or paste a consultation ID first.');
      return;
    }

    try {
      setCallState('CONNECTING');
      const join = await api.getJoinToken(consultationId);

      const room = new Room({
        adaptiveStream: true,
        dynacast: true,
      });
      roomRef.current = room;

      room.on(RoomEvent.TrackSubscribed, (track: RemoteTrack) => {
        if (track.kind === Track.Kind.Audio && remoteAudioRef.current) {
          track.attach(remoteAudioRef.current);
        }
        if (track.kind === Track.Kind.Video && remoteVideoRef.current) {
          track.attach(remoteVideoRef.current);
        }
      });

      room.on(RoomEvent.Disconnected, () => {
        setCallState('IDLE');
        setStatusLog('Call ended.');
      });

      await room.connect(join.livekit_url, join.token);
      // Audio-first (ADR-003): enable microphone first; camera only if user turns off audio-only
      await room.localParticipant.setMicrophoneEnabled(true);
      await room.localParticipant.setCameraEnabled(!manualAudioOnly);

      setCallState('CONNECTED');
      setStatusLog(`Connected to LiveKit (${manualAudioOnly ? 'Audio-only' : 'Video + Audio'}).`);
    } catch (err) {
      setCallState('IDLE');
      setStatusLog(err instanceof Error ? err.message : 'Failed to join LiveKit room');
    }
  }

  async function handleToggleAudioOnly() {
    const nextAudioOnly = !manualAudioOnly;
    setManualAudioOnly(nextAudioOnly);
    const nextTier = nextAudioOnly ? 'TIER_2_AUDIO_ONLY' : 'TIER_1_VIDEO_AUDIO';
    tierControllerRef.current.setManualAudioOnly(nextAudioOnly);
    setTier(nextTier);

    if (roomRef.current) {
      await roomRef.current.localParticipant.setCameraEnabled(!nextAudioOnly);
    }
    if (wsRef.current?.readyState === WebSocket.OPEN && consultationId) {
      wsRef.current.send(
        JSON.stringify({
          type: 'consultation.tier',
          consultation_id: consultationId,
          tier: nextTier,
        }),
      );
    }
  }

  async function handleLeaveCall() {
    await roomRef.current?.disconnect();
    roomRef.current = null;
    setCallState('IDLE');
  }

  return (
    <main
      style={{
        fontFamily: 'system-ui, sans-serif',
        maxWidth: 720,
        margin: '2rem auto',
        padding: '0 1rem',
      }}
    >
      <h1>Doc2U Telehealth — Web PWA</h1>
      <p style={{ color: '#475569' }}>
        Audio-first adaptive teleconsultation (LiveKit SFU + /ws waiting room)
      </p>

      <section
        style={{
          border: '1px solid #cbd5e1',
          borderRadius: 8,
          padding: '1rem',
          marginBottom: '1rem',
        }}
      >
        <div>
          <strong>Call State:</strong> {callState} | <strong>Tier:</strong> {tier} |{' '}
          <strong>Waiting Room Ready:</strong> {readyCount}
        </div>
        <p style={{ marginTop: 8, color: '#0f766e' }}>{statusLog}</p>
      </section>

      <section style={{ display: 'grid', gap: '0.75rem', marginBottom: '1rem' }}>
        <label>
          Appointment UUID
          <input
            value={appointmentId}
            onChange={(e) => setAppointmentId(e.target.value)}
            style={{ width: '100%', padding: 8, marginTop: 4 }}
          />
        </label>
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
          <button type="button" onClick={handleOpenConsultation}>
            1. Open Consultation & Join Waiting Room
          </button>
          <button type="button" onClick={handleJoinCall} disabled={!consultationId}>
            2. Join LiveKit Call
          </button>
          <button type="button" onClick={handleToggleAudioOnly}>
            {manualAudioOnly ? 'Switch to Video + Audio' : 'Switch to Audio-Only'}
          </button>
          <button type="button" onClick={handleLeaveCall} disabled={callState !== 'CONNECTED'}>
            End Call
          </button>
        </div>
        <label>
          Consultation UUID (share with second tab / Android phone)
          <input
            value={consultationId}
            onChange={(e) => setConsultationId(e.target.value)}
            placeholder="Paste consultation UUID to join an existing room"
            style={{ width: '100%', padding: 8, marginTop: 4 }}
          />
        </label>
      </section>

      <section>
        <audio ref={remoteAudioRef} autoPlay playsInline />
        <video
          ref={remoteVideoRef}
          autoPlay
          playsInline
          style={{
            width: '100%',
            maxHeight: 320,
            background: '#0f172a',
            borderRadius: 8,
            display: tier === 'TIER_1_VIDEO_AUDIO' ? 'block' : 'none',
          }}
        />
      </section>
    </main>
  );
}
