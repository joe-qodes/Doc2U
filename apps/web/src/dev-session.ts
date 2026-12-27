export const API_BASE_URL = import.meta.env.VITE_API_BASE_URL ?? 'http://localhost:3000/api/v1';

/** Stand-in for the signed-in clinician until Godfred's real login is merged. */
export const devActor = {
  userId: '11111111-1111-4111-8111-111111111111',
  hospitalId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  role: 'CLINICIAN',
} as const;

export function devAuthHeaders(): Record<string, string> {
  return {
    'x-dev-user-id': devActor.userId,
    'x-dev-hospital-id': devActor.hospitalId,
    'x-dev-role': devActor.role,
  };
}
