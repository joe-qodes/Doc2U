import { registerGlobals } from '@livekit/react-native';
import { registerRootComponent } from 'expo';
import { App } from './src/App';

// Build Plan p. 12: LiveKit WebRTC globals MUST be registered before the app loads.
registerGlobals();

registerRootComponent(App);
