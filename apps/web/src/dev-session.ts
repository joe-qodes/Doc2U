export const API_BASE_URL = import.meta.env.VITE_API_BASE_URL ?? 'http://localhost:3000/api/v1';

/** Stand-in for the signed-in clinician until Godfred's real login is merged. */
export const devActor = {
  userId: '11111111-1111-4111-8111-111111111111',
  hospitalId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  role: 'CLINICIAN',
} as const;

type SignedIn = {
  token: string;
  role: 'CLINICIAN' | 'PATIENT';
  userId: string;
  appointmentId: string;
};
/** Set while a signed-in user is on the call screen. Memory only. */
export let signedIn: SignedIn | null = null;
export function setSignedIn(next: SignedIn | null) {
  signedIn = next;
}

export function devAuthHeaders(): Record<string, string> {
  if (signedIn) return { authorization: `Bearer ${signedIn.token}` };
  return {
    'x-dev-user-id': devActor.userId,
    'x-dev-hospital-id': devActor.hospitalId,
    'x-dev-role': devActor.role,
  };
}
