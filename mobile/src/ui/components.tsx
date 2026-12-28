import type { ReactNode } from 'react';
import { ActivityIndicator, Pressable, StyleSheet, Text, TextInput, View, type TextInputProps, type ViewStyle } from 'react-native';

import { STATUS_LABEL } from '../core/transitions';
import type { OrderStatus } from '../core/types';
import { colors, MIN_TOUCH, radius, space, statusColors, type } from './theme';

type ButtonVariant = 'primary' | 'secondary' | 'danger' | 'quiet';

export function Button(props: {
  label: string;
  onPress: () => void;
  variant?: ButtonVariant;
  disabled?: boolean;
  busy?: boolean;
  hint?: string;
  style?: ViewStyle;
}) {
  const variant = props.variant ?? 'secondary';
  const disabled = props.disabled || props.busy;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={props.label}
      accessibilityHint={props.hint}
      accessibilityState={{ disabled: !!disabled, busy: !!props.busy }}
      disabled={disabled}
      onPress={props.onPress}
      style={({ pressed }) => [
        styles.button,
        variant === 'primary' && styles.primary,
        variant === 'primary' && pressed && styles.primaryPressed,
        variant === 'secondary' && styles.secondary,
        variant === 'danger' && styles.danger,
        variant === 'quiet' && styles.quiet,
        pressed && variant !== 'primary' && styles.pressed,
        disabled && styles.disabled,
        props.style,
      ]}
    >
      {props.busy ? (
        <ActivityIndicator color={variant === 'primary' ? colors.onAccent : colors.text} />
      ) : (
        <Text
          style={[
            styles.buttonText,
            variant === 'primary' && { color: colors.onAccent },
            variant === 'danger' && { color: colors.danger },
            variant === 'quiet' && { color: colors.text, textDecorationLine: 'underline' },
          ]}
        >
          {props.label}
        </Text>
      )}
    </Pressable>
  );
}

export function StatusPill({ status, suffix }: { status: OrderStatus; suffix?: string }) {
  const c = statusColors[status] ?? statusColors.pending;
  const label = STATUS_LABEL[status] ?? status;
  return (
    <View
      style={[styles.pill, { backgroundColor: c.bg, borderColor: c.border }]}
      accessible
      accessibilityLabel={`Status: ${label}${suffix ? `, ${suffix}` : ''}`}
    >
      <View style={[styles.pillMark, { backgroundColor: c.fg }]} />
      <Text style={[styles.pillText, { color: c.fg }]}>
        {label}
        {suffix ? ` · ${suffix}` : ''}
      </Text>
    </View>
  );
}

export function Card({ children, style }: { children: ReactNode; style?: ViewStyle }) {
  return <View style={[styles.card, style]}>{children}</View>;
}

export function SectionTitle({ children }: { children: ReactNode }) {
  return (
    <Text style={[type.heading, styles.sectionTitle]} accessibilityRole="header">
      {children}
    </Text>
  );
}

export function Field(props: TextInputProps & { label: string; help?: string; error?: string | null }) {
  const { label, help, error, style, ...rest } = props;
  return (
    <View style={styles.field}>
      <Text style={type.label}>{label}</Text>
      <TextInput
        accessibilityLabel={label}
        placeholderTextColor={colors.textMuted}
        style={[styles.input, error ? { borderColor: colors.danger } : null, style]}
        {...rest}
      />
      {help ? <Text style={type.small}>{help}</Text> : null}
      {error ? (
        <Text style={[type.small, { color: colors.danger }]} accessibilityLiveRegion="polite">
          {error}
        </Text>
      ) : null}
    </View>
  );
}

export function RadioRow(props: { label: string; detail?: string; selected: boolean; onPress: () => void }) {
  return (
    <Pressable
      accessibilityRole="radio"
      accessibilityState={{ checked: props.selected }}
      accessibilityLabel={props.detail ? `${props.label}. ${props.detail}` : props.label}
      onPress={props.onPress}
      style={({ pressed }) => [styles.radioRow, props.selected && styles.radioRowSelected, pressed && styles.pressed]}
    >
      <View style={[styles.radioOuter, props.selected && { borderColor: colors.text }]}>
        {props.selected ? <View style={styles.radioInner} /> : null}
      </View>
      <View style={{ flex: 1 }}>
        <Text style={type.body}>{props.label}</Text>
        {props.detail ? <Text style={type.small}>{props.detail}</Text> : null}
      </View>
    </Pressable>
  );
}

export function CheckRow(props: { label: string; checked: boolean; onPress: () => void }) {
  return (
    <Pressable
      accessibilityRole="checkbox"
      accessibilityState={{ checked: props.checked }}
      accessibilityLabel={props.label}
      onPress={props.onPress}
      style={({ pressed }) => [styles.radioRow, pressed && styles.pressed]}
    >
      <View style={[styles.checkBox, props.checked && styles.checkBoxOn]}>
        {props.checked ? <View style={styles.checkMark} /> : null}
      </View>
      <Text style={[type.body, { flex: 1 }]}>{props.label}</Text>
    </Pressable>
  );
}

export function Notice({ tone, children }: { tone: 'info' | 'warning' | 'error'; children: ReactNode }) {
  const palette =
    tone === 'error'
      ? { bg: '#fbe3e1', border: '#eeaaa4', fg: '#7a1d14' }
      : tone === 'warning'
        ? { bg: '#fbefdc', border: '#efc995', fg: '#6b3a0a' }
        : { bg: colors.surfaceMuted, border: colors.border, fg: colors.text };
  return (
    <View style={[styles.notice, { backgroundColor: palette.bg, borderColor: palette.border }]} accessibilityLiveRegion="polite">
      <Text style={[type.body, { color: palette.fg }]}>{children}</Text>
    </View>
  );
}

export function KeyValueRow({ label, value }: { label: string; value: ReactNode }) {
  return (
    <View style={styles.kvRow}>
      <Text style={[type.small, styles.kvLabel]}>{label}</Text>
      <Text style={[type.body, { flex: 1 }]}>{value}</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  button: {
    minHeight: MIN_TOUCH,
    paddingHorizontal: space.lg,
    paddingVertical: space.sm,
    borderRadius: radius,
    alignItems: 'center',
    justifyContent: 'center',
    borderWidth: 1,
  },
  primary: { backgroundColor: colors.accent, borderColor: colors.accent },
  primaryPressed: { backgroundColor: colors.accentPressed, borderColor: colors.accentPressed },
  secondary: { backgroundColor: colors.surface, borderColor: colors.borderStrong },
  danger: { backgroundColor: colors.surface, borderColor: colors.danger },
  quiet: { backgroundColor: 'transparent', borderColor: 'transparent' },
  pressed: { backgroundColor: colors.surfaceMuted },
  disabled: { opacity: 0.45 },
  buttonText: { fontSize: 16, fontWeight: '600', color: colors.text },
  pill: {
    flexDirection: 'row',
    alignItems: 'center',
    alignSelf: 'flex-start',
    borderWidth: 1,
    borderRadius: radius,
    paddingHorizontal: space.sm,
    paddingVertical: 3,
    gap: 6,
  },
  pillMark: { width: 8, height: 8, borderRadius: 1 },
  pillText: { fontSize: 13, fontWeight: '600' },
  card: {
    backgroundColor: colors.surface,
    borderColor: colors.border,
    borderWidth: 1,
    borderRadius: radius,
    padding: space.lg,
    gap: space.sm,
  },
  sectionTitle: { marginTop: space.lg, marginBottom: space.sm },
  field: { gap: space.xs },
  input: {
    minHeight: MIN_TOUCH,
    borderWidth: 1,
    borderColor: colors.borderStrong,
    borderRadius: radius,
    paddingHorizontal: space.md,
    fontSize: 16,
    color: colors.text,
    backgroundColor: colors.surface,
  },
  radioRow: {
    minHeight: MIN_TOUCH,
    flexDirection: 'row',
    alignItems: 'center',
    gap: space.md,
    paddingVertical: space.sm,
    paddingHorizontal: space.md,
    borderRadius: radius,
    borderWidth: 1,
    borderColor: colors.border,
    backgroundColor: colors.surface,
  },
  radioRowSelected: { borderColor: colors.text, borderWidth: 2 },
  radioOuter: { width: 22, height: 22, borderRadius: 11, borderWidth: 2, borderColor: colors.borderStrong, alignItems: 'center', justifyContent: 'center' },
  radioInner: { width: 10, height: 10, borderRadius: 5, backgroundColor: colors.text },
  checkBox: { width: 24, height: 24, borderRadius: 4, borderWidth: 2, borderColor: colors.borderStrong, alignItems: 'center', justifyContent: 'center' },
  checkBoxOn: { borderColor: colors.text, backgroundColor: colors.text },
  checkMark: { width: 7, height: 13, borderRightWidth: 2.5, borderBottomWidth: 2.5, borderColor: colors.surface, transform: [{ rotate: '45deg' }], marginTop: -3 },
  notice: { borderWidth: 1, borderRadius: radius, padding: space.md },
  kvRow: { flexDirection: 'row', gap: space.md, paddingVertical: 2 },
  kvLabel: { width: 96 },
});
