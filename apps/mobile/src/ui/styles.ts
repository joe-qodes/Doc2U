import { StyleSheet } from 'react-native';

/** Same colours and sizes as the call screen. */
export const ui = StyleSheet.create({
  screen: { padding: 18, gap: 12 },
  title: { fontSize: 21, fontWeight: '700', color: '#0f172a' },
  heading: { fontSize: 15, fontWeight: '600', color: '#0f172a' },
  text: { fontSize: 15, color: '#1e293b' },
  meta: { fontSize: 13, color: '#334155' },
  alert: { fontSize: 13, color: '#b91c1c' },
  card: { borderWidth: 1, borderColor: '#cbd5e1', borderRadius: 8, padding: 12, gap: 6 },
  warning: {
    backgroundColor: '#fef3c7',
    borderColor: '#f59e0b',
    borderWidth: 1,
    borderRadius: 6,
    padding: 10,
    gap: 8,
  },
  warningText: { color: '#92400e', fontSize: 13 },
  input: {
    borderWidth: 1,
    borderColor: '#cbd5e1',
    borderRadius: 6,
    padding: 10,
    fontSize: 15,
    color: '#0f172a',
  },
  editor: { minHeight: 180, textAlignVertical: 'top' },
});

/** Hospital time, whatever the phone is set to. */
export const formatTime = (value: string | number): string =>
  new Date(value).toLocaleString('en-GH', {
    timeZone: 'Africa/Accra',
    dateStyle: 'medium',
    timeStyle: 'short',
  });
