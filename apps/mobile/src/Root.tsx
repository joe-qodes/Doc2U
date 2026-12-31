import { useState } from 'react';
import { Pressable, StatusBar, StyleSheet, Text, View } from 'react-native';
import { App as CallScreen } from './App';
import { RecordsScreen } from './RecordsScreen';

const TABS = { records: 'My records', call: 'Consultation call' } as const;
type Tab = keyof typeof TABS;

/** Both screens stay mounted, so opening the records does not end a call. */
export function Root() {
  const [tab, setTab] = useState<Tab>('records');
  return (
    <View style={styles.root}>
      <View style={styles.tabs} accessibilityRole="tablist">
        {(Object.keys(TABS) as Tab[]).map((name) => (
          <Pressable
            key={name}
            accessibilityRole="tab"
            accessibilityState={{ selected: name === tab }}
            style={[styles.tab, name === tab && styles.selected]}
            onPress={() => setTab(name)}
          >
            <Text style={styles.label}>{TABS[name]}</Text>
          </Pressable>
        ))}
      </View>
      <View style={tab === 'records' ? styles.shown : styles.hidden}>
        <RecordsScreen />
      </View>
      <View style={tab === 'call' ? styles.shown : styles.hidden}>
        <CallScreen />
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: '#ffffff', paddingTop: StatusBar.currentHeight ?? 0 },
  tabs: { flexDirection: 'row', borderBottomWidth: 1, borderColor: '#cbd5e1' },
  tab: { flex: 1, padding: 14, alignItems: 'center' },
  selected: { borderBottomWidth: 3, borderColor: '#0f766e' },
  label: { fontSize: 14, fontWeight: '600', color: '#0f172a' },
  shown: { flex: 1 },
  hidden: { display: 'none' },
});
