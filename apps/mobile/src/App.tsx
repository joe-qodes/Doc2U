import { Doc2UApiClient } from '@doc2u/api-client';
import type { ConsultationTier } from '@doc2u/contracts';
import { AudioSession } from '@livekit/react-native';
import { StatusBar } from 'expo-status-bar';
import { Room, RoomEvent } from 'livekit-client';
import { useEffect, useMemo, useRef, useState } from 'react';
import { Button, SafeAreaView, StyleSheet, Text, TextInput, View } from 'react-native';
import { getLocalDatabase } from './storage/local-database';

const API_BASE_URL =
  process.env.EXPO_PUBLIC_API_BASE_URL ?? 'http://192.168.1.100:3000/api/v1';

export function App() {
  const [consultationId, setConsultationId] = useState('');
  const [callState, setCallState] = useState<'IDLE' | 'CONNECTING' | 'CONNECTED'>('IDLE');
  const [tier, setTier] = useState<ConsultationTier>('TIER_2_AUDIO_ONLY');
  const [manualAudioOnly, setManualAudioOnly] = useState(true);
  const [statusMessage, setStatusMessage] = useState('Paste Consultation UUID from Web to join.');

  const [storageStatus, setStorageStatus] = useState('Opening encrypted storage…');

  const roomRef = useRef<Room | null>(null);

  const api = useMemo(
    () =>
      new Doc2UApiClient({
        baseUrl: API_BASE_URL,
        getAuthHeaders: () => ({
          'x-dev-user-id': '22222222-2222-4222-8222-222222222222',
          'x-dev-hospital-id': 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
          'x-dev-role': 'PATIENT',
        }),
      }),
    [],
  );

  useEffect(() => {
    return () => {
      void roomRef.current?.disconnect();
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

  async function handleJoin() {
    if (!consultationId.trim()) {
      setStatusMessage('Enter a Consultation UUID first.');
      return;
    }

    try {
      setCallState('CONNECTING');
      await AudioSession.startAudioSession();
      const join = await api.getJoinToken(consultationId.trim());

      const room = new Room({ adaptiveStream: true, dynacast: true });
      roomRef.current = room;

      room.on(RoomEvent.Disconnected, () => {
        setCallState('IDLE');
        setStatusMessage('Call ended.');
        void AudioSession.stopAudioSession();
      });

      await room.connect(join.livekit_url, join.token);
      await room.localParticipant.setMicrophoneEnabled(true);
      await room.localParticipant.setCameraEnabled(!manualAudioOnly);

      setCallState('CONNECTED');
      setStatusMessage(`Connected (${manualAudioOnly ? 'Audio-Only' : 'Video + Audio'}).`);
    } catch (err) {
      setCallState('IDLE');
      setStatusMessage(err instanceof Error ? err.message : 'Failed to join call');
    }
  }

  async function handleToggleAudioOnly() {
    const nextAudioOnly = !manualAudioOnly;
    setManualAudioOnly(nextAudioOnly);
    setTier(nextAudioOnly ? 'TIER_2_AUDIO_ONLY' : 'TIER_1_VIDEO_AUDIO');
    if (roomRef.current) {
      await roomRef.current.localParticipant.setCameraEnabled(!nextAudioOnly);
    }
  }

  async function handleLeave() {
    await roomRef.current?.disconnect();
    roomRef.current = null;
    await AudioSession.stopAudioSession();
    setCallState('IDLE');
  }

  return (
    <SafeAreaView style={styles.container}>
      <StatusBar style="dark" />
      <Text style={styles.title}>Doc2U Telehealth — Android</Text>
      <Text style={styles.meta}>
        State: {callState} | Tier: {tier}
      </Text>
      <Text style={styles.meta}>{storageStatus}</Text>
      <Text style={styles.status}>{statusMessage}</Text>

      <TextInput
        style={styles.input}
        placeholder="Consultation UUID"
        value={consultationId}
        onChangeText={setConsultationId}
        autoCapitalize="none"
      />

      <View style={styles.buttons}>
        <Button title="Join LiveKit Call" onPress={() => void handleJoin()} />
        <Button
          title={manualAudioOnly ? 'Switch to Video + Audio' : 'Switch to Audio-Only'}
          onPress={() => void handleToggleAudioOnly()}
        />
        <Button
          title="End Call"
          onPress={() => void handleLeave()}
          disabled={callState !== 'CONNECTED'}
        />
      </View>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, padding: 20, gap: 12, backgroundColor: '#ffffff' },
  title: { fontSize: 22, fontWeight: '700', color: '#0f172a' },
  meta: { fontSize: 14, color: '#334155' },
  status: { fontSize: 14, color: '#0f766e' },
  input: {
    borderWidth: 1,
    borderColor: '#cbd5e1',
    borderRadius: 6,
    padding: 10,
  },
  buttons: { gap: 10 },
});
