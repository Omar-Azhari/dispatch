import { StyleSheet, Text, View } from 'react-native';

import { connectionSummary } from '../core/connection';
import { useAppState, useNow } from '../state/useApp';
import { banner, space, tabular, type } from './theme';

export function ConnectionBanner() {
  const s = useAppState();
  const now = useNow(15_000);
  const pending = s.items.filter((i) => i.state === 'pending').length;
  const summary = connectionSummary({
    networkUp: s.networkUp,
    lastRequestFailed: s.lastRequestFailed,
    realtime: s.realtime,
    pending,
    syncing: s.syncing,
    authRequired: s.authRequired,
    fetchedAt: s.todayFetchedAt,
    now,
    timeZone: s.today?.workspace.timezone,
  });
  const c = banner[summary.tone];
  return (
    <View
      style={[styles.wrap, { backgroundColor: c.bg, borderColor: c.border }]}
      accessible
      accessibilityRole="summary"
      accessibilityLiveRegion="polite"
      accessibilityLabel={`${summary.title}. ${summary.dataLine}${summary.stale ? '. Data may be out of date.' : ''}`}
    >
      <Text style={[type.label, { color: c.fg }, tabular]}>{summary.title}</Text>
      <Text style={[type.small, { color: c.fg }, tabular]}>
        {summary.stale ? 'Possibly out of date · ' : ''}
        {summary.dataLine}
      </Text>
      {s.syncNote ? <Text style={[type.small, { color: c.fg }]}>{s.syncNote}</Text> : null}
    </View>
  );
}

const styles = StyleSheet.create({
  wrap: { borderWidth: 1, borderRadius: 6, paddingHorizontal: space.md, paddingVertical: space.sm, gap: 2 },
});
