import { useMemo, useState } from 'react';
import { ScrollView, StyleSheet, Text } from 'react-native';

import { describeError } from '../../core/apiClient';
import { buildReviewList, type ReviewEntry } from '../../core/overlay';
import { DEFAULT_TIME_ZONE, formatClock } from '../../core/time';
import { MAX_NOTE_LENGTH, STATUS_LABEL } from '../../core/transitions';
import type { OrderStatus } from '../../core/types';
import { controller } from '../../state/controller';
import { useAppState } from '../../state/useApp';
import { Button, Card, Field, KeyValueRow, Notice } from '../components';
import type { Nav } from '../navigation';
import { space, tabular, type } from '../theme';

/**
 * Conflicts are never resolved on the device. The driver reads the server's message, optionally
 * adds a note for dispatch and acknowledges; the order keeps the server state until a dispatcher
 * decides (dismiss, or apply the driver's action) on the dashboard.
 */
export function ReviewScreen({ nav }: { nav: Nav }) {
  const s = useAppState();
  const entries = useMemo(() => buildReviewList(s.items, s.today?.conflicts ?? []), [s.items, s.today]);
  const tz = s.today?.workspace.timezone || DEFAULT_TIME_ZONE;
  return (
    <ScrollView contentContainerStyle={styles.body} keyboardShouldPersistTaps="handled">
      <Text style={type.title} accessibilityRole="header">
        Needs review
      </Text>
      {entries.length === 0 ? <Notice tone="info">Nothing needs review</Notice> : null}
      {entries.map((e) => (
        <ReviewCard key={e.key} entry={e} tz={tz} />
      ))}
      <Button label="Back to stops" variant="quiet" onPress={nav.back} />
    </ScrollView>
  );
}

function ReviewCard({ entry, tz }: { entry: ReviewEntry; tz: string }) {
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async () => {
    setBusy(true);
    setError(null);
    try {
      await controller.resolveReview(entry, note);
    } catch (e) {
      setError(describeError(e));
      setBusy(false);
    }
  };

  if (entry.kind === 'rejected') {
    const it = entry.item;
    const what = it.kind === 'proof' ? 'Proof photo' : STATUS_LABEL[it.payload.toStatus];
    return (
      <Card>
        <Text style={[type.heading, tabular]}>
          {it.payload.orderReference} · {what}
        </Text>
        <KeyValueRow label="Tapped" value={<Text style={tabular}>{formatClock(it.occurredAt, tz)}</Text>} />
        <Notice tone="error">Refused by the server: {it.lastError?.message ?? 'no reason given'}</Notice>
        <Text style={type.small}>The server did not change anything. Dismissing removes this record from the device.</Text>
        {error ? <Notice tone="error">{error}</Notice> : null}
        <Button label="Dismiss" busy={busy} onPress={() => void submit()} />
      </Card>
    );
  }

  const ref = entry.kind === 'local_conflict' ? entry.item.payload.orderReference : entry.conflict.order_reference;
  const attempted: OrderStatus | null =
    entry.kind === 'local_conflict' ? (entry.item.kind === 'transition' ? entry.item.payload.toStatus : null) : entry.conflict.attempted_status;
  const serverStatus = entry.kind === 'local_conflict' ? entry.item.conflict?.server_status : entry.conflict.current_status;
  const message =
    entry.kind === 'local_conflict'
      ? entry.item.conflict?.message
      : `Your ${attempted ? STATUS_LABEL[attempted].toLowerCase() : ''} change conflicted with the server (${entry.conflict.reason.replace(/_/g, ' ')}).`;
  const when = entry.kind === 'local_conflict' ? entry.item.occurredAt : entry.conflict.occurred_at;

  return (
    <Card>
      <Text style={[type.heading, tabular]}>
        {ref} · {attempted ? STATUS_LABEL[attempted] : 'Change'}
      </Text>
      <KeyValueRow label="Tapped" value={<Text style={tabular}>{formatClock(when, tz)}</Text>} />
      {serverStatus ? <KeyValueRow label="Server has" value={STATUS_LABEL[serverStatus as OrderStatus] ?? serverStatus} /> : null}
      <Notice tone="warning">{message ?? 'The server recorded a conflict.'}</Notice>
      <Text style={type.small}>Your change was not applied. Dispatch can see it and decide. Add a note if it helps them.</Text>
      <Field label="Note for dispatch (optional)" value={note} onChangeText={setNote} maxLength={MAX_NOTE_LENGTH} multiline style={{ minHeight: 72, textAlignVertical: 'top', paddingTop: space.sm }} />
      {error ? <Notice tone="error">{error}</Notice> : null}
      <Button label="Acknowledge" variant="primary" busy={busy} onPress={() => void submit()} />
    </Card>
  );
}

const styles = StyleSheet.create({
  body: { padding: space.lg, gap: space.md, paddingBottom: space.xl * 2 },
});
