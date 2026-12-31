/** Stored in UTC, shown in Ghana time whatever the device is set to. */
export function formatTime(ms: number): string {
  return new Date(ms).toLocaleString('en-GH', {
    timeZone: 'Africa/Accra',
    dateStyle: 'medium',
    timeStyle: 'short',
  });
}
