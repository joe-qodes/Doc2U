import { useEffect, useSyncExternalStore } from 'react';
import { Button, Text, View } from 'react-native';
import { formatTime, ui } from '../ui/styles';
import type { AppointmentsModel } from './appointments-model';

export function AppointmentsScreen({ model }: { model: AppointmentsModel }) {
  const state = useSyncExternalStore(model.subscribe, model.getState);

  useEffect(() => {
    // For the QA-01 log. A duration only, never patient data.
    if (state.openedInMs !== null) console.log(`QA-01 cached appointments ${state.openedInMs} ms`);
  }, [state.openedInMs]);

  return (
    <View style={{ gap: 12 }}>
      <Text style={ui.title}>My appointments</Text>
      <Text style={ui.meta}>
        {state.connected === false && 'Offline. Showing the copy on this phone. '}
        {state.syncedAtMs === null
          ? 'Not synced yet.'
          : `Last synced ${formatTime(state.syncedAtMs)}.`}
      </Text>
      {state.message && (
        <Text accessibilityRole="alert" style={ui.alert}>
          {state.message}
        </Text>
      )}
      {state.appointments?.length === 0 && <Text style={ui.text}>No appointments yet.</Text>}
      {state.appointments === null && !state.loading && (
        <Text style={ui.text}>Connect once to load your appointments.</Text>
      )}
      {state.appointments?.map((appointment) => (
        <View key={appointment.id} style={ui.card}>
          <Text style={ui.text}>{formatTime(appointment.start_at)}</Text>
          <Text style={ui.meta}>{STATUS[appointment.status] ?? appointment.status}</Text>
        </View>
      ))}
      <Button
        title={state.loading ? 'Refreshing…' : 'Refresh'}
        onPress={() => void model.refresh()}
        disabled={state.loading}
      />
    </View>
  );
}

const STATUS: Record<string, string> = { BOOKED: 'Booked', CANCELLED: 'Cancelled' };
