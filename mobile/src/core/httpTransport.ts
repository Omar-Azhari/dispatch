import type { ApiClient } from './apiClient';
import type { ProofItem } from './queue';
import type { SyncTransport } from './syncEngine';
import type { SyncInputWire, SyncResponseWire } from './types';

/**
 * Builds the value appended as the multipart "file" field. React Native expects
 * { uri, name, type }; Node and browsers expect a Blob. Injected so this module stays portable.
 */
export type FilePartBuilder = (item: ProofItem) => Promise<unknown> | unknown;

export class HttpSyncTransport implements SyncTransport {
  constructor(
    private readonly api: ApiClient,
    private readonly filePart: FilePartBuilder,
  ) {}

  sync(input: SyncInputWire): Promise<SyncResponseWire> {
    return this.api.sync(input);
  }

  async uploadProof(item: ProofItem): Promise<void> {
    const form = new FormData();
    const ext = item.payload.mimeType === 'image/png' ? 'png' : 'jpg';
    const part = await this.filePart(item);
    // React Native's FormData accepts { uri, name, type }; the cast keeps DOM typings quiet.
    form.append('file', part as Blob, `${item.id}.${ext}`);
    form.append('kind', item.payload.kind);
    form.append('client_event_id', item.id);
    // 201 = stored, 200 = replay of an earlier upload with the same client_event_id. Both are success.
    await this.api.uploadProof(item.orderId, form);
  }

  async ackConflict(conflictId: string, note: string): Promise<void> {
    await this.api.ackConflict(conflictId, note);
  }
}
