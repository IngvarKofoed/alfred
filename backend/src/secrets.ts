/**
 * Encryption of connector credentials at rest (docs/specs/2026-12-23-connectors.md): AES-256-GCM
 * with a random 12-byte IV, stored as `v1:<iv>:<tag>:<ciphertext>` (base64url). The key never
 * sits in the database: it comes from ALFRED_SECRET_KEY (base64, 32 bytes) or from
 * `data/secret.key` (ALFRED_SECRET_KEY_FILE changes the path), which Alfred creates with mode
 * 0600 on first use.
 */
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

export class SecretKeyError extends Error {}

/** The default key file: `<repo>/data/secret.key` (in Docker `/app/data/secret.key`). */
export const DEFAULT_KEY_FILE = resolve(import.meta.dirname, '../../data/secret.key');

function decodeKey(text: string, where: string): Buffer {
  const key = Buffer.from(text.trim(), 'base64');
  if (key.length !== 32 || !/^[A-Za-z0-9+/_-]+={0,2}$/.test(text.trim())) {
    throw new SecretKeyError(`${where} must be 32 bytes, base64-encoded (e.g. \`openssl rand -base64 32\`).`);
  }
  return key;
}

function loadKey(): Buffer {
  const env = process.env.ALFRED_SECRET_KEY;
  if (env !== undefined && env.trim() !== '') return decodeKey(env, 'ALFRED_SECRET_KEY');
  const file = process.env.ALFRED_SECRET_KEY_FILE?.trim() || DEFAULT_KEY_FILE;
  if (existsSync(file)) return decodeKey(readFileSync(file, 'utf8'), file);
  mkdirSync(dirname(file), { recursive: true });
  const key = randomBytes(32);
  // `wx`: never overwrite a key another process wrote in the meantime.
  try {
    writeFileSync(file, `${key.toString('base64')}\n`, { mode: 0o600, flag: 'wx' });
    chmodSync(file, 0o600);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') return decodeKey(readFileSync(file, 'utf8'), file);
    throw err;
  }
  return key;
}

let cached: Buffer | undefined;

/** The key, loaded once. Throws SecretKeyError when ALFRED_SECRET_KEY (or the key file) is invalid. */
export function secretKey(): Buffer {
  cached ??= loadKey();
  return cached;
}

/** Forgets the loaded key (tests). */
export function resetSecretKey(): void {
  cached = undefined;
}

const b64 = (b: Buffer) => b.toString('base64url');

export function encrypt(plain: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', secretKey(), iv);
  const data = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  return `v1:${b64(iv)}:${b64(cipher.getAuthTag())}:${b64(data)}`;
}

/** Throws when the value is malformed or was encrypted with another key. */
export function decrypt(value: string): string {
  const [v, iv, tag, data] = value.split(':');
  if (v !== 'v1' || !iv || !tag || data === undefined) throw new Error('Not an encrypted value');
  const decipher = createDecipheriv('aes-256-gcm', secretKey(), Buffer.from(iv, 'base64url'));
  decipher.setAuthTag(Buffer.from(tag, 'base64url'));
  return Buffer.concat([decipher.update(Buffer.from(data, 'base64url')), decipher.final()]).toString('utf8');
}
