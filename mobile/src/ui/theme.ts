import type { TextStyle } from 'react-native';

import type { OrderStatus } from '../core/types';

// Light, utilitarian palette. Orange is reserved for primary actions; status colours always come
// with a text label so nothing is conveyed by colour alone. Foreground/background pairs below
// meet WCAG AA contrast for normal text.
export const colors = {
  bg: '#f6f5f2',
  surface: '#ffffff',
  surfaceMuted: '#efede8',
  text: '#1d2329',
  textMuted: '#525a62',
  border: '#d6d3cc',
  borderStrong: '#a8a49b',
  accent: '#c2410c',
  accentPressed: '#9a3412',
  onAccent: '#ffffff',
  danger: '#b42318',
  focus: '#1d4ed8',
};

export const statusColors: Record<OrderStatus, { fg: string; bg: string; border: string }> = {
  pending: { fg: '#3f3f46', bg: '#ececec', border: '#c4c4c8' },
  assigned: { fg: '#334155', bg: '#e6ebf1', border: '#b8c3d1' },
  en_route: { fg: '#1e3a8a', bg: '#dde7fb', border: '#9db5ee' },
  arrived: { fg: '#5b21b6', bg: '#ece6fb', border: '#c2b2f0' },
  delivered: { fg: '#14532d', bg: '#dcf2e3', border: '#9fd3b0' },
  failed: { fg: '#991b1b', bg: '#fbe3e1', border: '#eeaaa4' },
  cancelled: { fg: '#44403c', bg: '#e7e5e4', border: '#c3bfbb' },
};

export const banner = {
  online: { fg: '#14532d', bg: '#e3f3e8', border: '#a9d8b8' },
  syncing: { fg: '#1e3a8a', bg: '#e3ebfb', border: '#a9bfee' },
  offline: { fg: '#7c2d12', bg: '#fbe9dc', border: '#efb995' },
  attention: { fg: '#7a1d14', bg: '#fbe3e1', border: '#eeaaa4' },
};

export const space = { xs: 4, sm: 8, md: 12, lg: 16, xl: 24 };

export const radius = 6;

export const MIN_TOUCH = 48; // comfortably above the 44 pt minimum

export const tabular: TextStyle = { fontVariant: ['tabular-nums'] };

export const type = {
  title: { fontSize: 22, fontWeight: '600', color: colors.text } as TextStyle,
  heading: { fontSize: 17, fontWeight: '600', color: colors.text } as TextStyle,
  body: { fontSize: 16, color: colors.text, lineHeight: 22 } as TextStyle,
  small: { fontSize: 14, color: colors.textMuted, lineHeight: 19 } as TextStyle,
  label: { fontSize: 14, fontWeight: '600', color: colors.text } as TextStyle,
};
