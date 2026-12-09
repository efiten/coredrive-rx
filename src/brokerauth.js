// Broker login with a token the companion signs, for meshcore-mqtt-broker
// (https://github.com/Dhovin/meshcore-mqtt-broker). Opt-in: config.json
// `"mqttAuth": "companion-jwt"`. The default, "password", keeps the shared account.
//
// The broker authenticates a publisher as username `v1_{UPPERCASE PUBKEY}` and password
// a MeshCore auth token, checked by @michaelhart/meshcore-decoder verifyAuthToken:
//
//   base64url(header) "." base64url(payload) "." HEX(signature)
//   header  {"alg":"Ed25519","typ":"JWT"}            (not the standard "EdDSA")
//   payload {publicKey: UPPERCASE hex, iat, exp, aud?}
//
// The signature is plain Ed25519 over the ASCII bytes of "header.payload", which is
// exactly what the companion's CMD_SIGN_* produces (MeshCore companion_radio MyMesh.cpp
// → LocalIdentity::sign → ed25519_sign over the bytes given). So the private key never
// leaves the companion, and the broker learns that this connection holds the key whose
// topic, meshcore/client/{pubkey}/…, it publishes on. No shared secret is in config.json.
//
// A token is a bearer credential until `exp`: send it only over wss://, keep it short.

export const AUTH_PASSWORD = 'password';
export const AUTH_COMPANION_JWT = 'companion-jwt';
export const AUTH_MODES = [AUTH_PASSWORD, AUTH_COMPANION_JWT];

export const TOKEN_HEADER = { alg: 'Ed25519', typ: 'JWT' };
// The broker README recommends one hour, re-signed on every connect.
export const DEFAULT_TOKEN_TTL_SEC = 3600;
// Below a minute a token could expire between signing and CONNACK on a slow link.
export const MIN_TOKEN_TTL_SEC = 60;
const SIGNATURE_SIZE = 64;
const PUBKEY_RE = /^[0-9a-f]{64}$/i;

// base64url: base64 with - and _ and no padding, as JWT segments are written.
export function base64url(bytes) {
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function checkPubkey(pubkey) {
  const s = String(pubkey ?? '');
  if (!PUBKEY_RE.test(s)) throw new Error('broker token: the companion pubkey must be 64 hex characters');
  return s;
}

// tokenUsername is the MQTT username the broker expects for a token login.
export function tokenUsername(pubkey) {
  return 'v1_' + checkPubkey(pubkey).toUpperCase();
}

function encodeJson(obj) {
  return base64url(new TextEncoder().encode(JSON.stringify(obj)));
}

// tokenSigningInput returns "header.payload", the text the companion signs. `aud` is
// left out when empty: the broker checks it only when its AUTH_EXPECTED_AUDIENCE is set.
export function tokenSigningInput({ pubkey, iat, exp, aud }) {
  const payload = { publicKey: checkPubkey(pubkey).toUpperCase() };
  if (aud) payload.aud = aud;
  payload.iat = iat;
  payload.exp = exp;
  return encodeJson(TOKEN_HEADER) + '.' + encodeJson(payload);
}

// assembleToken appends the signature in uppercase hex (the decoder's own spelling;
// it reads either case).
export function assembleToken(signingInput, signature) {
  if (!(signature instanceof Uint8Array) || signature.length !== SIGNATURE_SIZE) {
    throw new Error('broker token: expected a 64-byte Ed25519 signature');
  }
  let hex = '';
  for (const b of signature) hex += b.toString(16).padStart(2, '0');
  return signingInput + '.' + hex.toUpperCase();
}

// createBrokerToken has `sign(bytes) → Promise<64-byte signature>` (the companion)
// sign a token for `pubkey`, valid from nowSec for ttlSec. Resolves to
// { token, username, pubkey, iat, exp }; a signing failure rejects unchanged, so the
// caller can tell firmware that cannot sign from a link that dropped.
export async function createBrokerToken({ pubkey, sign, nowSec, ttlSec, aud }) {
  const key = checkPubkey(pubkey);
  const iat = Math.floor(nowSec);
  const exp = iat + Math.max(MIN_TOKEN_TTL_SEC, Math.floor(Number(ttlSec) || 0));
  const input = tokenSigningInput({ pubkey: key, iat, exp, aud });
  const signature = await sign(new TextEncoder().encode(input));
  return { token: assembleToken(input, signature), username: tokenUsername(key), pubkey: key.toLowerCase(), iat, exp };
}

// tokenFresh says whether `tok` can still be sent for companion `pubkey`: same
// companion, and less than half its lifetime used. Re-signing at half-life rather than
// at expiry means the token a reconnect sends always has time left, even when the
// radio is busy for a while before the companion can sign a new one.
export function tokenFresh(tok, pubkey, nowSec) {
  if (!tok || String(tok.pubkey).toLowerCase() !== String(pubkey ?? '').toLowerCase()) return false;
  return nowSec < tok.iat + (tok.exp - tok.iat) / 2;
}
