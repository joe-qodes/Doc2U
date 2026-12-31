/**
 * PostgreSQL when DATABASE_URL is set. Without it the API keeps everything in memory, which is
 * enough for quick local work and tests but loses the data on restart, so production refuses.
 */
export function chooseStorage<T>(inMemory: new () => T, postgres: new () => T): T {
  if (process.env.DATABASE_URL) return new postgres();
  if (process.env.NODE_ENV === 'production') throw new Error('DATABASE_URL is not set');
  return new inMemory();
}
