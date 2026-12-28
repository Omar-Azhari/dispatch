import * as ImagePicker from 'expo-image-picker';
import { useMemo, useState } from 'react';
import { ScrollView, StyleSheet, Text, View } from 'react-native';

import { describeError } from '../../core/apiClient';
import { buildDisplayOrders, canAttachProof } from '../../core/overlay';
import { clockNow, DEFAULT_TIME_ZONE, formatWindow } from '../../core/time';
import {
  ACTION_LABEL,
  FAILURE_REASON_LABEL,
  FAILURE_REASONS,
  MAX_NOTE_LENGTH,
  STATUS_LABEL,
  validateFailureInput,
} from '../../core/transitions';
import type { FailureReason, OrderStatus } from '../../core/types';
import { controller } from '../../state/controller';
import { useAppState } from '../../state/useApp';
import { Button, Card, Field, KeyValueRow, Notice, RadioRow, StatusPill } from '../components';
import type { Nav } from '../navigation';
import { space, tabular, type } from '../theme';

export function StopDetailScreen({ orderId, nav }: { orderId: string; nav: Nav }) {
  const s = useAppState();
  const tz = s.today?.workspace.timezone || DEFAULT_TIME_ZONE;
  const order = useMemo(
    () => buildDisplayOrders(s.today?.orders ?? [], s.items).find((o) => o.id === orderId) ?? null,
    [s.today, s.items, orderId],
  );
  const [failing, setFailing] = useState(false);
  const [reason, setReason] = useState<FailureReason | null>(null);
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [info, setInfo] = useState<string | null>(null);

  if (!order) {
    return (
      <View style={styles.body}>
        <Notice tone="info">This stop is no longer on your list.</Notice>
        <Button label="Back to stops" onPress={nav.back} />
      </View>
    );
  }

  const shiftActive = s.today?.shift?.status === 'active';
  const forward = order.actions.filter((a) => a !== 'failed');
  const canFail = order.actions.includes('failed');
  const proofsHere = s.items.filter((i) => i.orderId === order.id && i.kind === 'proof' && i.state === 'pending').length;

  const act = async (to: OrderStatus) => {
    setError(null);
    setInfo(null);
    setBusy(to);
    try {
      await controller.transition(order, to);
      setInfo(`${STATUS_LABEL[to]} saved on this device at ${clockNow(tz)}. It syncs automatically.`);
    } catch (e) {
      setError(describeError(e));
    } finally {
      setBusy(null);
    }
  };

  const submitFailure = async () => {
    const check = validateFailureInput(reason, note);
    if (!check.ok) {
      setError(check.message ?? 'Check the failure details.');
      return;
    }
    setError(null);
    setBusy('failed');
    try {
      await controller.transition(order, 'failed', reason ?? undefined, note);
      setFailing(false);
      setInfo(`Failed attempt saved on this device at ${clockNow(tz)}. It syncs automatically.`);
    } catch (e) {
      setError(describeError(e));
    } finally {
      setBusy(null);
    }
  };

  const pick = async (source: 'camera' | 'library') => {
    setError(null);
    setInfo(null);
    try {
      if (source === 'camera') {
        const perm = await ImagePicker.requestCameraPermissionsAsync();
        if (!perm.granted) {
          setError('Camera access was not granted. You can choose a photo from the library instead.');
          return;
        }
      }
      const opts: ImagePicker.ImagePickerOptions = { mediaTypes: ['images'], quality: 0.6, allowsEditing: false, exif: false };
      const res = source === 'camera' ? await ImagePicker.launchCameraAsync(opts) : await ImagePicker.launchImageLibraryAsync(opts);
      if (res.canceled || !res.assets?.[0]) return;
      setBusy('proof');
      await controller.attachProof(order, res.assets[0].uri);
      setInfo('Photo saved on this device. It uploads automatically.');
    } catch (e) {
      setError(describeError(e));
    } finally {
      setBusy(null);
    }
  };

  return (
    <ScrollView contentContainerStyle={styles.body} keyboardShouldPersistTaps="handled">
      <View style={styles.titleRow}>
        <Text style={[type.title, tabular]} accessibilityRole="header">
          {order.reference}
        </Text>
        <StatusPill status={order.displayStatus} suffix={order.optimistic ? 'not synced' : undefined} />
      </View>
      {order.optimistic ? (
        <Notice tone="info">
          Shown as {STATUS_LABEL[order.displayStatus]} on this device. The server still has {STATUS_LABEL[order.status]} until the change syncs.
        </Notice>
      ) : null}
      {!order.assigned_to_you ? <Notice tone="warning">This delivery is no longer assigned to you. No actions are available.</Notice> : null}
      {order.needsReview || order.rejected ? (
        <Notice tone="error">
          A change for this stop could not be applied.{' '}
          <Text style={{ textDecorationLine: 'underline' }} onPress={() => nav.push({ name: 'review' })} accessibilityRole="link">
            Review it
          </Text>
        </Notice>
      ) : null}

      <Card>
        <Text style={type.heading}>{order.dropoff.label}</Text>
        <KeyValueRow label="Window" value={<Text style={tabular}>{formatWindow(order.window.start, order.window.end, tz)}</Text>} />
        <KeyValueRow label="Priority" value={order.priority === 'urgent' ? 'Urgent' : order.priority === 'priority' ? 'Priority' : 'Standard'} />
        <KeyValueRow label="Service" value={<Text style={tabular}>{order.service_minutes} min</Text>} />
        {order.recipient_placeholder ? <KeyValueRow label="Recipient" value={order.recipient_placeholder} /> : null}
        {order.notes ? <KeyValueRow label="Notes" value={order.notes} /> : null}
        <KeyValueRow label="Photos" value={<Text style={tabular}>{order.proof_count} on server{proofsHere ? ` · ${proofsHere} waiting to upload` : ''}</Text>} />
      </Card>

      {!shiftActive && order.actions.length > 0 ? (
        <Notice tone="warning">Your shift is not active. Changes are saved here and sync after you start the shift.</Notice>
      ) : null}
      {error ? <Notice tone="error">{error}</Notice> : null}
      {info ? <Notice tone="info">{info}</Notice> : null}

      {order.actions.length > 0 && !failing ? (
        <Card>
          <Text style={type.heading}>Next step</Text>
          {forward.map((to) => (
            <Button key={to} label={ACTION_LABEL[to] ?? STATUS_LABEL[to]} variant="primary" busy={busy === to} disabled={!!busy} onPress={() => void act(to)} />
          ))}
          {canFail ? <Button label={ACTION_LABEL.failed ?? 'Failed'} variant="danger" disabled={!!busy} onPress={() => setFailing(true)} /> : null}
        </Card>
      ) : null}

      {failing ? (
        <Card>
          <Text style={type.heading}>Why did the attempt fail?</Text>
          <View style={{ gap: space.sm }} accessibilityRole="radiogroup">
            {FAILURE_REASONS.map((r) => (
              <RadioRow key={r} label={FAILURE_REASON_LABEL[r]} selected={reason === r} onPress={() => setReason(r)} />
            ))}
          </View>
          <Field
            label={reason === 'other' ? 'Note (required)' : 'Note (optional)'}
            value={note}
            onChangeText={setNote}
            multiline
            maxLength={MAX_NOTE_LENGTH}
            style={{ minHeight: 88, textAlignVertical: 'top', paddingTop: space.sm }}
            help={`${note.trim().length}/${MAX_NOTE_LENGTH} characters`}
          />
          <Button label="Save failed attempt" variant="primary" busy={busy === 'failed'} onPress={() => void submitFailure()} />
          <Button
            label="Cancel"
            variant="quiet"
            onPress={() => {
              setFailing(false);
              setError(null);
            }}
          />
        </Card>
      ) : null}

      {canAttachProof(order) ? (
        <Card>
          <Text style={type.heading}>Proof of delivery (optional)</Text>
          <Text style={type.small}>PNG or JPEG, up to {Math.round(s.maxProofBytes / (1024 * 1024))} MB. Photos are queued and upload when online.</Text>
          <Button label="Take photo" busy={busy === 'proof'} disabled={!!busy} onPress={() => void pick('camera')} />
          <Button label="Choose from library" disabled={!!busy} onPress={() => void pick('library')} />
        </Card>
      ) : null}

      <Button label="Back to stops" variant="quiet" onPress={nav.back} />
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  body: { padding: space.lg, gap: space.md, paddingBottom: space.xl * 2 },
  titleRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: space.md, flexWrap: 'wrap' },
});
