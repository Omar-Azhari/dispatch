import { Directory, File, Paths } from 'expo-file-system';

import { checkProofImage, type ProofCheck } from '../core/image';

// Picked photos live in the image picker's cache, which the OS may clear. A queued proof is copied
// into the app's document directory first, so it survives restarts until it has been uploaded.

function proofsDir(): Directory {
  const dir = new Directory(Paths.document, 'proofs');
  if (!dir.exists) dir.create({ intermediates: true, idempotent: true });
  return dir;
}

/** Reads the picked file and applies the same checks as the server (PNG/JPEG by content, size). */
export async function inspectPickedImage(uri: string, maxBytes: number): Promise<ProofCheck> {
  const f = new File(uri);
  if (!f.exists) return { ok: false, message: 'The photo could not be read.' };
  const size = f.size;
  if (size > maxBytes) {
    // Do not read a large file into memory just to reject it.
    return checkProofImage(Uint8Array.from([0xff, 0xd8, 0xff]), size, maxBytes);
  }
  const bytes = await f.bytes();
  return checkProofImage(bytes.subarray(0, 16), bytes.byteLength, maxBytes);
}

export async function persistProof(uri: string, fileId: string, mimeType: 'image/png' | 'image/jpeg'): Promise<string> {
  const ext = mimeType === 'image/png' ? 'png' : 'jpg';
  const dest = new File(proofsDir(), `${fileId}.${ext}`);
  if (dest.exists) dest.delete();
  await new File(uri).copy(dest);
  return dest.uri;
}

export function deleteProofFile(uri: string): void {
  try {
    const f = new File(uri);
    if (f.exists) f.delete();
  } catch {
    // Best effort: a leftover file is harmless and small.
  }
}
