import { useState } from 'react';
import { Button, View } from 'react-native';
import { App } from './App';
import { Portal } from './Portal';

export function Root() {
  const [portal, setPortal] = useState(true);
  return (
    <View style={{ flex: 1, paddingTop: 32 }}>
      <Button
        title={portal ? 'Open consultation' : 'Open bookings'}
        onPress={() => setPortal(!portal)}
      />
      {portal ? <Portal /> : <App />}
    </View>
  );
}
