// Client-side checks for proof photos. The server decides the type by sniffing the bytes
// (http.DetectContentType) and accepts only PNG and JPEG up to max_proof_bytes (2 MiB by default),
// so the app applies the same checks before queueing to avoid uploads that cannot succeed.

export const DEFAULT_MAX_PROOF_BYTES = 2 * 1024 * 1024;

export type ProofMime = 'image/png' | 'image/jpeg';

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

export function sniffImageType(head: Uint8Array): ProofMime | null {
  if (head.length >= 8 && PNG_SIGNATURE.every((b, i) => head[i] === b)) return 'image/png';
  if (head.length >= 3 && head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) return 'image/jpeg';
  return null;
}

export type ProofCheck =
  | { ok: true; mimeType: ProofMime; sizeBytes: number }
  | { ok: false; message: string };

export function checkProofImage(head: Uint8Array, sizeBytes: number, maxBytes = DEFAULT_MAX_PROOF_BYTES): ProofCheck {
  if (!Number.isFinite(sizeBytes) || sizeBytes <= 0) {
    return { ok: false, message: 'The photo file is empty.' };
  }
  const mimeType = sniffImageType(head);
  if (!mimeType) {
    return { ok: false, message: 'Only PNG or JPEG photos can be attached.' };
  }
  if (sizeBytes > maxBytes) {
    const mb = (sizeBytes / (1024 * 1024)).toFixed(1);
    const limit = (maxBytes / (1024 * 1024)).toFixed(0);
    return { ok: false, message: `The photo is ${mb} MB; the limit is ${limit} MB. Retake it or choose a smaller image.` };
  }
  return { ok: true, mimeType, sizeBytes };
}
