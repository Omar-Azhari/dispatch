import { useState } from 'react';
import { Linking, ScrollView, StyleSheet, Text, View } from 'react-native';

import { describeError } from '../../core/apiClient';
import { decideLocationMode, type LocationMode, type ModeDecision } from '../../core/locationMode';
import { controller } from '../../state/controller';
import { requestForegroundPermission } from '../../platform/location';
import { Button, Card, CheckRow, Notice, RadioRow } from '../components';
import type { Nav } from '../navigation';
import { space, type } from '../theme';

type Step = 'consent' | 'rationale' | 'fallback';

/**
 * Starting a shift needs an explicit location choice and consent (the API refuses consent=false).
 * Simulated location is the default and needs no permission. Device location shows a rationale
 * before the OS prompt and only ever asks for foreground ("while using the app") access.
 */
export function ShiftStartScreen({ nav }: { nav: Nav }) {
  const [mode, setMode] = useState<LocationMode>('simulated');
  const [consent, setConsent] = useState(false);
  const [step, setStep] = useState<Step>('consent');
  const [decision, setDecision] = useState<ModeDecision | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const start = async (m: LocationMode) => {
    setError(null);
    setBusy(true);
    try {
      await controller.startShift(m);
      nav.back();
    } catch (e) {
      setError(describeError(e));
    } finally {
      setBusy(false);
    }
  };

  const onContinue = () => {
    if (!consent) return;
    if (mode === 'simulated') void start('simulated');
    else setStep('rationale');
  };

  const askPermission = async () => {
    setBusy(true);
    const perm = await requestForegroundPermission();
    setBusy(false);
    const d = decideLocationMode('device', perm);
    if (d.mode === 'device') {
      void start('device');
    } else {
      setDecision(d);
      setMode('simulated');
      setStep('fallback');
    }
  };

  return (
    <ScrollView contentContainerStyle={styles.body}>
      <Text style={type.title} accessibilityRole="header">
        Start shift
      </Text>

      {step === 'consent' ? (
        <>
          <Card>
            <Text style={type.heading}>Location during this shift</Text>
            <Text style={type.body}>
              Dispatch sees your position while your shift is active so it can plan and reassign work. Sharing stops when you end the shift.
            </Text>
            <View style={{ gap: space.sm }}>
              <RadioRow
                label="Simulated location (default)"
                detail="The app generates positions along your route. Nothing is read from GPS and no permission is needed."
                selected={mode === 'simulated'}
                onPress={() => setMode('simulated')}
              />
              <RadioRow
                label="Device location"
                detail="Uses this phone’s location only while Dispatch is open on screen. Never in the background."
                selected={mode === 'device'}
                onPress={() => setMode('device')}
              />
            </View>
          </Card>
          <Card>
            <CheckRow
              label={
                mode === 'simulated'
                  ? 'I agree that simulated positions are shared with dispatch while my shift is active.'
                  : 'I agree that my device location is shared with dispatch while the app is open and my shift is active.'
              }
              checked={consent}
              onPress={() => setConsent((c) => !c)}
            />
            {error ? <Notice tone="error">{error}</Notice> : null}
            <Button
              label={mode === 'simulated' ? 'Start shift' : 'Continue'}
              variant="primary"
              disabled={!consent}
              busy={busy}
              onPress={onContinue}
              hint={consent ? undefined : 'Tick the consent box first'}
            />
            <Button label="Cancel" variant="quiet" onPress={nav.back} />
          </Card>
        </>
      ) : null}

      {step === 'rationale' ? (
        <Card>
          <Text style={type.heading}>Why Dispatch asks for your location</Text>
          <Text style={type.body}>• Your position is sent at most once every 5 seconds while the app is open and your shift is active.</Text>
          <Text style={type.body}>• It is never collected in the background or after the shift ends.</Text>
          <Text style={type.body}>• Dispatchers in your workspace see it on the live board. Other drivers do not.</Text>
          <Text style={type.body}>
            Next, your phone asks for permission. Choose “While using the app”. If you decline, the shift uses simulated location instead.
          </Text>
          {error ? <Notice tone="error">{error}</Notice> : null}
          <Button label="Continue to permission prompt" variant="primary" busy={busy} onPress={() => void askPermission()} />
          <Button
            label="Use simulated location instead"
            variant="secondary"
            onPress={() => {
              setMode('simulated');
              setStep('consent');
            }}
          />
        </Card>
      ) : null}

      {step === 'fallback' && decision ? (
        <Card>
          <Text style={type.heading}>Using simulated location</Text>
          <Notice tone="warning">{decision.notice}</Notice>
          {error ? <Notice tone="error">{error}</Notice> : null}
          <Button label="Start shift with simulated location" variant="primary" busy={busy} onPress={() => void start('simulated')} />
          {decision.needsSettings ? <Button label="Open system settings" variant="secondary" onPress={() => void Linking.openSettings()} /> : null}
          <Button label="Cancel" variant="quiet" onPress={nav.back} />
        </Card>
      ) : null}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  body: { padding: space.lg, gap: space.lg },
});
