type SignedIn = { token: string; userId: string; appointmentId: string };

/** Set while a signed-in patient is on the call screen. Memory only. */
export let signedIn: SignedIn | null = null;
export function setSignedIn(next: SignedIn | null) {
  signedIn = next;
}
