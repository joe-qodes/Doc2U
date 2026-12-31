import { Alert, Button } from 'react-native';

interface Props {
  /** Notes that would be lost, because the server does not have them. */
  countUnsent: () => Promise<number>;
  onSignOut: () => Promise<void>;
}

export function SignOutButton({ countUnsent, onSignOut }: Props) {
  async function confirm() {
    // If they cannot be counted, warn as well.
    const unsent = await countUnsent().catch(() => null);
    const atRisk = unsent !== 0;
    Alert.alert(
      'Sign out?',
      `This removes all Doc2U data from this phone.${
        atRisk
          ? ` ${unsent ?? 'Some'} ${unsent === 1 ? 'note has' : 'notes have'} changes the server does not have. They will be lost.`
          : ''
      }`,
      [
        { text: 'Cancel', style: 'cancel' },
        {
          text: atRisk ? 'Sign out and lose changes' : 'Sign out',
          style: 'destructive',
          onPress: () => void onSignOut(),
        },
      ],
    );
  }
  return <Button title="Sign out" color="#475569" onPress={() => void confirm()} />;
}
