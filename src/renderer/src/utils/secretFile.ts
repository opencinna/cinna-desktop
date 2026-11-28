import { SECRET_FILE_MAX_BYTES, isSecretFileName } from '../../../shared/serviceCredentials'

/**
 * A Secret file (`file` credential) as the renderer handles it: its non-secret facts in words, and
 * the one place a picked file's bytes are read (Settings → Local credentials' form, a file the user
 * chose). The content goes to main as base64 and is never shown.
 */

/** "512 bytes", "12.3 KB", "1.0 MB". */
export function secretFileSizeText(bytes: number): string {
  if (bytes < 1024) return `${bytes} ${bytes === 1 ? 'byte' : 'bytes'}`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

/** The first 12 hex digits of a SHA-256, for a one-line row; the whole hash goes in `title`. */
export function shortSha256(sha256: string): string {
  return sha256.length > 12 ? `${sha256.slice(0, 12)}…` : sha256
}

/** The sentence for main's refusal of a Secret file's fields, by its code; null for any other code. */
export const SECRET_FILE_REFUSAL_TEXT: Record<string, string> = {
  file_too_large: 'This file is over 1 MiB. A secret file can be at most 1 MiB (1,048,576 bytes).',
  invalid_file_content: 'This file is empty or could not be read. Choose the file itself, not a link to it.',
  invalid_filename: 'Cinna can’t keep a file with this name. Use 1 to 128 letters, digits, dots, dashes or underscores.',
  file_credentials_total_too_large: 'An agent using this file would have more than 10 MB of secret files. Use a smaller file, or detach a secret file from that agent.'
}

/** A file picked for a Secret file: what is sent, and the facts shown in its place. */
export interface PickedSecretFile {
  filename: string
  size: number
  sha256: string
  mimeType: string | null
  contentBase64: string
}

function toBase64(bytes: Uint8Array): string {
  let binary = ''
  const chunk = 0x8000
  for (let i = 0; i < bytes.length; i += chunk) binary += String.fromCharCode(...bytes.subarray(i, i + chunk))
  return btoa(binary)
}

function hex(buffer: ArrayBuffer): string {
  return [...new Uint8Array(buffer)].map((byte) => byte.toString(16).padStart(2, '0')).join('')
}

/**
 * Reads a file the user picked: refused (with the code main would answer) when its name is not one
 * a secret file may have, it is empty, or it is over 1 MiB, before any byte is read in the last case.
 */
export async function readSecretFile(file: File): Promise<{ ok: true; file: PickedSecretFile } | { ok: false; code: keyof typeof SECRET_FILE_REFUSAL_TEXT }> {
  if (!isSecretFileName(file.name)) return { ok: false, code: 'invalid_filename' }
  if (file.size > SECRET_FILE_MAX_BYTES) return { ok: false, code: 'file_too_large' }
  if (file.size === 0) return { ok: false, code: 'invalid_file_content' }
  let buffer: ArrayBuffer
  try { buffer = await file.arrayBuffer() } catch { return { ok: false, code: 'invalid_file_content' } }
  const bytes = new Uint8Array(buffer)
  if (bytes.length === 0) return { ok: false, code: 'invalid_file_content' }
  if (bytes.length > SECRET_FILE_MAX_BYTES) return { ok: false, code: 'file_too_large' }
  const sha256 = hex(await crypto.subtle.digest('SHA-256', bytes))
  return { ok: true, file: { filename: file.name, size: bytes.length, sha256, mimeType: file.type || null, contentBase64: toBase64(bytes) } }
}
