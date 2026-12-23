/** Encrypted connector credentials (docs/specs/2026-12-23-connectors.md). */
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, test } from 'node:test';
import { decrypt, encrypt, resetSecretKey, SecretKeyError, secretKey } from './secrets.js';

const dir = mkdtempSync(join(tmpdir(), 'alfred-secret-'));

beforeEach(() => {
  delete process.env.ALFRED_SECRET_KEY;
  process.env.ALFRED_SECRET_KEY_FILE = join(dir, `${randomBytes(4).toString('hex')}/secret.key`);
  resetSecretKey();
});

test('round trip; the ciphertext does not contain the plain text, and each encryption differs', () => {
  const plain = JSON.stringify({ username: 'a@icloud.com', password: 'abcd-efgh-ijkl-mnop' });
  const a = encrypt(plain);
  const b = encrypt(plain);
  assert.match(a, /^v1:[\w-]+:[\w-]+:[\w-]+$/);
  assert.notEqual(a, b);
  assert.doesNotMatch(a, /abcd|icloud/);
  assert.equal(decrypt(a), plain);
  assert.equal(decrypt(b), plain);
});

test('the key file is created with mode 0600 on first use and reused', () => {
  const file = process.env.ALFRED_SECRET_KEY_FILE!;
  assert.equal(existsSync(file), false);
  const value = encrypt('x');
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.equal(Buffer.from(readFileSync(file, 'utf8').trim(), 'base64').length, 32);
  resetSecretKey();
  assert.equal(decrypt(value), 'x');
});

test('ALFRED_SECRET_KEY wins over the file; an invalid one throws', () => {
  process.env.ALFRED_SECRET_KEY = randomBytes(32).toString('base64');
  encrypt('x');
  assert.equal(existsSync(process.env.ALFRED_SECRET_KEY_FILE!), false);
  for (const bad of ['short', randomBytes(16).toString('base64'), 'not base64 at all!!']) {
    process.env.ALFRED_SECRET_KEY = bad;
    resetSecretKey();
    assert.throws(() => secretKey(), SecretKeyError);
  }
});

test('a value encrypted with another key, or tampered with, does not decrypt', () => {
  process.env.ALFRED_SECRET_KEY = randomBytes(32).toString('base64');
  const value = encrypt('secret');
  const [v, iv, tag, data] = value.split(':');
  const flipped = Buffer.from(data!, 'base64url');
  flipped[0]! ^= 1;
  assert.throws(() => decrypt([v, iv, tag, flipped.toString('base64url')].join(':')));
  process.env.ALFRED_SECRET_KEY = randomBytes(32).toString('base64');
  resetSecretKey();
  assert.throws(() => decrypt(value));
  assert.throws(() => decrypt('plain text'));
});
