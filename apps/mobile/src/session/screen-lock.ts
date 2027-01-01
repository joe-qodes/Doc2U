import * as LocalAuthentication from 'expo-local-authentication';
import type { UnlockResult } from './app-lock';

/** Fingerprint, face or the phone's PIN, whichever the owner set up. */
export async function askForScreenLock(): Promise<UnlockResult> {
  const level = await LocalAuthentication.getEnrolledLevelAsync();
  if (level === LocalAuthentication.SecurityLevel.NONE) return 'NO_SCREEN_LOCK';
  const { success } = await LocalAuthentication.authenticateAsync({
    promptMessage: 'Unlock Doc2U',
  });
  return success ? 'UNLOCKED' : 'REFUSED';
}
