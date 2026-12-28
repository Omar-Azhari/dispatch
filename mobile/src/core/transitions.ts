import type { FailureReason, OrderStatus } from './types';

// Mirror of driverTransitions in dispatch/api/internal/domain/order.go. The server remains the
// authority: this table is only used to show the next actions for an order whose status was
// changed optimistically on this device and not yet confirmed.
const DRIVER_TRANSITIONS: Partial<Record<OrderStatus, OrderStatus[]>> = {
  assigned: ['en_route'],
  en_route: ['arrived', 'failed'],
  arrived: ['delivered', 'failed'],
};

export function nextDriverStatuses(from: OrderStatus): OrderStatus[] {
  return [...(DRIVER_TRANSITIONS[from] ?? [])];
}

export function canDriverTransition(from: OrderStatus, to: OrderStatus): boolean {
  return nextDriverStatuses(from).includes(to);
}

export function isTerminal(s: OrderStatus): boolean {
  return s === 'delivered' || s === 'failed' || s === 'cancelled';
}

export const STATUS_LABEL: Record<OrderStatus, string> = {
  pending: 'Pending',
  assigned: 'Assigned',
  en_route: 'En route',
  arrived: 'Arrived',
  delivered: 'Delivered',
  failed: 'Failed',
  cancelled: 'Cancelled',
};

// Verb used on the action button that moves an order into the status.
export const ACTION_LABEL: Partial<Record<OrderStatus, string>> = {
  en_route: 'Start driving',
  arrived: 'Mark arrived',
  delivered: 'Mark delivered',
  failed: 'Report failed attempt',
};

export const FAILURE_REASONS: FailureReason[] = [
  'recipient_unavailable',
  'access_issue',
  'address_issue',
  'refused',
  'damaged',
  'unsafe_location',
  'vehicle_issue',
  'other',
];

export const FAILURE_REASON_LABEL: Record<FailureReason, string> = {
  recipient_unavailable: 'Recipient unavailable',
  access_issue: 'Could not access the building',
  address_issue: 'Address problem',
  refused: 'Refused by recipient',
  damaged: 'Parcel damaged',
  unsafe_location: 'Unsafe location',
  vehicle_issue: 'Vehicle problem',
  other: 'Other (note required)',
};

export const MAX_NOTE_LENGTH = 500;

export interface FailureInputCheck {
  ok: boolean;
  message?: string;
}

// Same rules the server applies in syncOne: a reason from the closed list, a note when the
// reason is "other", and at most 500 characters.
export function validateFailureInput(reason: string | null, note: string): FailureInputCheck {
  if (!reason || !(FAILURE_REASONS as string[]).includes(reason)) {
    return { ok: false, message: 'Choose why the attempt failed.' };
  }
  const trimmed = note.trim();
  if (reason === 'other' && trimmed === '') {
    return { ok: false, message: 'Add a note when the reason is Other.' };
  }
  if (trimmed.length > MAX_NOTE_LENGTH) {
    return { ok: false, message: `Notes can be at most ${MAX_NOTE_LENGTH} characters.` };
  }
  return { ok: true };
}
