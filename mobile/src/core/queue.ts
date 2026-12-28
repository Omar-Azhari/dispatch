import type { OrderStatus, SyncConflictInfo } from './types';

// A queued driver intent. One row per tap, persisted before anything is sent.
//
// state:
//   pending       waiting to be sent (or waiting for its retry time)
//   needs_review  the server recorded a conflict; kept until the driver acknowledges it
//   rejected      the server refused the intent (validation, not found); kept until dismissed
export type ItemState = 'pending' | 'needs_review' | 'rejected';

export type IntentKind = 'transition' | 'proof';

export interface TransitionPayload {
  toStatus: OrderStatus;
  reason: string;
  note: string;
  baseVersion: number;
  orderReference: string;
}

export interface ProofPayload {
  fileUri: string;
  mimeType: 'image/png' | 'image/jpeg';
  sizeBytes: number;
  kind: 'photo';
  orderReference: string;
}

export interface ItemError {
  code: string;
  message: string;
}

interface QueueItemBase {
  /** client_event_id: URL-safe, 8–64 characters, generated at the moment of the tap. */
  id: string;
  /** Monotonic insertion order assigned by storage. Sync order follows it. */
  seq: number;
  /** User id of the driver who created the intent; only that driver's items are sent. */
  ownerId: string;
  orderId: string;
  /** ISO 8601 time of the tap. */
  occurredAt: string;
  state: ItemState;
  attempts: number;
  /** Epoch ms before which the item is not retried. */
  nextAttemptAt: number;
  lastError: ItemError | null;
  conflict: SyncConflictInfo | null;
  createdAt: number;
}

export interface TransitionItem extends QueueItemBase {
  kind: 'transition';
  payload: TransitionPayload;
}

export interface ProofItem extends QueueItemBase {
  kind: 'proof';
  payload: ProofPayload;
}

export type QueueItem = TransitionItem | ProofItem;

export type NewQueueItem = Omit<TransitionItem, 'seq'> | Omit<ProofItem, 'seq'>;

export type ItemPatch = Partial<Pick<QueueItem, 'state' | 'attempts' | 'nextAttemptAt' | 'lastError' | 'conflict'>>;

// Persistence port. The app implements it with expo-sqlite; tests use MemoryQueueStorage.
export interface QueueStorage {
  insert(item: NewQueueItem): Promise<QueueItem>;
  /** All items for the owner, ordered by seq ascending. */
  list(ownerId: string): Promise<QueueItem[]>;
  get(id: string): Promise<QueueItem | null>;
  update(id: string, patch: ItemPatch): Promise<void>;
  remove(id: string): Promise<void>;
}

export class MemoryQueueStorage implements QueueStorage {
  private items = new Map<string, QueueItem>();
  private nextSeq = 1;

  async insert(item: NewQueueItem): Promise<QueueItem> {
    if (this.items.has(item.id)) {
      throw new Error(`duplicate queue item ${item.id}`);
    }
    const stored = { ...item, seq: this.nextSeq++ } as QueueItem;
    this.items.set(item.id, stored);
    return { ...stored };
  }

  async list(ownerId: string): Promise<QueueItem[]> {
    return [...this.items.values()]
      .filter((i) => i.ownerId === ownerId)
      .sort((a, b) => a.seq - b.seq)
      .map((i) => ({ ...i }));
  }

  async get(id: string): Promise<QueueItem | null> {
    const it = this.items.get(id);
    return it ? { ...it } : null;
  }

  async update(id: string, patch: ItemPatch): Promise<void> {
    const it = this.items.get(id);
    if (it) this.items.set(id, { ...it, ...patch } as QueueItem);
  }

  async remove(id: string): Promise<void> {
    this.items.delete(id);
  }
}
