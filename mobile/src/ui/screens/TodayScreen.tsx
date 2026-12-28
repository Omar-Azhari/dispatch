import { useMemo, useState } from 'react';
import { Alert, Pressable, RefreshControl, ScrollView, StyleSheet, Text, View } from 'react-native';

import { describeError } from '../../core/apiClient';
import { buildDisplayOrders, buildReviewList, nextStop, sortStops, type DisplayOrder } from '../../core/overlay';
import { DEFAULT_TIME_ZONE, formatClock, formatDay, formatWindow } from '../../core/time';
import { controller } from '../../state/controller';
import { useAppState, useNow } from '../../state/useApp';
import { ConnectionBanner } from '../ConnectionBanner';
import { Button, Card, Notice, SectionTitle, StatusPill } from '../components';
import type { Nav } from '../navigation';
import { colors, MIN_TOUCH, radius, space, tabular, type } from '../theme';

export function TodayScreen({ nav }: { nav: Nav }) {
  const s = useAppState();
  const now = useNow(60_000);
  const [ending, setEnding] = useState(false);
  const tz = s.today?.workspace.timezone || DEFAULT_TIME_ZONE;
  const display = useMemo(() => buildDisplayOrders(s.today?.orders ?? [], s.items), [s.today, s.items]);
  const stops = useMemo(() => sortStops(display, s.today?.route ?? null), [display, s.today]);
  const current = useMemo(() => nextStop(display, s.today?.route ?? null), [display, s.today]);
  const review = useMemo(() => buildReviewList(s.items, s.today?.conflicts ?? []), [s.items, s.today]);
  const shift = s.today?.shift ?? null;
  const shiftActive = shift?.status === 'active';
  const pending = s.items.filter((i) => i.state === 'pending').length;
  const seq = new Map((s.today?.route?.stops ?? []).map((st) => [st.stop_id, st.sequence]));

  const endShift = () => {
    const doEnd = async () => {
      setEnding(true);
      try {
        await controller.endShift();
      } catch (e) {
        Alert.alert('Could not end shift', describeError(e));
      } finally {
        setEnding(false);
      }
    };
    Alert.alert(
      'End shift?',
      pending > 0
        ? `${pending} change${pending === 1 ? ' is' : 's are'} not synced yet. They need an active shift to sync and will wait on this device.`
        : 'Location sharing stops and your position is removed from the dispatch board.',
      [
        { text: 'Keep working', style: 'cancel' },
        { text: 'End shift', style: 'destructive', onPress: () => void doEnd() },
      ],
    );
  };

  const signOut = () => {
    Alert.alert(
      'Sign out?',
      pending > 0 ? `${pending} unsynced change${pending === 1 ? ' stays' : 's stay'} on this device and will sync after you sign in again with this account.` : 'You can sign in again at any time.',
      [
        { text: 'Cancel', style: 'cancel' },
        { text: 'Sign out', style: 'destructive', onPress: () => void controller.signOut() },
      ],
    );
  };

  return (
    <ScrollView
      contentContainerStyle={styles.body}
      refreshControl={<RefreshControl refreshing={s.refreshing} onRefresh={() => void controller.refreshToday(true)} />}
    >
      <View style={styles.header}>
        <View style={{ flex: 1 }}>
          <Text style={type.title} accessibilityRole="header">
            {s.today?.driver.display_name ?? s.session?.principal.display_name ?? 'Today'}
          </Text>
          <Text style={[type.small, tabular]}>
            {formatDay(now, tz)} · {s.today?.workspace.name ?? 'Dispatch'}
          </Text>
        </View>
        <Button label="Sign out" variant="quiet" onPress={signOut} />
      </View>

      <ConnectionBanner />

      {s.authRequired ? (
        <Card>
          <Text style={type.body}>The server no longer accepts this session. Sign in again; unsynced changes are kept.</Text>
          <Button label="Sign in again" variant="primary" onPress={() => void controller.signOut()} />
        </Card>
      ) : null}

      {s.todayError && !s.today ? <Notice tone="error">{s.todayError}</Notice> : null}

      <Card>
        <SectionTitleInline>Shift</SectionTitleInline>
        {shift ? (
          <>
            <Text style={[type.body, tabular]}>
              {shift.status === 'active' ? 'Active' : shift.status === 'scheduled' ? 'Scheduled' : 'Ended'} ·{' '}
              {formatWindow(shift.starts_at, shift.ends_at, tz)}
            </Text>
            <Text style={type.small}>Start: {shift.start_label}</Text>
            {shiftActive ? <LocationLine /> : null}
            {shift.status === 'scheduled' ? (
              <Button label="Start shift" variant="primary" onPress={() => nav.push({ name: 'shift' })} />
            ) : null}
            {shiftActive ? <Button label="End shift" variant="secondary" onPress={endShift} busy={ending} /> : null}
          </>
        ) : (
          <Text style={type.body}>{s.today ? 'No shift scheduled today.' : 'Loading…'}</Text>
        )}
      </Card>

      {review.length > 0 ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`${review.length} item${review.length === 1 ? '' : 's'} need review`}
          onPress={() => nav.push({ name: 'review' })}
          style={({ pressed }) => [styles.reviewCard, pressed && { opacity: 0.85 }]}
        >
          <Text style={[type.heading, { color: '#7a1d14' }]}>
            {review.length} item{review.length === 1 ? '' : 's'} need review
          </Text>
          <Text style={[type.small, { color: '#7a1d14' }]}>
            Changes the server could not apply. The server state is shown until dispatch resolves them.
          </Text>
        </Pressable>
      ) : null}

      <SectionTitle>Stops</SectionTitle>
      {stops.length === 0 && s.today ? <Text style={type.body}>No stops assigned</Text> : null}
      {stops.map((o) => (
        <StopRow key={o.id} order={o} tz={tz} isCurrent={current?.id === o.id} seq={seq.get(o.id)} onPress={() => nav.push({ name: 'stop', orderId: o.id })} />
      ))}
      {s.todayFetchedAt ? (
        <Text style={[type.small, tabular]}>Last refreshed {formatClock(s.todayFetchedAt, tz)}. Pull down to refresh.</Text>
      ) : null}
    </ScrollView>
  );
}

function SectionTitleInline({ children }: { children: string }) {
  return (
    <Text style={type.heading} accessibilityRole="header">
      {children}
    </Text>
  );
}

function LocationLine() {
  const s = useAppState();
  const loc = s.location;
  const tz = s.today?.workspace.timezone || DEFAULT_TIME_ZONE;
  const mode = s.today?.shift?.location_mode;
  return (
    <View style={styles.locBox}>
      <Text style={type.label}>{mode === 'device' ? 'Device location (while the app is open)' : 'Simulated location'}</Text>
      <Text style={[type.small, tabular]}>
        {loc.running ? 'Sharing with dispatch' : 'Not sharing right now'}
        {loc.lastSentAt ? ` · last sent ${formatClock(loc.lastSentAt, tz)}` : ''}
        {loc.buffered > 0 ? ` · ${loc.buffered} waiting to send` : ''}
      </Text>
      {mode !== 'device' ? <Text style={type.small}>Positions are generated by the app, not read from GPS.</Text> : null}
      {loc.error ? <Text style={[type.small, { color: colors.danger }]}>{loc.error}</Text> : null}
    </View>
  );
}

function StopRow({ order, tz, isCurrent, seq, onPress }: { order: DisplayOrder; tz: string; isCurrent: boolean; seq?: number; onPress: () => void }) {
  const flags: string[] = [];
  if (order.pendingTransitions || order.pendingProofs) flags.push('Waiting to sync');
  if (order.needsReview) flags.push('Needs review');
  if (order.rejected) flags.push('Refused by server');
  if (!order.assigned_to_you) flags.push('No longer assigned to you');
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`${order.reference}, ${order.dropoff.label}, window ${formatWindow(order.window.start, order.window.end, tz)}${flags.length ? ', ' + flags.join(', ') : ''}`}
      onPress={onPress}
      style={({ pressed }) => [styles.stopRow, isCurrent && styles.stopRowCurrent, pressed && { backgroundColor: colors.surfaceMuted }]}
    >
      <Text style={[styles.seq, tabular]}>{seq ?? '–'}</Text>
      <View style={{ flex: 1, gap: 4 }}>
        <View style={styles.rowTop}>
          <Text style={[type.heading, tabular]}>{order.reference}</Text>
          <Text style={[type.body, tabular]}>{formatWindow(order.window.start, order.window.end, tz)}</Text>
        </View>
        <Text style={type.body} numberOfLines={2}>
          {order.dropoff.label}
        </Text>
        <View style={styles.rowTop}>
          <StatusPill status={order.displayStatus} suffix={order.optimistic ? 'not synced' : undefined} />
          {order.priority !== 'standard' ? <Text style={type.label}>{order.priority === 'urgent' ? 'Urgent' : 'Priority'}</Text> : null}
        </View>
        {flags.length ? <Text style={type.small}>{flags.join(' · ')}</Text> : null}
        {isCurrent ? <Text style={type.label}>Current stop</Text> : null}
      </View>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  body: { padding: space.lg, gap: space.md, paddingBottom: space.xl * 2 },
  header: { flexDirection: 'row', alignItems: 'center', gap: space.md },
  locBox: { borderLeftWidth: 3, borderLeftColor: colors.borderStrong, paddingLeft: space.md, gap: 2 },
  reviewCard: { backgroundColor: '#fbe3e1', borderColor: '#eeaaa4', borderWidth: 1, borderRadius: radius, padding: space.lg, gap: space.xs, minHeight: MIN_TOUCH },
  stopRow: {
    flexDirection: 'row',
    gap: space.md,
    backgroundColor: colors.surface,
    borderColor: colors.border,
    borderWidth: 1,
    borderRadius: radius,
    padding: space.md,
    minHeight: MIN_TOUCH,
  },
  stopRowCurrent: { borderColor: colors.text, borderWidth: 2 },
  seq: { width: 28, fontSize: 18, fontWeight: '600', color: colors.textMuted, textAlign: 'center' },
  rowTop: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', gap: space.sm, flexWrap: 'wrap' },
});
