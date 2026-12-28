import { useState } from 'react';
import { KeyboardAvoidingView, Platform, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';

import { describeError } from '../../core/apiClient';
import { controller } from '../../state/controller';
import { useAppState } from '../../state/useApp';
import { Button, Card, Field, Notice } from '../components';
import { colors, MIN_TOUCH, radius, space, type } from '../theme';

export function SignInScreen() {
  const s = useAppState();
  const [baseUrl, setBaseUrl] = useState(s.lastBaseUrl);
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(s.bootError);
  const [probe, setProbe] = useState<{ busy: boolean; text: string | null; drivers: string[] }>({ busy: false, text: null, drivers: [] });

  const submit = async () => {
    setError(null);
    if (!email.trim() || !password) {
      setError('Enter your email and password.');
      return;
    }
    setBusy(true);
    try {
      await controller.signIn(baseUrl, email, password);
    } catch (e) {
      setError(describeError(e));
    } finally {
      setBusy(false);
    }
  };

  const check = async () => {
    setProbe({ busy: true, text: null, drivers: [] });
    try {
      const r = await controller.probeServer(baseUrl);
      setProbe({ busy: false, text: r.demo ? 'Server reachable (demo mode).' : 'Server reachable.', drivers: r.drivers });
    } catch (e) {
      setProbe({ busy: false, text: describeError(e), drivers: [] });
    }
  };

  return (
    <KeyboardAvoidingView style={{ flex: 1 }} behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
      <ScrollView contentContainerStyle={styles.body} keyboardShouldPersistTaps="handled">
        <Text style={type.title} accessibilityRole="header">
          Dispatch Driver
        </Text>
        <Text style={type.small}>Sign in with your driver account to see today’s stops.</Text>

        <Card>
          <Field
            label="Server address"
            value={baseUrl}
            onChangeText={setBaseUrl}
            autoCapitalize="none"
            autoCorrect={false}
            keyboardType="url"
            help="10.0.2.2 reaches your computer from the Android emulator. On a phone, use your computer’s LAN address; the iOS simulator can use 127.0.0.1."
          />
          <Button label="Check server" onPress={check} busy={probe.busy} />
          {probe.text ? <Text style={type.small}>{probe.text}</Text> : null}
          {probe.drivers.length > 0 ? (
            <View style={{ gap: space.xs }}>
              <Text style={type.small}>Demo driver accounts (synthetic data). Tap to fill the email.</Text>
              <View style={styles.chips}>
                {probe.drivers.map((d) => (
                  <Pressable
                    key={d}
                    accessibilityRole="button"
                    accessibilityLabel={`Use ${d}`}
                    onPress={() => setEmail(d)}
                    style={({ pressed }) => [styles.chip, pressed && { backgroundColor: colors.surfaceMuted }]}
                  >
                    <Text style={type.body}>{d}</Text>
                  </Pressable>
                ))}
              </View>
            </View>
          ) : null}
        </Card>

        <Card>
          <Field
            label="Email"
            value={email}
            onChangeText={setEmail}
            autoCapitalize="none"
            autoCorrect={false}
            keyboardType="email-address"
            textContentType="username"
            autoComplete="email"
          />
          <Field
            label="Password"
            value={password}
            onChangeText={setPassword}
            secureTextEntry
            textContentType="password"
            autoComplete="password"
            onSubmitEditing={submit}
          />
          {error ? <Notice tone="error">{error}</Notice> : null}
          <Button label="Sign in" variant="primary" onPress={submit} busy={busy} />
        </Card>
        <Text style={type.small}>The session token is stored in the device’s secure storage.</Text>
      </ScrollView>
    </KeyboardAvoidingView>
  );
}

const styles = StyleSheet.create({
  body: { padding: space.lg, gap: space.lg },
  chips: { flexDirection: 'row', flexWrap: 'wrap', gap: space.sm },
  chip: {
    minHeight: MIN_TOUCH,
    justifyContent: 'center',
    paddingHorizontal: space.md,
    borderWidth: 1,
    borderColor: colors.borderStrong,
    borderRadius: radius,
    backgroundColor: colors.surface,
  },
});
