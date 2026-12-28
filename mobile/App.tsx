import { StatusBar } from 'expo-status-bar';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { ActivityIndicator, BackHandler, StyleSheet, Text, View } from 'react-native';
import { SafeAreaProvider, SafeAreaView } from 'react-native-safe-area-context';

import { controller } from './src/state/controller';
import { useAppState } from './src/state/useApp';
import type { Nav, Route } from './src/ui/navigation';
import { ReviewScreen } from './src/ui/screens/ReviewScreen';
import { ShiftStartScreen } from './src/ui/screens/ShiftStartScreen';
import { SignInScreen } from './src/ui/screens/SignInScreen';
import { StopDetailScreen } from './src/ui/screens/StopDetailScreen';
import { TodayScreen } from './src/ui/screens/TodayScreen';
import { colors, type } from './src/ui/theme';

export default function App() {
  useEffect(() => {
    void controller.boot();
  }, []);
  return (
    <SafeAreaProvider>
      <StatusBar style="dark" />
      <SafeAreaView style={styles.root} edges={['top', 'left', 'right', 'bottom']}>
        <Root />
      </SafeAreaView>
    </SafeAreaProvider>
  );
}

function Root() {
  const s = useAppState();
  if (s.phase === 'booting') {
    return (
      <View style={styles.center}>
        <ActivityIndicator color={colors.text} />
        <Text style={type.small}>Opening Dispatch…</Text>
      </View>
    );
  }
  if (s.phase === 'signed_out' || !s.session) return <SignInScreen />;
  // Keyed by user so the navigation stack starts fresh after every sign-in.
  return <SignedIn key={s.session.principal.user_id} />;
}

function SignedIn() {
  const [stack, setStack] = useState<Route[]>([{ name: 'today' }]);
  const back = useCallback(() => setStack((st) => (st.length > 1 ? st.slice(0, -1) : st)), []);
  const nav: Nav = useMemo(() => ({ push: (r) => setStack((st) => [...st, r]), back }), [back]);

  useEffect(() => {
    const sub = BackHandler.addEventListener('hardwareBackPress', () => {
      if (stack.length > 1) {
        back();
        return true;
      }
      return false;
    });
    return () => sub.remove();
  }, [stack.length, back]);

  const route = stack[stack.length - 1];
  switch (route.name) {
    case 'stop':
      return <StopDetailScreen orderId={route.orderId} nav={nav} />;
    case 'shift':
      return <ShiftStartScreen nav={nav} />;
    case 'review':
      return <ReviewScreen nav={nav} />;
    default:
      return <TodayScreen nav={nav} />;
  }
}

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: colors.bg },
  center: { flex: 1, alignItems: 'center', justifyContent: 'center', gap: 12 },
});
