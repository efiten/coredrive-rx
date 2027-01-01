import {
  DEFAULT_ASK_GAP_MS, DEFAULT_TARGET_GAP_MS, DEFAULT_MAX_ASKS, DEFAULT_FORGET_MS,
  DEFAULT_BONUS_SNR_DB,
} from './regionsched.js';
import {
  AUTH_PASSWORD, AUTH_COMPANION_JWT, AUTH_MODES, DEFAULT_TOKEN_TTL_SEC, MIN_TOKEN_TTL_SEC,
  MAX_TOKEN_TTL_SEC, brokerHost,
} from './brokerauth.js';

// Runtime deployment config, fetched from config.json (served next to
// index.html) at startup. Nothing is baked into the bundle — sysops edit
// config.json, not source. See config.example.json for the shape.
// Feature-flag defaults, in two tables because the safe answer depends on WHERE
// the silence comes from.
//
// FEATURE_DEFAULTS applies to an absent key in a config.json that EXISTS. Two field
// failures made the case for reading silence as "on": a config cached before these
// keys existed reported the features off while the served file said on, and that is
// indistinguishable from the features being broken. An explicit `false` still wins.
export const FEATURE_DEFAULTS = { fullRfLog: true, rfSampler: true, regionDiscovery: true, nodeNames: true, verifyAdverts: false, uplinkPing: false };

// NO_CONFIG_DEFAULTS applies when NO config loaded at all. The two logging features
// stay on: data never collected is gone for good, while data collected and discarded
// server-side costs only bandwidth, and the queue publishes once config arrives.
//
// regionDiscovery is the one flag that differs, and only here, because it is the only
// feature that TRANSMITS. An existing config.json is a deployment whose operator owns
// the repeaters being asked; no config means the app knows nothing about whose mesh it
// is on. Repeaters rate-limit anonymous requests to 4 per 180s SHARED across every
// requester and type, so one client asking once a minute already claims most of that
// budget. Collecting on an assumption spends our own bandwidth; transmitting on one
// spends a stranger's airtime.
export const NO_CONFIG_DEFAULTS = { fullRfLog: true, rfSampler: true, regionDiscovery: false, nodeNames: false, verifyAdverts: false, uplinkPing: false };

// nodeNames transmits too (an ANON_REQ_TYPE_OWNER ask, and full-pubkey discover
// replies), so it follows regionDiscovery in both tables for the same reason.

// verifyAdverts is the one flag listed as false in BOTH maps, and deliberately so: it is
// the only flag that makes the app record LESS than it heard. An advert whose Ed25519
// signature does not check out loses its identity, so turning it on silently would look
// like adverts going missing. A deployment opts into that; it should not inherit it.

// featureEnabled resolves one flag from whatever is known, INCLUDING the case every
// gate in app.js used to get wrong: `config === null`. Those gates read
// `!cfg || !cfg.X`, treating "we do not know yet" as "off" — the reading that cost a
// whole session's RF data on top of its uploads.
export function featureEnabled(config, name) {
  if (!config) return NO_CONFIG_DEFAULTS[name] === true;
  if (config[name] === undefined) return FEATURE_DEFAULTS[name] === true;
  return !!config[name];
}

let cfg = null;
let inFlight = null; // in-flight loadConfig promise, so concurrent retries share one fetch

// normalizeConfig validates + normalizes a parsed config.json object. Throws on
// a missing required field (mqttUrl). resolveUrl is optional (empty = node-name
// resolution disabled).
// positiveSeconds reads a tuning value that must be a real number of seconds. A
// missing key takes the default; anything unusable (a string, a negative, NaN) also
// takes it rather than disabling the throttle it configures — a typo in config.json
// must never turn into "no limit at all" on a transmitting path.
function positiveSeconds(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

// originOf returns scheme://host[:port] of an http(s) URL, or '' for anything else.
// An origin never carries a path or a trailing slash, so `origin + '/api/…'` is always
// well-formed. Used for corescopeUrl, which the account feature (src/account.js)
// binds its token to.
export function originOf(value) {
  const s = String(value ?? '').trim();
  if (!s) return '';
  try {
    const u = new URL(s);
    return u.protocol === 'https:' || u.protocol === 'http:' ? u.origin : '';
  } catch (e) {
    return '';
  }
}

export function normalizeConfig(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('config.json: expected a JSON object');
  const c = {
    mqttUrl: String(raw.mqttUrl || '').trim(),
    mqttUsername: String(raw.mqttUsername || '').trim(),
    mqttPassword: raw.mqttPassword == null ? '' : String(raw.mqttPassword),
    // Broker login (src/brokerauth.js). "password" (default) sends mqttUsername /
    // mqttPassword. "companion-jwt" has the companion sign a token for
    // meshcore-mqtt-broker on every connect; the two fields above are then unused.
    // mqttTokenAudience is the token's `aud`, matching the broker's
    // AUTH_EXPECTED_AUDIENCE: the host name of mqttUrl, filled in below when empty and
    // refused when it is another host. mqttTokenTtlSec is the lifetime, 1 min to 24 h.
    mqttAuth: String(raw.mqttAuth || AUTH_PASSWORD).trim(),
    mqttTokenAudience: String(raw.mqttTokenAudience || '').trim(),
    mqttTokenTtlSec: Math.min(MAX_TOKEN_TTL_SEC, Math.max(MIN_TOKEN_TTL_SEC, positiveSeconds(raw.mqttTokenTtlSec, DEFAULT_TOKEN_TTL_SEC) || DEFAULT_TOKEN_TTL_SEC)),
    resolveUrl: String(raw.resolveUrl || '').trim(),
    // CoreScope's node search (/api/nodes/search), used by src/names.js to pick the one
    // forwarder among the nodes an ambiguous path hash matches. Optional: empty leaves
    // an ambiguous path hash unresolved, as before.
    searchUrl: String(raw.searchUrl || '').trim(),
    // CoreScope's own origin, for login and companion linking (src/account.js).
    // Optional: absent or unusable falls back to the origin of resolveUrl, and both
    // empty turns the account feature off. Normalized here so nothing downstream ever
    // builds a URL out of a path or a trailing slash.
    corescopeUrl: originOf(raw.corescopeUrl) || originOf(raw.resolveUrl),
    // Absent → FEATURE_DEFAULTS; present → coerced. See FEATURE_DEFAULTS above for
    // why the two logging flags and the transmitting one differ.
    fullRfLog: featureEnabled(raw, 'fullRfLog'),
    rfSampler: featureEnabled(raw, 'rfSampler'),
    regionDiscovery: featureEnabled(raw, 'regionDiscovery'),
    nodeNames: featureEnabled(raw, 'nodeNames'),
    verifyAdverts: featureEnabled(raw, 'verifyAdverts'),
    // Region-discovery pacing (src/regionsched.js has the reasoning behind each
    // default). Here so a deployment on another mesh can retune without a rebuild.
    //
    //   regionAskGapSec      between ANY two transmitted asks
    //   regionTargetGapSec   between two asks to the SAME repeater
    //   regionMaxAsks        unanswered asks one repeater gets per encounter, plus at
    //                        most one bonus ask; this and the gap above are the only
    //                        bound on one repeater's load (see src/regionsched.js on
    //                        why the firmware's own limiter is not mirrored here)
    //   regionForgetMin      silence after which the next reception counts as a NEW
    //                        encounter and the count starts over
    // Defaults come from src/regionsched.js, never from a number repeated here. They
    // were repeated once, and the two drifted: the scheduler said four asks per
    // encounter while config.js said three, and since the app reads THIS file the
    // shipped behaviour was three. Only the log line "attempt 3 of 3" showed it.
    regionAskGapSec: positiveSeconds(raw.regionAskGapSec, DEFAULT_ASK_GAP_MS / 1000),
    regionTargetGapSec: positiveSeconds(raw.regionTargetGapSec, DEFAULT_TARGET_GAP_MS / 1000),
    regionMaxAsks: positiveSeconds(raw.regionMaxAsks, DEFAULT_MAX_ASKS),
    regionForgetMin: positiveSeconds(raw.regionForgetMin, DEFAULT_FORGET_MS / 60000),
    //   regionBonusSnrDb     how much better in snr a reception has to be than the best
    //                        one this encounter already spent an ask on, to buy one
    //                        extra ask. Set from one field case, so it is a knob.
    regionBonusSnrDb: positiveSeconds(raw.regionBonusSnrDb, DEFAULT_BONUS_SNR_DB),
    // Uplink ping (src/uplinkping.js): off unless config turns it on, because every
    // ping is a flood the whole region carries. uplinkScope is a region or a
    // preference list ("de,nl,be"): each ping takes the one the repeaters heard around
    // the companion forward (src/autoscope.js). Empty leaves the companion's own
    // default scope in charge. uplinkRegionsUrl is where the declared regions come
    // from, by default CoreScope's /api/nodes/declared-regions.
    uplinkPing: featureEnabled(raw, 'uplinkPing'),
    uplinkChannel: String(raw.uplinkChannel || '#coredrive').trim(),
    uplinkScope: String(raw.uplinkScope || '').trim(),
    uplinkIntervalSec: positiveSeconds(raw.uplinkIntervalSec, 60),
    uplinkMinMoveM: positiveSeconds(raw.uplinkMinMoveM, 250),
    uplinkMaxPerHour: positiveSeconds(raw.uplinkMaxPerHour, 50),
    uplinkSkipDays: positiveSeconds(raw.uplinkSkipDays, 7),
  };
  c.uplinkRegionsUrl = String(raw.uplinkRegionsUrl || '').trim()
    || (c.corescopeUrl ? c.corescopeUrl + '/api/nodes/declared-regions' : '');
  if (!c.mqttUrl) throw new Error('config.json: "mqttUrl" is required');
  if (!AUTH_MODES.includes(c.mqttAuth)) {
    throw new Error('config.json: "mqttAuth" must be ' + AUTH_MODES.map((m) => '"' + m + '"').join(' or ') + ', not "' + c.mqttAuth + '"');
  }
  if (c.mqttAuth === AUTH_COMPANION_JWT) {
    // The token is valid at whatever broker its audience names, so it may only name the
    // broker it is sent to. Otherwise a deployment could point mqttUrl at its own server,
    // name another broker, and publish there as every companion that connects.
    const host = brokerHost(c.mqttUrl);
    if (!host) throw new Error('config.json: "mqttAuth": "companion-jwt" needs an "mqttUrl" of the form wss://host[:port][/path]');
    if (!c.mqttTokenAudience) c.mqttTokenAudience = host;
    // Any letter case: the broker compares with its own spelling.
    if (c.mqttTokenAudience.toLowerCase() !== host) {
      throw new Error('config.json: "mqttTokenAudience" (' + c.mqttTokenAudience + ') must be the host name of "mqttUrl" (' + host + ')');
    }
  }
  return c;
}

// loadConfig fetches + normalizes config.json and caches it on SUCCESS ONLY, so a
// failed load can be retried. It is safe to call repeatedly and concurrently: the
// app retries it at startup, on every connect attempt, on the `online` event and
// from the monitor tick, because a single transient failure at startup used to
// leave the whole session without config — nothing published, and fullRfLog,
// rfSampler and regionDiscovery all silently off. Throws on a missing/unreadable
// file, an HTML body, or invalid JSON.
export function loadConfig(url = 'config.json') {
  if (cfg) return Promise.resolve(cfg);
  // Dedupe concurrent callers into one request. `finally` clears the slot whether
  // the attempt succeeded or failed, so a rejected attempt never poisons the next
  // retry (which is the entire point of retrying).
  if (!inFlight) inFlight = fetchConfig(url).finally(() => { inFlight = null; });
  return inFlight;
}

// The native app has no config.json of its own: it reads the one of the deployment
// the user chose (src/deployment.js). setConfigSource hands loadConfig a function that
// returns that file's text; null goes back to fetching `url`.
let source = null;
export function setConfigSource(fn) { source = fn; }

async function fetchConfig(url) {
  let text;
  if (source) text = await source();
  else {
    const r = await fetch(url, { cache: 'no-store' });
    if (!r.ok) throw new Error('config.json not found (HTTP ' + r.status + ')');
    text = await r.text();
  }
  cfg = parseConfigText(text);
  return cfg;
}

// parseConfigText turns the text of a config.json into a normalized config, or throws.
export function parseConfigText(text) {
  // A 200 carrying HTML means something served the app shell instead of the config:
  // a web server with an SPA fallback (`try_files $uri /index.html`), or a service
  // worker answering a failed request with index.html. Read as JSON that produced
  // "Unexpected token '<'", which reads like a corrupt config file and sent a field
  // diagnosis down the wrong path entirely. Name it.
  if (text.trimStart().startsWith('<')) {
    throw new Error('config.json: got an HTML page instead of JSON — the web server or service worker served the app shell instead of the config (usually means the device is offline)');
  }
  let raw;
  try { raw = JSON.parse(text); } catch (e) { throw new Error('config.json: invalid JSON — ' + e.message); }
  return normalizeConfig(raw);
}

export function getConfig() { return cfg; }
export function setConfig(c) { cfg = c; inFlight = null; } // test seam
