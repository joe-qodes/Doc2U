import { registerGlobals } from '@livekit/react-native';
import { registerRootComponent } from 'expo';
import { Root } from './src/Root';

// Build Plan p. 12: LiveKit WebRTC globals MUST be registered before the app loads.
registerGlobals();

registerRootComponent(Root);
