// Broker login with a token the companion signs (meshcore-mqtt-broker, "v1_" publishers).
// The verifier below mirrors the broker's own check (@michaelhart/meshcore-decoder
// verifyAuthToken): header {alg:"Ed25519",typ:"JWT"}, payload.publicKey and iat present,
// publicKey equal to the username's key, exp not passed, and an Ed25519 signature
// (hex) over the ASCII "header.payload".
// Run: node --test
import { test } from 'node:test';
import assert from 'node:assert';
import * as ed from '@noble/ed25519';
import {
  AUTH_PASSWORD, AUTH_COMPANION_JWT, TOKEN_HEADER, MIN_TOKEN_TTL_SEC, MAX_TOKEN_TTL_SEC,
  base64url, tokenUsername, tokenSigningInput, assembleToken, createBrokerToken, tokenFresh,
} from '../src/brokerauth.js';

const PRIV = Uint8Array.from({ length: 32 }, (_, i) => (i * 7 + 3) & 0xff);
const PUB_HEX = Buffer.from(await ed.getPublicKeyAsync(PRIV)).toString('hex'); // lowercase, as SELF_INFO gives it
const sign = (bytes) => ed.signAsync(bytes, PRIV);

const b64urlDecode = (s) => Buffer.from(s.replace(/-/g, '+').replace(/_/g, '/'), 'base64');

// brokerVerify returns the payload when meshcore-mqtt-broker would accept `token` for
// `username`, else null.
async function brokerVerify(username, token, nowSec) {
  if (!username.startsWith('v1_')) return null;
  const key = username.slice(3).toUpperCase();
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const header = JSON.parse(b64urlDecode(parts[0]).toString('utf8'));
  const payload = JSON.parse(b64urlDecode(parts[1]).toString('utf8'));
  if (header.alg !== 'Ed25519' || header.typ !== 'JWT') return null;
  if (!payload.publicKey || !payload.iat) return null;
  if (payload.publicKey.toUpperCase() !== key) return null;
  if (payload.exp && nowSec > payload.exp) return null;
  const ok = await ed.verifyAsync(Buffer.from(parts[2], 'hex'), new TextEncoder().encode(parts[0] + '.' + parts[1]), Buffer.from(payload.publicKey, 'hex'));
  return ok ? payload : null;
}

test('the two auth modes are named for config.json', () => {
  assert.strictEqual(AUTH_PASSWORD, 'password');
  assert.strictEqual(AUTH_COMPANION_JWT, 'companion-jwt');
  assert.deepStrictEqual(TOKEN_HEADER, { alg: 'Ed25519', typ: 'JWT' });
});

test('base64url has no padding and no + or /', () => {
  assert.strictEqual(base64url(new TextEncoder().encode('{"a":"??>>"}')), 'eyJhIjoiPz8-PiJ9');
  assert.strictEqual(base64url(Uint8Array.from([0xfb, 0xff])), '-_8');
});

test('tokenUsername is v1_ and the uppercase pubkey', () => {
  assert.strictEqual(tokenUsername('ab'.repeat(32)), 'v1_' + 'AB'.repeat(32));
  assert.throws(() => tokenUsername('xyz'), /64 hex/);
});

test('tokenSigningInput encodes the header and the claims', () => {
  const s = tokenSigningInput({ pubkey: PUB_HEX, iat: 1000, exp: 4600, aud: 'mqtt.example' });
  const [h, p] = s.split('.');
  assert.deepStrictEqual(JSON.parse(b64urlDecode(h)), { alg: 'Ed25519', typ: 'JWT' });
  assert.deepStrictEqual(JSON.parse(b64urlDecode(p)), { publicKey: PUB_HEX.toUpperCase(), aud: 'mqtt.example', iat: 1000, exp: 4600 });
});

test('tokenSigningInput leaves aud out when none is configured', () => {
  const p = JSON.parse(b64urlDecode(tokenSigningInput({ pubkey: PUB_HEX, iat: 1, exp: 61 }).split('.')[1]));
  assert.ok(!('aud' in p));
});

test('assembleToken appends the signature as uppercase hex', () => {
  const t = assembleToken('h.p', Uint8Array.from({ length: 64 }, () => 0xab));
  assert.strictEqual(t, 'h.p.' + 'AB'.repeat(64));
  assert.throws(() => assembleToken('h.p', new Uint8Array(10)), /64-byte/);
});

test('a created token passes the broker check', async () => {
  const t = await createBrokerToken({ pubkey: PUB_HEX, sign, nowSec: 1_700_000_000, ttlSec: 3600, aud: 'mqtt.example' });
  assert.strictEqual(t.username, 'v1_' + PUB_HEX.toUpperCase());
  assert.strictEqual(t.pubkey, PUB_HEX);
  assert.strictEqual(t.iat, 1_700_000_000);
  assert.strictEqual(t.exp, 1_700_003_600);
  const payload = await brokerVerify(t.username, t.token, 1_700_000_010);
  assert.ok(payload, 'broker rejected the token');
  assert.strictEqual(payload.aud, 'mqtt.example');
});

test('the companion signs exactly the ASCII bytes of header.payload', async () => {
  let signed = null;
  const t = await createBrokerToken({ pubkey: PUB_HEX, sign: (b) => { signed = b; return sign(b); }, nowSec: 10, ttlSec: 60 });
  const [h, p] = t.token.split('.');
  assert.ok(signed instanceof Uint8Array);
  assert.strictEqual(new TextDecoder().decode(signed), h + '.' + p);
});

test('the broker check fails for another key, a tampered payload and an expired token', async () => {
  const t = await createBrokerToken({ pubkey: PUB_HEX, sign, nowSec: 1000, ttlSec: 60 });
  assert.strictEqual(await brokerVerify('v1_' + 'CD'.repeat(32), t.token, 1000), null);
  const [h, , s] = t.token.split('.');
  const forged = base64url(new TextEncoder().encode(JSON.stringify({ publicKey: PUB_HEX.toUpperCase(), iat: 1000, exp: 999999 })));
  assert.strictEqual(await brokerVerify(t.username, [h, forged, s].join('.'), 1000), null);
  assert.strictEqual(await brokerVerify(t.username, t.token, 1061), null);
});

test('createBrokerToken never makes a lifetime shorter than the minimum', async () => {
  const t = await createBrokerToken({ pubkey: PUB_HEX, sign, nowSec: 100, ttlSec: 0 });
  assert.strictEqual(t.exp - t.iat, MIN_TOKEN_TTL_SEC);
});

test('createBrokerToken never makes a lifetime longer than 24 hours', async () => {
  const t = await createBrokerToken({ pubkey: PUB_HEX, sign, nowSec: 100, ttlSec: 1e9 });
  assert.strictEqual(MAX_TOKEN_TTL_SEC, 86400);
  assert.strictEqual(t.exp - t.iat, MAX_TOKEN_TTL_SEC);
});

test('createBrokerToken rejects a bad pubkey and a bad signature', async () => {
  await assert.rejects(createBrokerToken({ pubkey: 'nope', sign, nowSec: 1, ttlSec: 60 }), /64 hex/);
  await assert.rejects(createBrokerToken({ pubkey: PUB_HEX, sign: async () => new Uint8Array(3), nowSec: 1, ttlSec: 60 }), /64-byte/);
});

test('a signing failure propagates unchanged', async () => {
  const boom = new Error('the companion firmware does not support signing');
  await assert.rejects(createBrokerToken({ pubkey: PUB_HEX, sign: async () => { throw boom; }, nowSec: 1, ttlSec: 60 }), (e) => e === boom);
});

test('tokenFresh: same companion and less than half the lifetime used', () => {
  const tok = { pubkey: PUB_HEX, iat: 1000, exp: 4600 };
  assert.strictEqual(tokenFresh(tok, PUB_HEX, 1000), true);
  assert.strictEqual(tokenFresh(tok, PUB_HEX.toUpperCase(), 2799), true);
  assert.strictEqual(tokenFresh(tok, PUB_HEX, 2800), false); // half its life is gone: re-sign before a reconnect needs it
  assert.strictEqual(tokenFresh(tok, 'ab'.repeat(32), 1000), false); // another companion
  assert.strictEqual(tokenFresh(null, PUB_HEX, 1000), false);
});
