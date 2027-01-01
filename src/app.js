// coredrive-rx — wiring + Home monitor UI + Settings + on-screen debug.
// Pipeline: companion BLE 0x88 frame → parse raw packet → direct-heard filter →
// tag with phone GPS → IndexedDB queue → MQTT publish to CoreScope's ingestor.
// The companion's own pubkey (from SELF_INFO) is the identity / clientId / topic;
// the user never types it.
//
// Home is a pure monitor (counters, status strip, last-reception SNR meter, recently
// heard). Discover runs automatically with a traffic backoff (see monitor.js). Config
// and diagnostics live on the Settings tab.
import { createTransport, createGps, isNativeApp, nativeHttpGet, nativeShareFile, qrScanner, appUpdater, exitNativeApp } from './platform.js';
import { stopAndClose } from './appexit.js';
import { updateNotice, parseVersionJson } from './appupdate.js';
import { needsBatteryTip, markBatteryTipSeen } from './batterytip.js';
import { usableFix, startSpell, endSpell, spellText } from './background.js';
import { scanDeployment } from './qrscan.js';
import { normalizeDeploymentUrl, readDeployment, saveDeployment, fetchDeploymentConfigText, deploymentChoice, deploymentCardText, DEPLOY_CACHE_KEY } from './deployment.js';
import { parseFrame, PUSH_CODE_LOG_RX_DATA } from './frames.js';
import { parsePacket, deriveHeardKey, bytesToHex, isFloodRoute, ADV_TYPE_REPEATER } from './meshpacket.js';
import { requestSelfInfo, requestDeviceInfo, setPathHashMode } from './selfinfo.js';
import { resolveName, resolvePubkey, nameMissing, rememberName } from './names.js';
import { upsertHeard, sameNode, addNodeKey } from './recent.js';
import { updateMotion, captureDecision } from './motion.js';
import { createWakeLock } from './wakelock.js';
import { createBeeper } from './beeper.js';
import { createLocalMap } from './localmap.js';
import { hexCellAt } from './hexgrid.js';
import {
  discoverDecision, isOrganicHeard, snrToPct, decayPeak, pruneTimestamps, linkTransition, linkDownWarning,
} from './monitor.js';
import { shareLog } from './sharelog.js';
import { catchUpPlan } from './catchup.js';
import { Queue } from './queue.js';
import { Publisher, KEEPALIVE_SECS } from './publisher.js';
import { drainOnce, serialiseDrain, stampRecord } from './drain.js';
import { loadConfig, getConfig, featureEnabled, setConfigSource } from './config.js';
import { createAccount, deviceNameFrom, transientError, signFailure } from './account.js';
import { accountView } from './accountview.js';
import { signWithCompanion, SignUnsupportedError } from './companionsign.js';
import { AUTH_COMPANION_JWT, createBrokerToken, tokenFresh } from './brokerauth.js';
import { createSingleFlight } from './singleflight.js';
import { buildRfLogRecord } from './capture.js';
import { heardKeyAfterVerify } from './advertsig.js';
import { buildBatteryRequest, parseBattery, batteryDue, batteryText, batteryWarning } from './battery.js';
import { buildStatsRequest, parseStats, mergeSample, nextSampleDelay, resumeDelay, rfSampleDue, STATS_CORE, STATS_RADIO, STATS_PACKETS } from './rfstats.js';
import { buildRegionsRequest, buildOwnerRequest, parseRegionsResponse, parseOwnerResponse, parseSentAck, parseSendRefusal } from './regionreq.js';
import { nextAskKind, settledSet, settle } from './asknext.js';
import {
  makeTag, pingText, buildChannelMessage, buildScopeFrame, scopeKeyName, buildGetChannel, buildSetChannel,
  parseChannelInfo, pickSlot, matchEcho, channelPacket, RESP_CODE_CHANNEL_INFO, SCOPE_MIN_FW,
} from './uplinkping.js';
import { createMsgWait, noteChannelPacket, onMessageWaiting, clearCount } from './msgwait.js';
import { pingDecision, pruneCells, skipCell } from './uplinksched.js';
import { channelKey, channelHash, PAYLOAD_TYPE_GRP_TXT } from './grptxt.js';
import {
  parseScopeList, chooseScope, mergeRegionTable, pruneHeard, buildUnscopedFrame, buildGetDefaultScope,
  parseDefaultScope, RESP_CODE_DEFAULT_FLOOD_SCOPE, DEFAULT_SCOPE_MIN_FW, UNSCOPED_MIN_FW,
} from './autoscope.js';
import {
  enqueue, dueToSend, takeNext, registerOutstanding, matchOutstanding, pruneOutstanding,
  markAsked, newSignalRange, noteSignal, holdUntilReply, releaseHold,
} from './regionsched.js';
import { regionsRows } from './regionsview.js';
import { uplinkState, uplinkWarning, pushOutcome, regionInertReason, buildLogHeader, REGION_DISCOVERY_MIN_FW } from './uplink.js';
import {
  buildGetContactByKey, parseContactReply, needsPathOverride, buildOverrideFrame,
  buildRestoreFrame, encodePendingRestore, decodePendingRestore, RESP_CODE_OK, RESP_CODE_ERR,
  RESTORE_STORAGE_KEY,
} from './contactpath.js';

const LOG_LINE_CAP = 2000; // dbg ring buffer; stated in the exported log header

const els = (id) => document.getElementById(id);
const state = {
  transport: null, gps: createGps(), queue: new Queue(), publisher: null,
  companionPubkey: '', companionName: '', connected: false, recent: [],
  localMap: null, verbose: false, motion: null, paused: false, wakeLock: null,
  soundEnabled: false, beeper: null,
  // Message-waiting notice (src/msgwait.js). Off by default; nothing is fetched.
  // ownTags: tags of our recent pings, so their echoes are recognised as ours.
  // chain orders the async channel check of a 0x88 before the 0x83 after it.
  // channels: the companion's channel slots ({ idx, key, hashByte }), read once per
  // connection; the MeshCore app cannot change them while we hold the link.
  msg: { notify: false, sound: false, wait: createMsgWait(), ownTags: new Set(), chain: Promise.resolve(), channels: [], channelsTried: false },
  // Companion battery (src/battery.js): last reported millivolts and when it was asked.
  batt: { mv: null, askedAt: null },
  // monitor counters / state
  rxTotal: 0, rfLogged: 0, nodeKeys: [], hexCells: new Set(), rxTimes: [],
  lastUploadAt: null, brokerState: 'offline',
  // Diagnostics carried into the exported log header (src/uplink.js): a startup
  // dbg line rolls out of the 2000-line buffer within minutes, a header cannot.
  fwVer: null, uplink: 'no-config', lastUplinkLogged: null, lastRegionInertLogged: null,
  pendingCount: 0, lastConfigTryAt: null,
  // pubFailures: consecutive publish failures per queue id, so one unpublishable
  // record can be stepped over instead of blocking every record behind it forever.
  // staleReported: ids of retired publishers already called out, so an orphaned
  // client's endless reconnect loop is named once rather than flooding the log.
  pubFailures: new Map(), staleReported: new Set(),
  lastHeard: null, snrBarPct: 0, snrPeakPct: 0,
  // auto-discover
  lastHeardAt: null, lastFireAt: 0, tick: null,
  // RF environment sampler
  rfTimer: null, lastRfSample: null, rfGen: 0, rfLastAt: null,
  // bgSpell: the current stretch in the background while connected (src/background.js)
  bgSpell: null,
  // Timer catch-up (src/catchup.js): when each timed job last ran, and the pending
  // RF sample (due time + its tick) so a frame can run it when the timer is frozen.
  lastTickAt: null, lastDrainAt: null, lastKickAt: null, rfDueAt: null, rfTick: null,
  // linkQuiet: true while the BLE link is down, so the pause and the resume are each
  // said once instead of once per tick.
  linkQuiet: false,
  // linkDownAt: when the tick first saw the link down, for the red banner; null while up.
  linkDownAt: null,
  // Region discovery (ANON_REQ_TYPE_REGIONS) — purely reception-driven: a repeater is
  // asked while we are hearing it, never on a clock (src/regionsched.js holds the
  // rules). supported reflects the FIRMWARE_VER_CODE gate.
  //
  //   queue        repeaters heard and not yet asked, drained one ask at a time
  //   targets      pubkey -> { attempts, lastAskedAt, lastHeardAt } for the CURRENT
  //                encounter; attempts is what the per-encounter cap counts
  //   answered     declared its list: out of rotation for the whole session
  //   outstanding  sent tag -> the request it belongs to, since several can be in
  //                flight and the tag is the only thing that tells them apart
  //   lastSignal   the signal of the most recent reception per repeater, so the ask
  //                that follows can be filed under the conditions that produced it
  regions: {
    supported: false,
    queue: [], targets: new Map(), answered: new Set(), outstanding: new Map(), lastSignal: new Map(),
    lastSentAt: null, busy: false, overrideRaw: null,
    // replyWaiters: target -> release, for the one round holding a contact override open
    // until that repeater answers (see holdUntilReply)
    replyWaiters: new Map(),
    heard: 0, queued: 0, asks: 0, replies: 0, flooded: 0, refused: 0, unmatched: 0, dropped: 0,
    capped: 0, bonus: 0,
    // The signal each ask went out on, split by what came back. If these two ranges
    // do not overlap, a signal floor is worth having and this says where it sits.
    sigAnswered: newSignalRange(), sigSilent: newSignalRange(),
    // answers: accepted replies, oldest first, for the Home "declared scopes" panel
    // (src/regionsview.js does the last-5/most-recent-first transform). Each entry
    // is { target, regions, truncated, at, name }; name is filled in lazily once
    // resolveName returns (see noteRegionsAnswer).
    answers: [],
  },
  // Node names (ANON_REQ_TYPE_OWNER), for repeaters CoreScope has no name for. Asked
  // through the regions queue and budget above (src/asknext.js says why).
  //
  //   checked      pubkeys already looked up in CoreScope this session
  //   wanted       pubkeys CoreScope answered for without a name
  //   named        pubkey -> the name the repeater gave
  //   outstanding  sent tag -> request, kept apart from regions' because the reply
  //                bytes of the two are laid out identically
  names: {
    checked: new Set(), wanted: new Set(), named: new Map(), outstanding: new Map(),
    asks: 0, replies: 0, flooded: 0, refused: 0, dropped: 0,
  },
  // Uplink ping (src/uplinkping.js). Set up once per connection, when config turns it on.
  //   maxChannels  channel slots the companion has (DEVICE_INFO)
  //   idx/key/hashByte  the ping channel's slot and crypto, once ready
  //   prefs        config.uplinkScope as a preference list (src/autoscope.js)
  //   companionDefault  the companion's own default scope, '' none, null unknown
  //   heard        key -> last time heard directly, for the scope choice
  //   serverRegions / regionsAt  CoreScope's declared regions and when they were fetched
  //   window       the ping whose echoes are being collected, or null
  //   cells        skip cells pinged recently, persisted across sessions
  ping: {
    maxChannels: null, setupTried: false, ready: false, running: false, status: '',
    idx: null, key: null, hashByte: null, prefs: [], companionDefault: null,
    heard: new Map(), serverRegions: [], regionsAt: 0, regionsFetching: false, scopeKeys: new Map(),
    window: null, last: null, sentTimes: [], cells: loadPingCells(),
    sent: 0, echoed: 0, failed: 0,
  },
  // pathResolve: path-hash prefix -> whether it ever resolved to a full pubkey.
  // A Map, not two counters, because resolvePubkey is called on EVERY reception from
  // a forwarder and answers from its session cache — counting calls would report the
  // busiest node many times over and say nothing about how many distinct forwarders
  // could actually be identified. Last result wins, so a prefix that failed on a
  // transient network error and resolved later ends up counted as resolved.
  pathResolve: new Map(),
  // CoreScope account (src/account.js); null until config names a CoreScope origin.
  // signing: the companion is signing a link challenge. The discover sweep and the RF
  // sampler stand down meanwhile, and region discovery is held off through
  // regions.busy, because RESP_CODE_OK/ERR carry no correlator (src/companionsign.js).
  // lastDrainHeld / holdLogged: the last drain pass was held for an unlinked companion,
  // and whether that transition has been logged. waitingLogged: how many queued rows
  // of another companion were last logged (src/drain.js drainOnce `waiting`).
  account: null, signing: false, lastDrainHeld: false, holdLogged: false, waitingLogged: 0,
  // bleEpoch counts BLE status changes, so a sign exchange can tell that the link
  // dropped and came back while it ran (src/account.js signFailure).
  bleEpoch: 0,
  // Broker token (src/brokerauth.js, config mqttAuth "companion-jwt"). brokerToken: the
  // last token the companion signed, re-used while fresh; brokerTokenUnsupported: the
  // companion whose firmware cannot sign, not asked again until the next connect;
  // brokerRetryTimer: the retry after a signing that failed for a passing reason.
  // uploadBlocked: why startPublisher built no publisher, for the connect step.
  brokerToken: null, brokerTokenUnsupported: null, brokerRetryTimer: null, uploadBlocked: '',
  // authHintFor: the publisher whose refused token login has been explained in the log.
  authHintFor: null,
};

const RECENT_MAX = 20;
const REGIONS_ANSWERS_MAX = 200; // display only shows the last 5 (regionsview.js); this just bounds session memory
const HEX_COUNT_RES = 10; // fixed res (~90 m cells) for the distinct-hex session counter
// Build version, injected from package.json by Vite (see vite.config.js).
const VERSION = typeof __APP_VERSION__ !== 'undefined' ? __APP_VERSION__ : 'dev';
// SNR → colour bucket (LoRa-ish). Returns a CSS colour.
function snrColor(snr) {
  if (snr == null) return '#95a5a6';
  if (snr >= 5) return '#2ecc71';
  if (snr >= -3) return '#f1c40f';
  if (snr >= -10) return '#e67e22';
  return '#e74c3c';
}

// noteHeard merges a heard node into the recent list (most-recent first). The same
// node can arrive under different key representations (path hash vs pubkey); the merge
// collapses them into one row. See src/recent.js.
function noteHeard(key, keylen, snr, rssi, src) {
  state.recent = upsertHeard(state.recent, { key, keylen, snr, rssi, src, now: Date.now() }, RECENT_MAX);
  const e = state.recent[0]; // merged entry is at the front
  // Resolve the name once per node, keyed on the canonical (longest) key. Re-find the
  // entry in the callback by sameNode (not exact key) so a key promotion mid-flight
  // (short hash → full pubkey) still writes the name to the merged row.
  if (e.name === undefined && !e._req) {
    e._req = true;
    const canon = e.key;
    resolveName(canon)
      .then((nm) => { const cur = state.recent.find((x) => sameNode(x.key, canon)); if (cur) { cur.name = nm || ''; renderRecent(); } })
      .catch(() => { const cur = state.recent.find((x) => sameNode(x.key, canon)); if (cur) cur._req = false; });
  }
  renderRecent();
}

function esc(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function renderRecent() {
  const el = els('recent');
  if (!state.recent.length) { el.innerHTML = '<div class="muted">— nothing yet —</div>'; return; }
  el.innerHTML = state.recent.map((e) => {
    const snr = e.snr != null ? e.snr.toFixed(1) + ' dB' : 'no sig';
    const label = e.name ? esc(e.name) : '<span class="rk">' + e.key + '</span>';
    return '<div class="rr">' +
      '<span class="dot" style="background:' + snrColor(e.snr) + '"></span>' +
      '<span class="rname">' + label + '</span>' +
      '<span class="rsnr" style="color:' + snrColor(e.snr) + '">' + snr + '</span>' +
      '<span class="rc">×' + e.count + '</span></div>';
  }).join('');
}

// MQTT config comes from the runtime config.json (loaded at startup via
// loadConfig), never the UI. The publish account is a shared, publish-only
// ingest account (EMQX ACL); not a real secret.

function log(msg) { els('status').textContent = msg; }

// dbg(msg, level): newest-first log line. level 'ok'=green (captured/published),
// 'tx'=orange (our own discover sends), 'no'=red (held back/failed), default=grey (status).
function dbg(msg, level) {
  const el = els('log');
  const line = document.createElement('div');
  line.className = level === 'ok' ? 'lg-ok' : level === 'no' ? 'lg-no' : level === 'tx' ? 'lg-tx' : 'lg-st';
  line.textContent = '[' + new Date().toLocaleTimeString() + '] ' + msg;
  el.insertBefore(line, el.firstChild);
  while (el.childNodes.length > LOG_LINE_CAP) el.removeChild(el.lastChild);
}

// switchView cycles between Home (monitor), the full-screen Map, and Settings via the
// bottom bar. Leaflet must be invalidated when its container becomes visible, otherwise
// the tiles render at the wrong size.
function switchView(v) {
  els('view-home').style.display = v === 'home' ? 'block' : 'none';
  els('view-map').style.display = v === 'map' ? 'block' : 'none';
  els('view-settings').style.display = v === 'settings' ? 'block' : 'none';
  els('tabHome').classList.toggle('active', v === 'home');
  els('tabMap').classList.toggle('active', v === 'map');
  els('tabSettings').classList.toggle('active', v === 'settings');
  if (v === 'map' && state.localMap) state.localMap.invalidate();
}

// --- Deployment (native app only, src/deployment.js) ---
// The app reads the config.json of the deployment the user chose. Until one is chosen
// it captures and buffers like a web app without config, and loadConfig keeps failing
// with a message that says what to do.
function setupDeployment() {
  const base = readDeployment(localStorage);
  els('deployCard').style.display = '';
  els('deployUrl').value = base;
  const t = deploymentCardText(base);
  els('deployCard').classList.toggle('setup', t.setup);
  els('deployTitle').textContent = t.title;
  els('deploySteps').style.display = t.setup ? '' : 'none';
  els('deployInfo').textContent = t.info;
  if (base) {
    setConfigSource(async () => {
      const r = await fetchDeploymentConfigText({ base, httpGet: nativeHttpGet, storage: localStorage });
      if (r.cached) dbg('deployment ' + base + ': ' + r.error.message + ', using its last good config.json', 'no');
      return r.text;
    });
  } else {
    setConfigSource(async () => { throw new Error('no deployment chosen yet, enter one under Settings'); });
  }
  els('btnDeploy').addEventListener('click', chooseDeployment);
  els('btnDeployScan').addEventListener('click', scanDeploymentQr);
  return base;
}

// checkForUpdate shows the update note on Home when a newer version exists
// (src/appupdate.js decides). Android app only; runs once per start, never blocks it.
async function checkForUpdate(base) {
  const up = appUpdater();
  let play = null;
  try { play = await up.getAppUpdateInfo(); } catch (e) { dbg('update check: Google Play not asked (' + e.message + ')', 'st'); }
  let deployVersion = null;
  if (!play && base) {
    try {
      const r = await nativeHttpGet(base + 'version.json');
      if (r.status === 200) deployVersion = parseVersionJson(typeof r.data === 'string' ? r.data : JSON.stringify(r.data));
    } catch (e) { /* no network: the next start asks again */ }
  }
  const n = updateNotice({ appVersion: VERSION, play, deployVersion });
  // One line per start either way, so a log shows that the check ran and what it saw.
  dbg('update check: ' + (play ? 'Google Play availability ' + play.updateAvailability + ', its version ' + (play.availableVersionCode || '-')
    : 'deployment has ' + (deployVersion || 'no version.json')) + ', this app ' + VERSION + (n ? '' : ', no update'), 'st');
  if (!n) return;
  dbg('update: ' + n.text, 'st');
  const el = els('updchip');
  el.textContent = n.text;
  el.style.display = 'block';
  document.body.classList.add('has-updchip'); // room under the content for the fixed note
  el.onclick = () => {
    el.style.display = 'none';
    document.body.classList.remove('has-updchip');
    if (n.kind !== 'play') return;
    const go = play.immediateUpdateAllowed ? up.performImmediateUpdate() : up.openAppStore();
    go.catch((e) => dbg('update: Google Play did not start the update (' + e.message + ')', 'no'));
  };
}

// scanDeploymentQr reads the deployment from a QR code and goes through the same check
// as a typed URL.
async function scanDeploymentQr() {
  const msg = els('deployMsg');
  msg.style.color = '#9aa4b2';
  msg.textContent = '';
  els('btnDeployScan').disabled = true;
  try {
    const r = await scanDeployment(qrScanner(), {
      onProgress: (p) => { msg.textContent = 'Installing the QR scanner from Play services ... ' + p + '%'; },
    });
    if (r.cancelled) { msg.textContent = ''; return; }
    if (!r.url) {
      msg.style.color = '#ff8b7a';
      msg.textContent = 'That QR code is not a CoreDrive RX address' + (r.raw ? ' (' + r.raw.slice(0, 60) + ')' : '');
      return;
    }
    dbg('deployment QR scanned: ' + r.url, 'st');
    els('deployUrl').value = r.url;
    await chooseDeployment();
  } catch (e) {
    msg.style.color = '#ff8b7a';
    msg.textContent = 'Scan failed: ' + e.message;
  } finally {
    els('btnDeployScan').disabled = false;
  }
}

// chooseDeployment checks the new deployment's config.json BEFORE switching to it, so a
// typo never replaces a working deployment, then restarts the app on the new one.
async function chooseDeployment() {
  const msg = els('deployMsg');
  const base = normalizeDeploymentUrl(els('deployUrl').value);
  if (!base) { msg.textContent = 'Enter an https:// address, for example https://rx.example.org'; return; }
  msg.style.color = '#9aa4b2';
  const choice = deploymentChoice(readDeployment(localStorage), base, state.connected);
  if (choice === 'same') { msg.textContent = 'Already using ' + base + ', nothing changed.'; return; }
  if (choice === 'confirm' && !window.confirm('Switching to ' + base + ' restarts the app: the companion disconnects and the debug log starts over. Switch?')) {
    msg.textContent = '';
    return;
  }
  msg.textContent = 'Checking ' + base + 'config.json ...';
  els('btnDeploy').disabled = true;
  try {
    const mem = new Map();
    const scratch = { getItem: (k) => mem.get(k) ?? null, setItem: (k, v) => mem.set(k, v), removeItem: (k) => mem.delete(k) };
    const r = await fetchDeploymentConfigText({ base, httpGet: nativeHttpGet, storage: scratch });
    saveDeployment(localStorage, base);
    localStorage.setItem(DEPLOY_CACHE_KEY, JSON.stringify({ base, text: r.text }));
    dbg('deployment set to ' + base, 'ok');
    location.reload();
  } catch (e) {
    msg.style.color = '#ff8b7a';
    msg.textContent = 'Not usable: ' + e.message;
    els('btnDeploy').disabled = false;
  }
}

// --- Discover (inbound: who can I hear?) ---
// Sends a ZERO-HOP CONTROL/DISCOVER_REQ (CMD_SEND_CONTROL_DATA=0x37). Every node in DIRECT
// RF range (repeater, companion, room server, sensor) replies with a DISCOVER_RESP carrying
// its pubkey, which arrives as a 0x88 frame and is attributed by deriveHeardKey (src=discover).
// Zero-hop, so it is NOT re-broadcast across the mesh — only local airtime. Wire format verified
// against meshcore_py commands/control_data.py + firmware payloads.md.
const CMD_SEND_CONTROL_DATA = 0x37;
const CTRL_NODE_DISCOVER_REQ = 0x80; // sub_type 0x8 in the upper nibble
// Lowest flag bit: responders send an 8-byte pubkey prefix instead of all 32 bytes.
// Dropped when nodeNames is on, because a name can only be asked of a full pubkey and
// an 8-byte prefix of a node CoreScope does not know cannot be resolved to one.
const DISCOVER_PREFIX_ONLY = 0x01;
const DISCOVER_FILTER_ALL = 0xff;    // type_filter: bit per ADV_TYPE_*; all bits = every node type

function sendNodeDiscover() {
  if (!state.transport || !state.connected) return false;
  const tag = crypto.getRandomValues(new Uint8Array(4)); // reflected back in each DISCOVER_RESP
  const flags = featureEnabled(getConfig(), 'nodeNames') ? 0 : DISCOVER_PREFIX_ONLY;
  const frame = new Uint8Array([CMD_SEND_CONTROL_DATA, CTRL_NODE_DISCOVER_REQ | flags, DISCOVER_FILTER_ALL, ...tag]);
  state.transport.send(frame).catch((e) => dbg('discover send failed: ' + e.message, 'no'));
  return true;
}

// fireDiscover sends one zero-hop sweep and records the time so the next one is paced.
function fireDiscover(now) {
  if (sendNodeDiscover()) dbg('discover → zero-hop node-discover req (all types)', 'tx');
  state.lastFireAt = now;
}

// --- Region discovery (outbound: what does a repeater CLAIM to forward?) ---
// The ONLY part of this app that transmits addressed to one specific node. A request
// is answered only over a zero-hop DIRECT route, so it is worth sending exactly while
// the repeater's radio is demonstrably in range: every ask below is triggered by a
// reception of that repeater and by nothing else. src/regionsched.js holds the rules
// and the reasons; this is the wiring, the BLE round and the logging.
const REGION_ACK_TIMEOUT_MS = 4000;
// How long a contact whose stored path was forced to zero-hop is held that way when its
// repeater does NOT answer. When it does answer the hold ends there (holdUntilReply);
// every answer in the field logs so far came 1–2s after its ask. How early a restore is
// safe while no reply has come is a firmware question nothing here can answer, so this
// fallback keeps the old length.
const OVERRIDE_HOLD_MS = 20000;

// asksOn: either request that is asked of a repeater in range is switched on.
function asksOn(cfg) {
  return featureEnabled(cfg, 'regionDiscovery') || featureEnabled(cfg, 'nodeNames');
}

// askCtx is what src/asknext.js needs to tell what a repeater still owes.
function askCtx() {
  const cfg = getConfig();
  return {
    regionsOn: featureEnabled(cfg, 'regionDiscovery'), namesOn: featureEnabled(cfg, 'nodeNames'),
    regionsAnswered: state.regions.answered, nameWanted: state.names.wanted, named: state.names.named,
  };
}

// noteRepeaterHeard is called for every reception that identifies a repeater. It
// decides nothing itself — enqueue does — it just records what was heard and how well.
function noteRepeaterHeard(target, snr, rssi) {
  if (!state.transport) return;
  const r = state.regions;
  const cfg = getConfig();
  // noteRegionInert says which gate is holding this, exactly once — the four reasons
  // are otherwise indistinguishable from "no repeater heard yet".
  if (!asksOn(cfg) || !r.supported) { noteRegionInert(); return; }
  r.heard++;
  // Overwritten by every later reception: the signal that matters is the one the ask
  // actually goes out on, not the one that first put this repeater in the queue.
  r.lastSignal.set(target, { snr, rssi });
  checkName(target);
  queueAsk(target, snr);
}

// checkName looks a repeater up in CoreScope once per session. Only a positive "known,
// no name" makes it wanted; a failed lookup is forgotten so the next reception retries.
// Re-queued on the spot, because the reception that triggered the lookup has already
// been through queueAsk and found nothing owed when regions is off or answered.
function checkName(target) {
  const n = state.names;
  if (!featureEnabled(getConfig(), 'nodeNames') || n.checked.has(target)) return;
  n.checked.add(target);
  nameMissing(target).then((missing) => {
    if (missing === null) { n.checked.delete(target); return; }
    if (!missing) return;
    n.wanted.add(target);
    dbg('names: CoreScope has no name for ' + target.slice(0, 12) + '… — will ask the repeater', 'st');
    const sig = state.regions.lastSignal.get(target);
    if (state.transport) queueAsk(target, sig ? sig.snr : null);
  });
}

function queueAsk(target, snr) {
  const r = state.regions;
  const cfg = getConfig();
  const verdict = enqueue(r.queue, target, settledSet(askCtx()), r.targets, Date.now(), {
    targetGapMs: cfg.regionTargetGapSec * 1000,
    maxAsks: cfg.regionMaxAsks,
    forgetMs: cfg.regionForgetMin * 60000,
    bonusSnrDb: cfg.regionBonusSnrDb,
  }, snr);
  if (verdict === 'queued-now') r.queued++;
  else if (verdict === 'capped') r.capped++;
  else if (verdict === 'bonus') {
    r.queued++;
    r.bonus++;
    dbg('regions: heard ' + target.slice(0, 12) + '… at snr ' + snr
      + ', well above the ' + r.targets.get(target).bestAskSnr + ' its asks went out on — one more ask', 'st');
  }
}

// regionTick drains the queue and retires requests too old to be answered. Driven by
// the one-second monitor tick rather than its own timer: this app is routinely
// backgrounded on a phone mid-drive, where a setInterval fires late or not at all.
function regionTick(now) {
  const r = state.regions;
  for (const rec of pruneOutstanding(r.outstanding, now)) {
    r.dropped++;
    noteSignal(r.sigSilent, rec.snr, rec.rssi);
  }
  state.names.dropped += pruneOutstanding(state.names.outstanding, now).length;
  if (!dueToSend(r.queue, now, r.lastSentAt, r.busy, getConfig().regionAskGapSec * 1000)) return;
  const target = takeNext(r.queue, settledSet(askCtx()));
  if (!target) return;
  askRepeater(target);
}

// sendAndReadTag sends one request and resolves with the companion's own
// RESP_CODE_SENT ack: { tag, isFlood }, its refusal: { refused }, or null when the
// write failed or no reply came.
// Every later reply is matched against that tag, so an ask whose tag was never captured
// is an ask whose answer could not be attributed to anyone — it is not counted.
function sendAndReadTag(frame) {
  return new Promise((resolve) => {
    if (!state.transport) { resolve(null); return; }
    const onAck = (dv) => {
      const bytes = new Uint8Array(dv.buffer, dv.byteOffset, dv.byteLength);
      const ack = parseSentAck(bytes) || parseSendRefusal(bytes);
      if (!ack) return;
      cleanup();
      resolve(ack);
    };
    const timer = setTimeout(() => { cleanup(); resolve(null); }, REGION_ACK_TIMEOUT_MS);
    function cleanup() { clearTimeout(timer); if (state.transport) state.transport.offFrame(onAck); }
    state.transport.onFrame(onAck);
    state.transport.send(frame).catch((e) => {
      cleanup();
      // A write that threw put nothing on the air. It costs the target nothing beyond
      // the attempt already counted, and the queue moves on rather than waiting it out.
      dbg('regions: ask never left the phone (' + e.message + ')', 'no');
      resolve(null);
    });
  });
}

// askRepeater runs one whole round: the contact-path override if this target needs one,
// the request, its ack, and the restore. `busy` is held for all of it, so two rounds
// can never interleave their contact writes.
async function askRepeater(target) {
  const r = state.regions;
  const kind = nextAskKind(askCtx(), target);
  if (!kind) return; // takeNext only hands out targets that owe something
  // Per kind: which request, where its tag is filed, its counters and its log prefix.
  const k = kind === 'owner'
    ? { build: buildOwnerRequest, outstanding: state.names.outstanding, counts: state.names, label: 'names', done: () => state.names.named.has(target) }
    : { build: buildRegionsRequest, outstanding: r.outstanding, counts: r, label: 'regions', done: () => r.answered.has(target) };
  r.busy = true;
  r.lastSentAt = Date.now();
  // Stamped at the transmission, not when the target was queued: a target that waited
  // its turn behind others still gets its full gap measured from THIS ask onward. The
  // signal goes in too — it is what a later reception has to beat to earn a bonus ask.
  const sig = r.lastSignal.get(target) ?? { snr: null, rssi: null };
  markAsked(r.targets, target, r.lastSentAt, sig.snr);
  let overrode = false;
  try {
    const frame = k.build(target);
    const contact = await getContact(target);
    if (needsPathOverride(contact)) {
      localStorage.setItem(RESTORE_STORAGE_KEY, encodePendingRestore(state.companionPubkey, target, contact.raw));
      const ok = await writeContact(buildOverrideFrame(contact.raw), CONTACT_WRITE_TIMEOUT_MS);
      if (!ok) dbg('regions: path override for ' + target.slice(0, 12) + '… did not ack — asking anyway', 'no');
      overrode = true;
      r.overrideRaw = contact.raw;
    }
    const ack = await sendAndReadTag(frame);
    if (ack == null) {
      dbg(k.label + ': no send-ack for ' + target.slice(0, 12) + '… — ask not counted', 'no');
    } else if (ack.refused) {
      // Nothing went on the air. Up to companion v1.16 this is a full contact list and a
      // repeater that is not a contact (src/regionreq.js parseSendRefusal).
      k.counts.refused++;
      dbg(k.label + ': companion refused the ask to ' + target.slice(0, 12) + '… (table full: contact list full'
        + ' and this repeater is not a contact, fixed in companion firmware v1.17) — ask not counted', 'no');
    } else if (ack.isFlood) {
      // The companion floods whenever the target is a contact whose out_path is
      // unknown, and a repeater ignores a flooded request without any error. Saying so
      // is the difference between "no reply yet" and "no reply can come".
      k.counts.flooded++;
      dbg(k.label + ': ' + target.slice(0, 12) + '… went out over FLOOD — repeaters only answer DIRECT', 'no');
    } else {
      k.counts.asks++;
      registerOutstanding(k.outstanding, ack.tag, target, Date.now(), sig.snr, sig.rssi);
      dbg(k.label + ' → asked ' + target.slice(0, 12) + '… on snr ' + sig.snr + ' / rssi ' + sig.rssi
        + ' (attempt ' + r.targets.get(target).attempts + ' of ' + getConfig().regionMaxAsks
        + ' this encounter, queue ' + r.queue.length + ', outstanding ' + r.outstanding.size + ')', 'tx');
    }
    if (overrode) {
      // Held until this repeater answers, or OVERRIDE_HOLD_MS when it does not. A reply
      // can in principle land before the hold starts; then there is nothing to wait for.
      const ended = k.done() ? 'reply' : await holdUntilReply(r.replyWaiters, target, OVERRIDE_HOLD_MS);
      const why = ended === 'reply' ? 'reply in, hold ended early' : 'no reply in ' + Math.round(OVERRIDE_HOLD_MS / 1000) + 's';
      const restored = await writeContact(buildRestoreFrame(r.overrideRaw), CONTACT_WRITE_TIMEOUT_MS);
      if (restored) { clearPendingRestore(target); dbg('regions: restored ' + target.slice(0, 12) + '…’s original path (' + why + ')', 'st'); }
      else dbg('regions: restore for ' + target.slice(0, 12) + '… did not ack — will retry on next connect', 'no');
    }
  } catch (e) {
    // state.transport is nulled the moment the companion drops, and this round
    // dereferences it in several places. Without this the rejection is unobserved.
    dbg('regions: ask to ' + target.slice(0, 12) + '… failed: ' + e.message, 'no');
  } finally {
    r.overrideRaw = null;
    r.busy = false;
  }
}

// --- Contact-path override (src/contactpath.js has the frame layout + decision) ---
// A target this app wants to ask may already be a saved contact whose stored
// out_path is not the zero-hop link node-discover just confirmed — sendAnonReq
// then floods or source-routes over a stale path, and a flooded/misrouted ask gets
// no reply (repeaters require a direct route from the CURRENT neighbour). Force the
// contact to zero-hop before asking, then always restore it, whether the ask
// succeeded, failed outright (still flooded), or simply timed out with no reply.
const GET_CONTACT_TIMEOUT_MS = 4000;
const CONTACT_WRITE_TIMEOUT_MS = 4000;
// getContact reads one contact by pubkey. Resolves parseContactReply's result, or
// null on a timeout/send failure — callers treat null the same as "not a contact":
// skip the override and ask as-is, since that is exactly today's (broken-for-
// contacts) behaviour and never worse than not asking at all. The ERR_CODE_NOT_FOUND
// reply carries no pubkey to match against (see src/contactpath.js), so a found
// reply is matched by its own echoed pub_key field; nothing else in this app issues
// CMD_GET_CONTACT_BY_KEY concurrently (transport.js serialises writes and this is
// the only per-target BLE flow), so an unmatched not-found reply arriving in this
// window can only be the answer to THIS request.
function getContact(pubkeyHex) {
  if (!state.transport) return Promise.resolve(null); // disconnected between scheduling and running this round
  return new Promise((resolve) => {
    const onFrame = (dv) => {
      const bytes = new Uint8Array(dv.buffer, dv.byteOffset, dv.byteLength);
      const parsed = parseContactReply(bytes);
      if (!parsed) return;
      if (parsed.found && bytesToHex(parsed.raw.slice(1, 33)) !== pubkeyHex) return; // some other contact's reply
      cleanup();
      resolve(parsed);
    };
    const timer = setTimeout(() => {
      cleanup();
      dbg('regions: contact lookup timed out for ' + pubkeyHex.slice(0, 12) + '… — asking without the path check', 'no');
      resolve(null);
    }, GET_CONTACT_TIMEOUT_MS);
    function cleanup() { clearTimeout(timer); if (state.transport) state.transport.offFrame(onFrame); }
    state.transport.onFrame(onFrame);
    state.transport.send(buildGetContactByKey(pubkeyHex)).catch((e) => { cleanup(); dbg('regions: contact lookup failed: ' + e.message, 'no'); resolve(null); });
  });
}

// writeContact sends a CMD_ADD_UPDATE_CONTACT frame (override or restore) and waits
// for its RESP_CODE_OK/RESP_CODE_ERR reply. Like getContact, this reply carries no
// correlator — same "only one in-flight BLE command of this kind" argument applies.
function writeContact(frame, timeoutMs) {
  if (!state.transport) return Promise.resolve(false); // disconnected mid-round — see getContact
  return new Promise((resolve) => {
    const onFrame = (dv) => {
      const bytes = new Uint8Array(dv.buffer, dv.byteOffset, dv.byteLength);
      if (bytes[0] !== RESP_CODE_OK && bytes[0] !== RESP_CODE_ERR) return;
      cleanup();
      resolve(bytes[0] === RESP_CODE_OK);
    };
    const timer = setTimeout(() => { cleanup(); resolve(false); }, timeoutMs);
    function cleanup() { clearTimeout(timer); if (state.transport) state.transport.offFrame(onFrame); }
    state.transport.onFrame(onFrame);
    state.transport.send(frame).catch(() => { cleanup(); resolve(false); });
  });
}

// maybeReplayPendingRestore runs once per connect, before any region-discovery ask:
// if a previous session died between an override write and its restore, the target
// contact is still sitting zero-hop on the companion. Replayed only against the SAME
// companion the record was made for (keyed on self pubkey from SELF_INFO) — never a
// different one, which may have an unrelated contact under that pubkey.
async function maybeReplayPendingRestore() {
  const stored = localStorage.getItem(RESTORE_STORAGE_KEY);
  if (!stored) return;
  const rec = decodePendingRestore(stored);
  if (!rec) { localStorage.removeItem(RESTORE_STORAGE_KEY); return; } // corrupt — nothing safe to replay
  if (rec.self !== state.companionPubkey) return; // belongs to a different companion — leave it for its own connect
  dbg('regions: replaying a pending contact-path restore for ' + rec.target.slice(0, 12) + '… left over from a previous session', 'st');
  const ok = await writeContact(buildRestoreFrame(rec.raw), CONTACT_WRITE_TIMEOUT_MS);
  if (ok) { localStorage.removeItem(RESTORE_STORAGE_KEY); dbg('regions: pending restore replayed OK', 'ok'); }
  else dbg('regions: pending restore did not ack — will retry next connect', 'no');
}

function clearPendingRestore(target) {
  const rec = decodePendingRestore(localStorage.getItem(RESTORE_STORAGE_KEY) || '');
  if (rec && rec.self === state.companionPubkey && rec.target === target) localStorage.removeItem(RESTORE_STORAGE_KEY);
}

// onRegionsFrame is a dedicated BLE frame listener for ANON_REQ_TYPE_REGIONS replies.
// parseRegionsResponse checks bytes[0] itself — it must see the RAW notification,
// never parseFrame(...).data (parseFrame strips the leading code byte, which would
// silently misfire this check and discard every reply with no error anywhere).
//
// The reply is attributed on the tag it echoes, never on "a request is outstanding":
// several are, and guessing would file one repeater's declared regions under another
// and store it as fact.
function onRegionsFrame(dv) {
  const bytes = new Uint8Array(dv.buffer, dv.byteOffset, dv.byteLength);
  // An owner reply has the same layout as a regions reply, so the tag decides which
  // one this is: a tag filed under names is an owner reply, anything else is regions.
  const owner = parseOwnerResponse(bytes);
  if (owner && state.names.outstanding.has(owner.tag)) { onOwnerReply(owner); return; }
  const parsed = parseRegionsResponse(bytes);
  if (!parsed) return;
  const r = state.regions;
  const hit = matchOutstanding(r.outstanding, parsed);
  if (!hit) {
    r.unmatched++;
    dbg('regions ← reply tag ' + parsed.tag + ' matches no outstanding ask — dropped, not attributed', 'no');
    return;
  }
  r.replies++;
  noteSignal(r.sigAnswered, hit.snr, hit.rssi);
  r.answered.add(hit.target);
  settle(r.queue, askCtx(), hit.target);
  releaseHold(r.replyWaiters, hit.target); // no-op unless this repeater's contact is held overridden
  noteRegionsAnswer(hit.target, hit.regions, hit.truncated);
  state.queue.add(queued({
    kind: 'regions', at: new Date().toISOString(), target: hit.target,
    regions: hit.regions, truncated: hit.truncated, repeater_clock: hit.repeaterClock,
    rx_pubkey: state.companionPubkey,
  })).catch((e) => dbg('regions queue failed: ' + e.message, 'no'));
  dbg('regions ← ' + hit.target.slice(0, 12) + '… declares: ' + (hit.regions.join(',') || '(none)')
    + ' — asked on snr ' + hit.snr + ' / rssi ' + hit.rssi
    + ' (' + r.replies + ' of ' + r.asks + ' asks answered)', 'ok');
}

// onOwnerReply files a repeater's own name: in the session, on screen, and on the
// /names topic with the position it was heard from. owner_info is not kept
// (parseOwnerResponse drops it). An empty name still settles the ask, so a repeater
// with no name set is not asked again, but nothing is published for it.
function onOwnerReply(owner) {
  const n = state.names;
  const req = n.outstanding.get(owner.tag);
  n.outstanding.delete(owner.tag);
  n.replies++;
  const target = req.target;
  n.named.set(target, owner.name);
  settle(state.regions.queue, askCtx(), target);
  releaseHold(state.regions.replyWaiters, target);
  if (!owner.name) { dbg('names ← ' + target.slice(0, 12) + '… answered with an empty name', 'no'); return; }
  rememberName(target, owner.name);
  for (const e of state.recent) if (sameNode(e.key, target)) e.name = owner.name;
  for (const a of state.regions.answers) if (a.target === target) a.name = owner.name;
  renderRecent();
  renderRegionsCard();
  const fix = currentFix();
  state.queue.add(queued({
    kind: 'names', at: new Date().toISOString(), target, name: owner.name,
    repeater_clock: owner.repeaterClock, rx_pubkey: state.companionPubkey,
    ...(fix ? { lat: fix.lat, lon: fix.lon, acc_m: fix.acc_m } : {}),
  })).catch((e) => dbg('names queue failed: ' + e.message, 'no'));
  dbg('names ← ' + target.slice(0, 12) + '… is "' + owner.name + '" — asked on snr ' + req.snr + ' / rssi ' + req.rssi
    + ' (' + n.replies + ' of ' + n.asks + ' asks answered)', 'ok');
}

// --- Uplink ping (outbound: does the mesh hear US?) ---
// One channel message with a random tag, then a window in which a repeater's
// re-broadcast of it is collected as an echo. The position travels over MQTT only.
// src/uplinksched.js decides when; this is the BLE round, the window and the record.
const PING_ECHO_WINDOW_MS = 10000;
const PING_REPLY_TIMEOUT_MS = 4000;
// loadPingCells runs while `state` is being built, before any const below this point
// exists, so the storage key is a literal inside a hoisted function.
function pingCellsKey() { return 'coredrive-uplink-cells'; }

function loadPingCells() {
  try { return JSON.parse(localStorage.getItem(pingCellsKey())) || {}; } catch (e) { return {}; }
}

function savePingCells(cells) {
  try { localStorage.setItem(pingCellsKey(), JSON.stringify(cells)); } catch (e) { /* per-device convenience only */ }
}

// companionReply sends one frame and resolves with the first reply whose code is in
// `codes`, or null on timeout or a failed write. RESP_CODE_OK/ERR carry no correlator,
// so callers hold the radio (acquireRadio) for the whole exchange.
function companionReply(frame, codes, timeoutMs = PING_REPLY_TIMEOUT_MS) {
  if (!state.transport) return Promise.resolve(null);
  return new Promise((resolve) => {
    const onFrame = (dv) => {
      const b = new Uint8Array(dv.buffer, dv.byteOffset, dv.byteLength);
      if (!codes.includes(b[0])) return;
      cleanup();
      resolve(b);
    };
    const timer = setTimeout(() => { cleanup(); resolve(null); }, timeoutMs);
    function cleanup() { clearTimeout(timer); if (state.transport) state.transport.offFrame(onFrame); }
    state.transport.onFrame(onFrame);
    state.transport.send(frame).catch(() => { cleanup(); resolve(null); });
  });
}

const replyOk = (r) => !!r && r[0] === RESP_CODE_OK;

// setupPingChannel finds or creates the ping channel's slot on the companion. A slot
// holding another channel is never touched; with no free slot, pinging stays off.
async function setupPingChannel() {
  const p = state.ping;
  const cfg = getConfig();
  p.setupTried = true;
  p.ready = false;
  const off = (why) => { p.status = 'off — ' + why; dbg('ping: ' + p.status, 'no'); };
  if (!p.maxChannels) { off('companion did not report its channel slots'); return; }
  const prefs = parseScopeList(cfg.uplinkScope);
  if (prefs.length && (state.fwVer == null || state.fwVer < SCOPE_MIN_FW)) { off('a ping scope needs firmware v' + SCOPE_MIN_FW + '+'); return; }
  try {
    await acquireRadio();
  } catch (e) {
    p.setupTried = false; // try again on a later tick
    return;
  }
  try {
    const key = await channelKey(cfg.uplinkChannel);
    const channels = [];
    for (let i = 0; i < p.maxChannels; i++) {
      const c = parseChannelInfo(await companionReply(buildGetChannel(i), [RESP_CODE_CHANNEL_INFO, RESP_CODE_ERR]));
      if (!c) break;
      channels.push(c);
      if (pickSlot([c], cfg.uplinkChannel, key)?.write === false) break; // ours found
    }
    const slot = pickSlot(channels, cfg.uplinkChannel, key);
    if (!slot) { off('no free channel slot of ' + channels.length + ' read'); return; }
    if (slot.write) {
      if (!replyOk(await companionReply(buildSetChannel(slot.idx, cfg.uplinkChannel, key), [RESP_CODE_OK, RESP_CODE_ERR]))) {
        off('could not write channel slot ' + slot.idx); return;
      }
      dbg('ping: added ' + cfg.uplinkChannel + ' to the companion in channel slot ' + slot.idx, 'st');
      addMsgChannel({ idx: slot.idx, key, hashByte: await channelHash(key) });
    }
    p.idx = slot.idx;
    p.key = key;
    p.hashByte = await channelHash(key);
    p.prefs = prefs;
    p.companionDefault = null;
    if (state.fwVer >= DEFAULT_SCOPE_MIN_FW) {
      p.companionDefault = parseDefaultScope(await companionReply(buildGetDefaultScope(), [RESP_CODE_DEFAULT_FLOOD_SCOPE, RESP_CODE_ERR]));
    }
    p.ready = true;
    const def = p.companionDefault == null ? 'unknown' : p.companionDefault || 'none';
    p.status = 'on — ' + cfg.uplinkChannel + ' in slot ' + slot.idx + ', scope '
      + (prefs.length ? 'auto from ' + prefs.join(',') : 'companion default') + ' (companion default ' + def + ')';
    dbg('ping: ' + p.status, 'st');
  } catch (e) {
    off(e.message);
  } finally {
    releaseRadio();
  }
}

// pingTick runs every second: sets the channel up once, then lets uplinksched.js
// decide whether a ping goes out now. Never while the radio is in use or parked.
function pingTick(now) {
  const p = state.ping;
  const cfg = getConfig();
  els('btnPingNow').style.display = featureEnabled(cfg, 'uplinkPing') && p.ready ? '' : 'none';
  if (!featureEnabled(cfg, 'uplinkPing')) return;
  if (!p.setupTried) { setupPingChannel(); return; }
  if (p.ready && p.prefs.length) refreshServerRegions(now);
  if (!p.ready || p.running || p.window || state.signing || state.regions.busy || state.paused) return;
  const d = pingDecision({ now, fix: currentFix(), last: p.last, sentTimes: p.sentTimes, recentCells: p.cells, cfg });
  if (d.send) sendPing(now, d.cell);
}

// refreshServerRegions fetches CoreScope's declared regions once per
// SERVER_REGIONS_MS. A failure keeps the last list and retries after a minute: the
// scope choice then runs on that plus this session's own answers, and without
// either it falls back to the companion default.
const SERVER_REGIONS_MS = 30 * 60000;
function refreshServerRegions(now) {
  const p = state.ping;
  const url = getConfig().uplinkRegionsUrl;
  if (!url || p.regionsFetching || now - p.regionsAt < SERVER_REGIONS_MS) return;
  p.regionsFetching = true;
  fetch(url, { cache: 'no-store' })
    .then((r) => { if (!r.ok) throw new Error('HTTP ' + r.status); return r.json(); })
    .then((j) => {
      p.serverRegions = Array.isArray(j && j.nodes) ? j.nodes : [];
      p.regionsAt = now;
      dbg('ping: declared regions of ' + p.serverRegions.length + ' repeaters from CoreScope', 'st');
    })
    .catch((e) => { p.regionsAt = now - SERVER_REGIONS_MS + 60000; dbg('ping: declared regions fetch failed (' + e.message + '), retry in 1 min', 'no'); })
    .finally(() => { p.regionsFetching = false; });
}

// pingScope decides how the next ping goes out (src/autoscope.js). An un-scoped
// choice needs the explicit firmware variant unless the companion has no default
// scope, in which case sending without an override is already un-scoped.
async function pingScope(now) {
  const p = state.ping;
  if (!p.prefs.length) return { mode: 'default', scope: p.companionDefault || '', reason: 'no uplinkScope configured' };
  const c = chooseScope({
    prefs: p.prefs, companionDefault: p.companionDefault,
    heardKeys: [...pruneHeard(p.heard, now).keys()],
    table: mergeRegionTable(p.serverRegions, state.regions.answers),
  });
  if (c.mode === 'unscoped' && p.companionDefault === '') return { ...c, mode: 'default' };
  if (c.mode === 'unscoped' && !(state.fwVer >= UNSCOPED_MIN_FW)) {
    return { mode: 'default', scope: p.companionDefault || '', reason: c.reason + '; unscoped needs firmware v' + UNSCOPED_MIN_FW + '+' };
  }
  if (c.mode === 'scope') {
    // A region key is derived the same way as a hashtag channel key: SHA-256 of the
    // '#'-prefixed name, first 16 bytes (helpers/TransportKeyStore.cpp).
    const name = scopeKeyName(c.scope);
    if (!p.scopeKeys.has(name)) p.scopeKeys.set(name, await channelKey(name));
    c.key = p.scopeKeys.get(name);
  }
  return c;
}

async function sendPing(now, cell) {
  const p = state.ping;
  const cfg = getConfig();
  const fix = currentFix();
  const tag = makeTag();
  noteOwnTag(tag);
  p.running = true;
  try {
    await acquireRadio();
  } catch (e) {
    p.running = false;
    return;
  }
  let sent = false;
  let scoped = false;
  let choice;
  try {
    choice = await pingScope(now);
    if (choice.mode !== 'default') {
      const frame = choice.mode === 'scope' ? buildScopeFrame(choice.key) : buildUnscopedFrame();
      scoped = replyOk(await companionReply(frame, [RESP_CODE_OK, RESP_CODE_ERR]));
      if (!scoped) { p.failed++; dbg('ping: scope ' + (choice.scope || 'unscoped') + ' not set — ping not sent', 'no'); return; }
    }
    sent = replyOk(await companionReply(buildChannelMessage(p.idx, Math.floor(Date.now() / 1000), pingText(tag)), [RESP_CODE_OK, RESP_CODE_ERR]));
  } finally {
    // Reset the override straight away: it would otherwise scope every later flood
    // this companion sends, not just the ping.
    if (scoped && !replyOk(await companionReply(buildScopeFrame(null), [RESP_CODE_OK, RESP_CODE_ERR]))) {
      dbg('ping: scope reset did not ack — the override may still be set on the companion', 'no');
    }
    releaseRadio();
    p.running = false;
  }
  if (!sent) { p.failed++; dbg('ping: channel send not acknowledged', 'no'); return; }
  p.sent++;
  p.sentTimes = p.sentTimes.filter((t) => now - t < 3600 * 1000).concat(now);
  p.last = { at: now, lat: fix.lat, lon: fix.lon };
  p.cells = pruneCells({ ...p.cells, [cell]: now }, now, cfg.uplinkSkipDays);
  savePingCells(p.cells);
  const scope = choice.scope ? scopeKeyName(choice.scope) : '';
  p.window = { tag, at: new Date(now).toISOString(), fix, echoes: [], hash: null, channel: cfg.uplinkChannel, scope };
  dbg('ping → ' + cfg.uplinkChannel + ' "' + pingText(tag) + '" ' + (scope ? 'scope ' + scope : 'unscoped')
    + (choice.mode === 'default' ? ' (companion default)' : '') + ' — ' + choice.reason
    + ' (' + p.sentTimes.length + ' this hour)', 'tx');
  setTimeout(closePingWindow, PING_ECHO_WINDOW_MS);
}

// pingNow is the manual test ping: it skips the interval, distance, parked and
// skip-cell rules, but keeps the hourly cap and needs a fix to file the result.
function pingNow() {
  const p = state.ping;
  const now = Date.now();
  const fix = currentFix();
  if (!p.ready) { dbg('ping: not ready — ' + (p.status || 'channel not set up'), 'no'); return; }
  if (p.running || p.window) { dbg('ping: one is still in flight', 'no'); return; }
  if (state.signing || state.regions.busy) { dbg('ping: radio busy, try again in a few seconds', 'no'); return; }
  if (!fix) { dbg('ping: no GPS fix yet', 'no'); return; }
  const lastHour = p.sentTimes.filter((t) => now - t < 3600 * 1000).length;
  if (lastHour >= getConfig().uplinkMaxPerHour) { dbg('ping: hourly cap reached', 'no'); return; }
  dbg('ping: manual', 'st');
  sendPing(now, skipCell(fix));
}

// notePingEcho checks one received GRP_TXT against the open window.
async function notePingEcho(f) {
  const p = state.ping;
  const w = p.window;
  if (!w || !p.key) return;
  const e = await matchEcho(f.raw, p.key, p.hashByte, w.tag);
  if (!e) return;
  w.hash = w.hash || e.hash;
  w.echoes.push({ first_hop: e.firstHop, last_hop: e.lastHop, hops: e.hops, snr: f.snr, rssi: f.rssi });
  dbg('ping ← echo via ' + e.firstHop + (e.hops > 1 ? ' … ' + e.lastHop + ' (' + e.hops + ' hops)' : '') + ' snr ' + f.snr, 'ok');
}

function closePingWindow() {
  const p = state.ping;
  const w = p.window;
  p.window = null;
  if (!w) return;
  if (w.echoes.length) p.echoed++;
  state.queue.add(queued({
    kind: 'uplink', at: w.at, tag: w.tag, channel: w.channel, scope: w.scope, pkt_hash: w.hash,
    echoes: w.echoes, rx_pubkey: state.companionPubkey,
    ...(w.fix ? { lat: w.fix.lat, lon: w.fix.lon, acc_m: w.fix.acc_m } : {}),
  })).catch((e) => dbg('uplink queue failed: ' + e.message, 'no'));
  dbg('ping ' + w.tag + ': ' + (w.echoes.length ? w.echoes.length + ' echo(es), first hop ' + w.echoes[0].first_hop : 'no echo heard'), w.echoes.length ? 'ok' : 'st');
}

function renderDiscoverStatus(dec) {
  const el = els('discStatus');
  if (dec.state === 'link-down') { el.textContent = '🎯 Discover paused — companion link down'; return; }
  if (!state.connected || dec.state === 'paused') { el.textContent = ''; return; }
  if (dec.state === 'backoff') { el.textContent = '🎯 Backoff (verkeer actief)'; return; }
  el.textContent = dec.secs > 0 ? '🎯 Discover actief — volgende in ' + dec.secs + 's' : '🎯 Discover actief';
}

function renderPauseChip() {
  const el = els('pausechip');
  if (state.paused) { el.textContent = '⏸ Paused — stationary (resumes when you move)'; el.style.display = 'block'; }
  else { el.style.display = 'none'; }
}

// setPaused reacts to a moving↔stationary transition. Capture is gated in processFrame
// on state.paused; the discover loop is gated via discoverDecision (state 'paused').
function setPaused(paused) {
  if (paused === state.paused) return;
  state.paused = paused;
  renderPauseChip();
  dbg(paused ? 'stationary — capture/upload paused' : 'moving again — capture/upload resumed', paused ? 'no' : 'ok');
  if (!paused && state.rfTick) {
    const delay = resumeDelay(state.rfDueAt, Date.now());
    if (delay != null) {
      if (state.rfTimer) clearTimeout(state.rfTimer);
      state.rfDueAt = Date.now() + delay;
      state.rfTimer = setTimeout(state.rfTick, delay);
    }
  }
}

// --- Uplink health + config recovery (pure decisions in src/uplink.js) ---
// A degraded uplink used to be visible NOWHERE: the progress list said "All
// connected", the Home screen said nothing, and the only evidence was an absence
// of 'published …' lines. Everything below exists to make it a named, on-screen,
// logged state.

// currentUplink names the state of the config → publisher → broker chain.
function currentUplink() {
  return uplinkState({ hasConfig: !!getConfig(), hasPublisher: !!state.publisher, brokerState: state.brokerState });
}

// renderUplinkChip keeps an unhealthy uplink permanently on screen, and logs each
// TRANSITION once — a per-tick line would flood the 2000-line buffer and push out
// exactly the history needed to diagnose it.
// --- Message-waiting notice (src/msgwait.js has the firmware reasoning) ---------
const PUSH_CODE_MSG_WAITING = 0x83;
const OWN_TAG_CAP = 50;
const MSG_CHIME = [{ freq: 660, durMs: 120 }, { freq: 990, durMs: 160 }];

function noteOwnTag(tag) {
  const t = state.msg.ownTags;
  t.add(tag);
  if (t.size > OWN_TAG_CAP) t.delete(t.values().next().value);
}

const PAYLOAD_TYPE_GRP_DATA = 6;

// readMsgChannels reads every channel slot of the companion once per connection, so a
// channel message can be recognised the way the firmware does and only direct
// messages are counted. Empty slots are skipped.
async function readMsgChannels() {
  const m = state.msg;
  m.channelsTried = true;
  const max = state.ping.maxChannels;
  if (!max) { dbg('messages: companion did not report its channel slots, every message counts', 'no'); return; }
  try {
    await acquireRadio();
  } catch (e) {
    m.channelsTried = false; // try again on a later tick
    return;
  }
  try {
    const found = [];
    for (let i = 0; i < max; i++) {
      const c = parseChannelInfo(await companionReply(buildGetChannel(i), [RESP_CODE_CHANNEL_INFO, RESP_CODE_ERR]));
      if (!c) break;
      if (c.name === '' && c.secret.every((v) => v === 0)) continue;
      found.push({ idx: c.idx, key: c.secret, hashByte: await channelHash(c.secret) });
    }
    for (const c of found) addMsgChannel(c);
    dbg('messages: ' + m.channels.length + ' channel(s) on the companion are filtered, direct messages are counted', 'st');
  } catch (e) {
    dbg('messages: reading channels failed (' + e.message + '), every message counts', 'no');
  } finally {
    releaseRadio();
  }
}

function addMsgChannel(c) {
  if (!state.msg.channels.some((x) => x.idx === c.idx)) state.msg.channels.push(c);
}

function msgTick() {
  if (state.msg.notify && !state.msg.channelsTried) readMsgChannels();
}

async function noteChannelRx(raw, now) {
  const hit = await channelPacket(raw, state.msg.channels, state.msg.ownTags);
  if (hit) noteChannelPacket(state.msg.wait, { hash: hit.hash, own: hit.own, now });
}

function onMsgWaitingFrame(dv) {
  if (dv.byteLength < 1 || dv.getUint8(0) !== PUSH_CODE_MSG_WAITING || !state.msg.notify) return;
  const now = Date.now();
  state.msg.chain = state.msg.chain.then(() => {
    if (onMessageWaiting(state.msg.wait, now) === 'channel') { dbg('channel message on the companion, not counted', 'st'); return; }
    dbg('direct message waiting on the companion (' + state.msg.wait.count + ')', 'st');
    renderMsgChip();
    if (state.msg.sound && state.beeper) chime();
  });
}

function chime() {
  let at = 0;
  for (const t of MSG_CHIME) { setTimeout(() => state.beeper.beep(t), at); at += t.durMs + 40; }
}

function renderMsgChip() {
  const n = state.msg.wait.count;
  const el = els('msgchip');
  if (!state.msg.notify || !n) { el.style.display = 'none'; return; }
  el.textContent = '✉ ' + n + (n === 1 ? ' direct message' : ' direct messages') + ' waiting on your companion. Read them in the MeshCore app. Tap to dismiss.';
  el.style.display = 'block';
}

function onBatteryFrame(dv) {
  const mv = parseBattery(new Uint8Array(dv.buffer, dv.byteOffset, dv.byteLength));
  // A reply to the last request can land after disconnectAll reset state.batt.
  if (mv == null || !state.connected) return;
  state.batt.mv = mv;
  renderBattery(true);
}

// Not while signing: the sign exchange reads every reply in order.
function batteryTick(now) {
  if (state.signing || !batteryDue(state.batt.askedAt, now)) return;
  state.batt.askedAt = now;
  state.transport.send(buildBatteryRequest()).catch((e) => dbg('battery query failed: ' + e.message, 'no'));
}

// linkUp false greys the reading and marks it "last known": a companion that died of an
// empty battery would otherwise keep showing its last voltage as if it were current.
function renderBattery(linkUp) {
  const stale = !linkUp;
  const text = batteryText(state.batt.mv, stale);
  const strip = els('sBatt');
  strip.textContent = text ? '🔋 ' + text : '';
  strip.classList.toggle('stale', stale);
  els('sBattSep').style.display = text ? '' : 'none';
  const warn = batteryWarning(state.batt.mv, stale);
  const el = els('battchip');
  el.textContent = warn;
  el.classList.toggle('stale', stale);
  el.style.display = warn ? 'block' : 'none';
}

function renderLinkChip(now) {
  const warn = linkDownWarning(state.linkDownAt, now);
  const el = els('linkchip');
  el.textContent = warn;
  el.style.display = warn ? 'block' : 'none';
}

function renderUplinkChip() {
  state.uplink = currentUplink();
  const warn = uplinkWarning(state.uplink, state.connected);
  const el = els('uplinkchip');
  if (warn) { el.textContent = warn; el.style.display = 'block'; } else { el.style.display = 'none'; }
  if (state.uplink !== state.lastUplinkLogged) {
    if (state.lastUplinkLogged !== null) dbg('uplink → ' + state.uplink, state.uplink === 'ok' ? 'ok' : 'no');
    state.lastUplinkLogged = state.uplink;
  }
}

// applyConfigToSettings reflects the EFFECTIVE config on the Settings screen. Called
// at startup, after a successful retry, and after the firmware check, so a late
// config never leaves the screen describing one that failed to arrive. It is the
// single writer of regionsInfo — two writers previously disagreed.
function applyConfigToSettings() {
  const cfg = getConfig();
  els('fullRfLogInfo').style.display = featureEnabled(cfg, 'fullRfLog') ? '' : 'none';
  els('rfSamplerInfo').style.display = featureEnabled(cfg, 'rfSampler') ? '' : 'none';
  const regionsOn = featureEnabled(cfg, 'regionDiscovery');
  els('regionsInfo').style.display = regionsOn ? '' : 'none';
  if (!regionsOn) return;
  // Before the firmware is read, `supported` is still false and fwVer unknown —
  // reporting it "off" there would be a verdict on no evidence.
  if (state.fwVer == null && !state.connected) { els('regionsInfo').textContent = 'Region discovery: on (firmware checked on connect)'; return; }
  const why = regionInertReason({ config: cfg, supported: state.regions.supported, fwVer: state.fwVer });
  els('regionsInfo').textContent = why ? 'Region discovery: off — ' + why : 'Region discovery: on';
}

// noteRegionInert says ONCE, in the debug log, whether region discovery can
// transmit — and if not, which of the four gates is holding it. "No regions lines
// in the log" was previously consistent with all four and distinguished none.
function noteRegionInert() {
  const why = regionInertReason({ config: getConfig(), supported: state.regions.supported, fwVer: state.fwVer });
  const key = why ?? 'active';
  if (key === state.lastRegionInertLogged) return;
  state.lastRegionInertLogged = key;
  dbg(why ? 'regions: inert — ' + why : 'regions: active — will ask repeaters as they are heard', why ? 'no' : 'ok');
}

// The signing and the startPublisher under way, each shared by concurrent callers and
// cancelled by disconnectAll (src/singleflight.js), so neither outlives its connection.
const tokenFlight = createSingleFlight();
const publisherFlight = createSingleFlight();

// brokerToken resolves a token the connected companion signed for the broker
// (src/brokerauth.js), re-using the last one while it is fresh. Concurrent callers share
// one signing. Rejects with the signing error: SignUnsupportedError for firmware that
// cannot sign, a transient error for a busy radio or a dropped link.
function brokerToken(cfg) {
  const pubkey = state.companionPubkey;
  if (tokenFresh(state.brokerToken, pubkey, Math.floor(Date.now() / 1000))) return Promise.resolve(state.brokerToken);
  return tokenFlight.run(async (checkConnected) => {
    const tok = await createBrokerToken({
      pubkey,
      sign: (bytes) => signOnCompanion(bytes, pubkey),
      nowSec: Math.floor(Date.now() / 1000),
      ttlSec: cfg.mqttTokenTtlSec,
      aud: cfg.mqttTokenAudience,
    });
    checkConnected();
    state.brokerToken = tok;
    dbg('broker token signed by the companion, valid until ' + new Date(tok.exp * 1000).toLocaleTimeString(), 'ok');
    return tok;
  });
}

// brokerLogin returns the { username, password } the configured mqttAuth sends, or
// null (with state.uploadBlocked saying why) when there is none to send yet. Nothing
// it returns or logs ever carries the password or the token itself. Throws when the
// companion was disconnected meanwhile: what the signing ended with then says nothing
// about the connection that exists now, so it must not block or retry anything there.
async function brokerLogin(cfg, checkConnected) {
  if (cfg.mqttAuth !== AUTH_COMPANION_JWT) return { username: cfg.mqttUsername, password: cfg.mqttPassword };
  const pubkey = state.companionPubkey;
  if (!pubkey) {
    state.uploadBlocked = 'no companion connected to sign the broker token';
    return null;
  }
  if (state.brokerTokenUnsupported === pubkey) {
    state.uploadBlocked = 'the broker needs a token the companion signs, and this companion firmware cannot sign';
    return null;
  }
  try {
    const tok = await brokerToken(cfg);
    return { username: tok.username, password: tok.token };
  } catch (e) {
    checkConnected();
    if (e instanceof SignUnsupportedError) {
      // No retry: the firmware will not learn to sign during this connection. The queue
      // keeps every reception, and a companion with newer firmware uploads them.
      state.brokerTokenUnsupported = pubkey;
      state.uploadBlocked = 'the broker needs a token the companion signs, and this companion firmware cannot sign';
      dbg('NOT uploading: ' + state.uploadBlocked + ' — receptions stay queued', 'no');
      return null;
    }
    state.uploadBlocked = 'the companion could not sign the broker token yet (' + e.message + ') — retrying';
    dbg('NOT uploading yet: ' + state.uploadBlocked, 'no');
    scheduleBrokerRetry();
    return null;
  }
}

// After a signing that failed for a passing reason (radio busy, link dropped) nothing
// else would try again until the user pressed "Push pending now", so try once more on
// our own. One timer at a time; disconnectAll clears it.
const BROKER_RETRY_MS = 15000;
function scheduleBrokerRetry() {
  if (state.brokerRetryTimer) return;
  state.brokerRetryTimer = setTimeout(() => {
    state.brokerRetryTimer = null;
    if (!state.publisher && state.transport && state.companionPubkey) {
      startPublisher().catch((e) => dbg('broker connect retry failed: ' + e.message, 'no'));
    }
  }, BROKER_RETRY_MS);
}

// refreshBrokerToken re-signs the token while the broker link is down, once half its
// lifetime is gone, so mqtt.js's next auto-reconnect sends one the broker accepts. The
// broker checks a token only at CONNECT: a live session needs nothing. Runs on every
// 'close', which repeats every reconnect period while the link stays down.
function refreshBrokerToken() {
  const cfg = getConfig();
  const pub = state.publisher;
  if (!cfg || cfg.mqttAuth !== AUTH_COMPANION_JWT || !pub || !state.companionPubkey) return;
  if (tokenFresh(state.brokerToken, state.companionPubkey, Math.floor(Date.now() / 1000))) return;
  brokerToken(cfg)
    .then((tok) => { if (state.publisher === pub) pub.setPassword(tok.token); })
    .catch((e) => dbg('broker token re-sign failed, the next reconnect tries again: ' + e.message, 'no'));
}

// startPublisher builds the MQTT publisher from the loaded config and connects it.
// Split out of connectAll so a config that only arrives on a LATER retry can bring
// uploading up on its own, without the user reconnecting the companion. Single-flight:
// with a broker token there is an await (the signing) before the publisher exists, and
// two callers in that window must not build two clients. Rejects when the companion is
// disconnected before the broker answered.
function startPublisher() {
  return publisherFlight.run(startPublisherOnce);
}

async function startPublisherOnce(checkConnected) {
  if (state.publisher) {
    if (state.publisher.connected()) return true;
    // Never ADOPT a publisher that is not connected. It has its own 4 s reconnect loop,
    // and reporting success for it made connectAll print '③ CoreScope connected ✓' over
    // a client that was in fact looping. Retiring it stops that loop and its events.
    dbg('retiring publisher #' + state.publisher.id + ' — it was not connected', 'no');
    state.publisher.end();
    state.publisher = null;
  }
  const cfg = getConfig();
  if (!cfg || !cfg.mqttUrl) return false;
  state.uploadBlocked = '';
  const login = await brokerLogin(cfg, checkConnected);
  checkConnected(); // never build a publisher for a connection that ended during the signing
  if (!login) return false;
  state.publisher = new Publisher({ url: cfg.mqttUrl, username: login.username, password: login.password, clientId: state.companionPubkey });
  state.publisher.onStatus(onBrokerStatus);
  await state.publisher.connect();
  state.brokerState = 'connect';
  renderBroker();
  renderUplinkChip();
  return true;
}

// retryConfig re-attempts the single fetch whose one failure used to sink an entire
// session: no publisher was built, and fullRfLog / rfSampler / regionDiscovery all
// read false. Safe to call repeatedly — loadConfig dedupes concurrent attempts and
// caches only on success.
async function retryConfig() {
  if (getConfig()) return true;
  try {
    await loadConfig();
  } catch (e) {
    return false;
  }
  dbg('config.json loaded on retry — uploading and feature flags are live now', 'ok');
  applyConfigToSettings();
  noteRegionInert();
  initAccount();
  if (state.connected) {
    try { await startPublisher(); } catch (e) { dbg('broker connect after config retry failed: ' + e.message, 'no'); }
    startRfSampler(); // returns immediately if the flag is off; was skipped when config was missing at connect
  }
  renderUplinkChip();
  return true;
}

// queued stamps a record with the companion connected now (src/drain.js stampRecord),
// so a backlog is only published while the companion that captured it is connected.
function queued(rec) {
  return stampRecord(rec, state.companionPubkey, state.companionName);
}

// --- CoreScope account (src/account.js does the work; this is wiring) ---------

// initAccount builds the account once config names a CoreScope origin, then runs
// discovery. Safe to call repeatedly: startup and a late config retry both call it.
async function initAccount() {
  const cfg = getConfig();
  if (state.account || !cfg || !cfg.corescopeUrl) { renderAccount(); return; }
  state.account = createAccount({
    baseUrl: cfg.corescopeUrl,
    fetch: (url, opts) => fetch(url, opts), // window.fetch called unbound throws "Illegal invocation"
    storage: localStorage,
    log: dbg,
    onChange: renderAccount,
    // A discovery without an answer, or a link left waiting, is asked again after a
    // growing delay (src/account.js RETRY_DELAYS_MS).
    onRetry: (what) => {
      if (what === 'discover') discoverAccount().catch((e) => dbg('account: rediscovery failed: ' + e.message, 'no'));
      else linkCurrentCompanion();
    },
  });
  renderAccount();
  await discoverAccount();
}

// discoverAccount runs discovery, refreshes the linked cache when logged in, and tries
// to link the connected companion. Once per start, plus once per `online` event while
// no discovery has got an answer yet — never in a loop.
async function discoverAccount() {
  const a = state.account;
  if (!a) return;
  await a.discover();
  if (a.enabled && a.loggedIn) {
    try { await a.refreshCompanions(); } catch (e) { dbg('account: companions list not refreshed (' + e.message + ')', 'no'); }
  }
  renderAccount();
  linkCurrentCompanion();
}

// renderAccount writes accountView's model into the card. Called on every account
// change and from the per-second status strip (for "N waiting"). It never rebuilds the
// login inputs, so typing is never interrupted.
function renderAccount() {
  const a = state.account;
  const card = els('accountCard');
  if (!a) { card.style.display = 'none'; return; }
  const pk = state.connected ? state.companionPubkey : '';
  const v = accountView({
    enabled: a.enabled, loggedIn: a.loggedIn, displayName: a.displayName, companions: a.companions,
    connectedPubkey: pk, link: a.linkState, holding: !!pk && a.shouldHold(pk), pending: state.pendingCount,
  });
  card.style.display = v.visible ? 'block' : 'none';
  if (!v.visible) return;
  els('acctOut').style.display = v.mode === 'out' ? '' : 'none';
  els('acctIn').style.display = v.mode === 'in' ? '' : 'none';
  els('acctWho').textContent = v.who;
  els('acctCompanions').innerHTML = v.rows.length
    ? v.rows.map((r) => '<div class="rr"><span class="rname">' + esc(r.label) + '</span><span class="rc">' + esc(r.short) + '</span></div>').join('')
    : (v.mode === 'in' ? '<div class="muted">No linked companions yet</div>' : '');
  els('acctLink').textContent = v.linkText;
  els('btnLinkRetry').style.display = v.showRetry ? '' : 'none';
  els('acctHold').textContent = v.holdText;
  els('acctHold').style.display = v.holdText ? '' : 'none';
}

// The longest a region round can hold the radio is one with a contact-path override
// (OVERRIDE_HOLD_MS plus two writes); wait a little longer than that before giving up.
const RADIO_WAIT_MS = 30000;

// acquireRadio gives the sign exchange the companion to itself: it waits for a running
// region round to finish, then holds regions.busy (so regionTick starts no new round)
// and sets state.signing (so the discover sweep and the RF sampler stand down).
async function acquireRadio() {
  const deadline = Date.now() + RADIO_WAIT_MS;
  while (state.regions.busy) {
    if (Date.now() > deadline) throw transientError('the radio stayed busy with region discovery');
    await new Promise((r) => setTimeout(r, 250));
  }
  state.regions.busy = true;
  state.signing = true;
}

function releaseRadio() {
  state.signing = false;
  state.regions.busy = false;
}

// signOnCompanion is the `sign` account.link() calls, for companion `pubkey`. A link
// that is down, drops mid-exchange, or now belongs to another companion is transient:
// account.js retries it later, and never has one companion sign another's challenge.
async function signOnCompanion(bytes, pubkey) {
  const isTarget = () => String(state.companionPubkey || '').toLowerCase() === pubkey;
  if (!bleLinkUp()) throw transientError('the companion link is down');
  if (!isTarget()) throw transientError('another companion is connected now');
  await acquireRadio();
  const epoch = state.bleEpoch;
  try {
    if (!bleLinkUp()) throw transientError('the companion link is down');
    if (!isTarget()) throw transientError('another companion is connected now');
    return await signWithCompanion(state.transport, bytes);
  } catch (e) {
    throw signFailure(e, { linkUp: bleLinkUp(), linkChanged: state.bleEpoch !== epoch });
  } finally {
    releaseRadio();
  }
}

// linkCurrentCompanion asks account.js to link the connected companion. account.js
// decides whether anything needs doing (cached, blocked, single-flight); a successful
// link kicks a drain so a held queue goes out immediately.
function linkCurrentCompanion(force = false) {
  const a = state.account;
  if (!a || !a.enabled || !a.loggedIn || !state.connected || !state.companionPubkey) return;
  a.link({ pubkey: state.companionPubkey, name: state.companionName, sign: signOnCompanion, force })
    .then((status) => { if (status === 'linked') drain().then(refreshCounters).catch(() => {}); })
    .catch((e) => dbg('account: link attempt failed unexpectedly: ' + e.message, 'no'));
}

async function onLogin() {
  const a = state.account;
  if (!a) return;
  const b = els('btnLogin');
  b.disabled = true;
  els('acctMsg').textContent = '';
  try {
    const r = await a.login(els('acctEmail').value, els('acctPassword').value, deviceNameFrom(navigator.userAgent));
    if (r.ok) {
      els('acctPassword').value = ''; // not kept anywhere, not even in the field
      linkCurrentCompanion();
    } else {
      els('acctMsg').textContent = r.message;
    }
  } finally {
    b.disabled = false;
    renderAccount();
  }
}

function onLogout() {
  if (!state.account) return;
  state.account.logout();
  els('acctMsg').textContent = '';
  renderAccount();
}

// bleLinkUp asks the transport, which asks the browser. Not a flag of ours: the link
// drops without warning and a mirrored copy is stale exactly when it matters.
function bleLinkUp() {
  return !!state.transport && state.transport.connected();
}

// noteLinkState says once that the radio work has stopped, and once that it resumed.
// Without it a dropped link reads as a log that simply goes quiet — which is the same
// thing as an app that has crashed, an area with no traffic, or a feature turned off.
function noteLinkState(linkUp) {
  const edge = linkTransition(state.linkQuiet, linkUp);
  if (!edge) return;
  state.linkQuiet = !linkUp;
  state.linkDownAt = linkUp ? null : Date.now();
  if (edge === 'down') dbg('companion link down — discover, RF sampling and region asks held until it is back', 'no');
  else dbg('companion link back — discover, RF sampling and region asks resumed', 'ok');
}

// catchUp runs timed jobs whose timer is overdue, from an incoming frame or GPS fix.
// With the screen off the Android WebView stops running timers while frames and fixes
// keep arriving (src/catchup.js has the field log); this keeps uploads, discover,
// region asks, uplink pings and RF samples going while driving with the screen off.
function catchUp() {
  if (!state.connected) return;
  const now = Date.now();
  const plan = catchUpPlan({
    now, lastTickAt: state.lastTickAt, lastDrainAt: state.lastDrainAt, rfDueAt: state.rfDueAt,
    publisherDown: !!state.publisher && !state.publisher.connected(), lastKickAt: state.lastKickAt,
  });
  if (plan.tick) monitorTick();
  if (plan.rf && state.rfTick) {
    if (state.rfTimer) { clearTimeout(state.rfTimer); state.rfTimer = null; }
    state.rfTick();
  }
  if (plan.reconnect) {
    state.lastKickAt = now;
    if (state.publisher.reconnect()) dbg('reopening the CoreScope link from a reception', 'st');
  }
  if (plan.drain) {
    state.lastDrainAt = now;
    drain().then(refreshCounters).catch((e) => dbg('publish error (kept buffered): ' + e.message, 'no'));
  }
}

// --- Per-second monitor tick: drives auto-discover, the SNR-meter decay, and the
// time-relative labels (last-heard / last-upload / rate / discover countdown). Runs only
// while connected.
function monitorTick() {
  const now = Date.now();
  state.lastTickAt = now;
  const linkUp = bleLinkUp();
  noteLinkState(linkUp);
  const dec = discoverDecision(now, state.lastHeardAt, state.lastFireAt, state.paused, linkUp);
  // Not while signing: the sweep answers RESP_CODE_OK, which the sign exchange cannot
  // tell from its own. The sweep fires on the first tick after signing ends.
  if (dec.fire && !state.signing) { fireDiscover(now); renderDiscoverStatus(discoverDecision(now, state.lastHeardAt, state.lastFireAt, state.paused, linkUp)); }
  else renderDiscoverStatus(dec);
  renderLinkChip(now);
  renderBattery(linkUp);
  // Only the radio work waits for the link. The renders below keep running, so the
  // time-relative labels keep counting instead of freezing at the moment of the drop.
  if (linkUp) {
    // The only region-discovery work left on the clock: free a timed-out ask, so the
    // slot is available to the very next repeater heard instead of one tick later. The
    // asking itself happens on receptions (noteRepeaterHeard), never on a timer.
    regionTick(now);
    pingTick(now);
    msgTick();
    batteryTick(now);
    // A session that started without config must be able to heal without a restart:
    // retry once a minute (not per tick) for as long as it is missing.
    if (!getConfig() && (state.lastConfigTryAt == null || now - state.lastConfigTryAt >= 60000)) {
      state.lastConfigTryAt = now;
      retryConfig();
    }
  }
  renderUplinkChip();
  state.snrPeakPct = decayPeak(state.snrPeakPct, state.snrBarPct, 1000);
  renderSnrMeter();
  state.rxTimes = pruneTimestamps(state.rxTimes, now);
  renderStatusStrip();
  renderLastHeard();
}

// --- Home renderers ---
function renderCounters() {
  els('cNodes').textContent = String(state.nodeKeys.length);
  els('cHex').textContent = String(state.hexCells.size);
  els('cRx').textContent = String(state.rxTotal);
  const cfg = getConfig();
  const fullRfLog = featureEnabled(cfg, 'fullRfLog');
  els('cRfLogRow').style.display = fullRfLog ? '' : 'none';
  if (fullRfLog) els('cRfLog').textContent = String(state.rfLogged);
}

function agoText(at, now) {
  if (at == null) return '—';
  const s = Math.max(0, Math.round((now - at) / 1000));
  if (s < 60) return s + 's geleden';
  return Math.floor(s / 60) + 'm geleden';
}

async function renderStatusStrip() {
  const now = Date.now();
  const fix = currentFix();
  els('sGps').textContent = fix ? '✓ ' + Math.round(fix.acc_m) + 'm' : '… no fix';
  state.pendingCount = await state.queue.count(); // also stamped into the exported log header
  els('sPending').textContent = state.pendingCount + ' pending';
  renderAccount(); // the card's "N waiting" follows the same count
  els('sRate').textContent = state.rxTimes.length + ' pkt/min';
  const dot = els('uDot');
  const color = !state.publisher ? '#9aa4b2'
    : state.brokerState === 'connect' ? '#2ecc71'
    : state.brokerState === 'reconnect' ? '#e6a23c'
    : '#e74c3c'; // offline / close / error → red so a dead link is obvious, not idle-grey
  dot.style.background = color;
  els('sUpload').lastChild.textContent = state.lastUploadAt ? 'upload ' + agoText(state.lastUploadAt, now) : 'upload —';
}

function renderLastHeard() {
  if (!state.lastHeard) { els('lastHeardCard').style.display = 'none'; return; }
  els('lastHeardCard').style.display = 'block';
  // Derive the label live so it upgrades from ID → resolved name once names.js
  // returns (the per-second tick re-renders this).
  const { key, at } = state.lastHeard;
  els('lhLine').textContent = nodeLabel(key) + ' — ' + agoText(at, Date.now());
}

// renderRegionsCard shows the last 5 repeaters that answered a region-discovery
// request, most recent first. Hidden entirely until there is at least one answer.
// declaresNothing is a real answer (the repeater flood-allows nothing), rendered
// distinctly from a non-empty list — never left blank as if unknown.
function renderRegionsCard() {
  const rows = regionsRows(state.regions.answers);
  if (!rows.length) { els('regionsCard').style.display = 'none'; return; }
  els('regionsCard').style.display = 'block';
  els('regionsList').innerHTML = rows.map((r) => {
    const label = r.name ? esc(r.name) : '<span class="rk">' + r.target.slice(0, 12) + '…</span>';
    const regionsCls = r.declaresNothing ? 'rgregions none' : 'rgregions';
    // '*' is not a region name — it declares that plain, unscoped floods are
    // forwarded. Shown as a separate marker so it cannot be read as a scope.
    const unscopedTag = r.unscoped ? '<span class="rgunscoped">+ unscoped</span>' : '';
    const regionsText = (r.declaresNothing ? 'declares no regions flood-allowed' : esc(r.regions.join(', '))) + unscopedTag;
    const warn = r.truncated ? '<div class="rgwarn">⚠ truncated — some regions may be missing</div>' : '';
    return '<div class="rgrow"><div class="rgname">' + label + '</div>' +
      '<div class="' + regionsCls + '">' + regionsText + '</div>' + warn + '</div>';
  }).join('');
}

// noteRegionsAnswer records an accepted region-discovery reply for the Home panel
// (renderRegionsCard). Name resolution reuses names.js's session cache — one lookup
// per newly-seen target, not a network call on every render.
function noteRegionsAnswer(target, regions, truncated) {
  const rec = { target, regions, truncated, at: Date.now(), name: undefined };
  state.regions.answers.push(rec);
  if (state.regions.answers.length > REGIONS_ANSWERS_MAX) state.regions.answers.shift();
  resolveName(target).then((nm) => { rec.name = nm || ''; renderRegionsCard(); });
  renderRegionsCard();
}

function renderSnrMeter() {
  els('snrFill').style.width = state.snrBarPct + '%';
  els('snrFill').style.background = snrColor(state.lastHeard ? state.lastHeard.snr : null);
  els('snrPeak').style.left = state.snrPeakPct + '%';
  els('snrVal').textContent = state.lastHeard && state.lastHeard.snr != null ? state.lastHeard.snr.toFixed(1) + ' dB' : '';
}

// noteSnr updates the SNR meter from the latest reception (any packet, even no-GPS).
function noteSnr(snr) {
  state.snrBarPct = snrToPct(snr);
  if (state.snrBarPct > state.snrPeakPct) state.snrPeakPct = state.snrBarPct;
  renderSnrMeter();
}

// --- Settings renderers ---
function renderBroker() {
  const m = { connect: 'connected', reconnect: 'reconnecting…', offline: 'offline', close: 'disconnected', error: 'error' };
  els('brokerStatus').textContent = state.publisher ? (m[state.brokerState] || state.brokerState) : '— not connected —';
}

// onBrokerStatus logs every MQTT lifecycle change to the debug log (previously invisible,
// so a field disconnect couldn't be diagnosed) and flushes the backlog on (re)connect.
function onBrokerStatus(s, arg, id) {
  // Only the CURRENT publisher may move the broker state. An orphaned client keeps its
  // own 4 s reconnect loop running and its failures used to overwrite brokerState, so a
  // healthy link was reported as down and the log filled with errors nobody could
  // attribute — ~18 'Keepalive timeout' lines against a single successful connect,
  // which is impossible for one client. Name each stale publisher once, then ignore it.
  const live = state.publisher ? state.publisher.id : null;
  if (id !== live) {
    if (!state.staleReported.has(id)) {
      state.staleReported.add(id);
      dbg('ignoring MQTT events from retired publisher #' + id + ' (live: ' + (live ?? 'none') + '), first was "' + s + '"', 'no');
    }
    return;
  }
  state.brokerState = s;
  if (s === 'connect') dbg('CoreScope connected (publisher #' + id + ', connack rc=' + ((arg && arg.returnCode) ?? '?') + ', keepalive ' + KEEPALIVE_SECS + 's)', 'ok');
  else if (s === 'reconnect') dbg('CoreScope reconnecting…', 'st');
  else if (s === 'offline') dbg('CoreScope offline (no network?)', 'no');
  else if (s === 'close') { dbg('CoreScope connection closed', 'no'); refreshBrokerToken(); }
  else if (s === 'error') {
    const msg = (arg && arg.message) || String(arg);
    dbg('CoreScope error: ' + msg, 'no');
    // A refused token login looks like any refused login. Name the usual causes once per
    // publisher, so a field log points at config.json rather than at the network.
    const cfg = getConfig();
    if (cfg && cfg.mqttAuth === AUTH_COMPANION_JWT && /not authori[sz]ed|bad user ?name or password/i.test(msg) && state.authHintFor !== id) {
      state.authHintFor = id;
      dbg('the broker refused the companion token: check that its AUTH_EXPECTED_AUDIENCE is the host name of mqttUrl (' + cfg.mqttTokenAudience + '), that it runs ENABLE_CLIENT_TOPICS, and the phone clock', 'no');
    }
  }
  renderBroker();
  renderStatusStrip();
  if (s === 'connect') drain().then(refreshCounters).catch(() => {}); // flush backlog on (re)connect
}

function setButton() {
  const b = els('btnConnect');
  b.textContent = state.connected ? 'Disconnect' : 'Connect companion (BLE)';
  b.classList.toggle('danger', state.connected);
}

// Stepped progress block under the button.
function progressReset() { els('progress').innerHTML = ''; }
function step(msg, cls) {
  const d = document.createElement('div');
  d.textContent = msg;
  if (cls) d.className = cls;
  els('progress').appendChild(d);
  return d;
}

// A hidden page only uses a fresh fix: see src/background.js.
function currentFix() { return usableFix(state.gps.latest(), Date.now(), document.hidden); }

async function processFrame(dv) {
  const f = parseFrame(dv);
  if (!f || f.code !== PUSH_CODE_LOG_RX_DATA) return;
  const rawHex = bytesToHex(f.raw);
  const sig = ' snr=' + f.snr + ' rssi=' + f.rssi;
  if (state.verbose) dbg('0x88 raw=' + rawHex + sig, 'st'); // raw bytes only when verbose-debugging
  const pkt = parsePacket(f.raw);
  if (state.msg.notify && pkt && (pkt.payloadType === PAYLOAD_TYPE_GRP_TXT || pkt.payloadType === PAYLOAD_TYPE_GRP_DATA)) {
    const now = Date.now(), raw = f.raw;
    state.msg.chain = state.msg.chain.then(() => noteChannelRx(raw, now)).catch((e) => dbg('message check failed: ' + e.message, 'no'));
  }
  if (state.ping.window && pkt && pkt.payloadType === PAYLOAD_TYPE_GRP_TXT && pkt.hops.length) {
    notePingEcho(f).catch((e) => dbg('ping echo check failed: ' + e.message, 'no'));
  }
  // An advert's Ed25519 signature is the only proof that the pubkey in it belongs to a
  // node that exists. Gated behind verifyAdverts, a failed check drops the identity and
  // leaves the reception itself in the non-attributed path below, where the measurement
  // is still recorded. Named in the log, because "the advert is missing" and "the advert
  // was forged" are otherwise the same silence.
  const claimed = deriveHeardKey('rx', pkt);
  const hk = await heardKeyAfterVerify(claimed, pkt, featureEnabled(getConfig(), 'verifyAdverts'));
  if (claimed && !hk) dbg('advert ' + claimed.heardKey.slice(0, 8) + '… failed its signature check, identity dropped', 'no');
  if (!hk) {
    // Explain why a frame wasn't attributed. Direct multi-hop packets can't be credited (the
    // transmitter removed itself from the path's front), and 1-byte hops are collision-prone —
    // both are called out. Everything else (tx / no advert) is pure noise, verbose only.
    const lastHop = pkt && pkt.hops.length ? pkt.hops[pkt.hops.length - 1] : null;
    const cfg = getConfig();
    // featureEnabled, not `cfg && cfg.fullRfLog`: with no config loaded this used to
    // read "off" and throw away RF data for the whole session. Collecting queues it
    // for the publish that happens once config arrives.
    const logged = featureEnabled(cfg, 'fullRfLog');
    const suffix = logged ? ', logged' : ', skipped';
    if (lastHop && pkt.hops.length && !isFloodRoute(pkt.routeType)) dbg('direct route — transmitter not in path' + suffix, 'st');
    else if (lastHop && lastHop.length === 2) dbg('1-byte path-hash (' + lastHop + ') — seen' + suffix, 'st');
    else if (state.verbose) dbg('not attributable (tx / no advert)' + suffix + sig, 'no');

    // fullRfLog: the packet is not coverage, so the counters, SNR meter,
    // recently-heard list, beeper and map hexes must not move. The motion/
    // idle-gate state below IS deliberately shared with the coverage path —
    // updateMotion is a pure function of the latest GPS fix and now, the same
    // fix already drives it on every GPS callback, and applying the idle gate
    // here is the point (a stationary phone shouldn't queue RF-log rows either).
    if (!logged) return;
    const rfFix = currentFix();
    let rfCapture = false;
    if (rfFix) {
      const rfDec = captureDecision(state.motion, rfFix, Date.now());
      state.motion = rfDec.motion;
      setPaused(state.motion.paused);
      rfCapture = rfDec.capture;
    }
    const rfRec = buildRfLogRecord({
      hk, fullRfLog: logged, rawHex, snr: f.snr, rssi: f.rssi,
      fix: rfFix, captureAllowed: rfCapture, nowISO: new Date().toISOString(),
    });
    if (!rfRec) return;
    state.rfLogged++;
    await state.queue.add(queued(rfRec));
    renderCounters();
    return;
  }

  // Organic traffic (an overheard forwarder/advert, not our own discover reply) means we're
  // in an active area — back off discover so we don't poll on top of live traffic.
  if (isOrganicHeard(hk)) state.lastHeardAt = Date.now();

  // Region-discovery candidates: only a 0-hop advert (hk.src === 'advert') carries the
  // full pubkey ANON_REQ_TYPE_REGIONS needs to address, and only ADV_TYPE_REPEATER
  // firmware implements the reply (simple_repeater/MyMesh.cpp) — a chat/room/sensor
  // node would just be a request that can never be answered.
  //
  // advertTs is stored ONLY as the answered-key, which makes the policy "ask each
  // repeater once per session". It does NOT signal a config change: Mesh.cpp:418
  // sets it to getCurrentTime() on every advert, so it moves every advert interval
  // (47h in this network) whether or not anything changed. The firmware DOES track
  // a real config-change signal — _prefs.discovery_mod_timestamp, set on `regions
  // save` (CommonCLI.cpp:1037) and filterable via the discover request's optional
  // `since` field (simple_repeater/MyMesh.cpp:791-798) — but asking once per drive
  // is deliberate: it costs ~19 requests against the ~180 the discover sweep already
  // sends, and it keeps every stored list demonstrably current instead of assumed.
  const regionsCfg = getConfig();
  if (asksOn(regionsCfg) && hk.src === 'advert' && pkt.advertType === ADV_TYPE_REPEATER && pkt.advertTs != null) {
    noteRepeaterHeard(hk.heardKey, f.snr, f.rssi);
  }
  // Discover responses are the common case (47h advert intervals mean real adverts are
  // rare) but carry only an 8-byte pubkey prefix in practice — resolve to the full
  // 32-byte pubkey ANON_REQ_TYPE_REGIONS must address before keying the candidate map,
  // so the same repeater never appears twice under two different keys. advertTs is
  // stored null: the due rule (answered.get(pubkey) !== advertTs, see dueDelayMs)
  // then asks it once per session and re-asks automatically if a real advert with a
  // timestamp later arrives. Async and non-blocking — a failed resolve just adds nothing.
  if (asksOn(regionsCfg) && hk.src === 'discover' && pkt.discoverType === ADV_TYPE_REPEATER) {
    resolvePubkey(hk.heardKey).then((pk) => {
      if (!pk) return;
      noteRepeaterHeard(pk, f.snr, f.rssi);
    });
  }

  // Forwarders as candidates. A 'rxlog' attribution only happens on a FLOOD route,
  // where path[last] IS the node that transmitted to us (see deriveHeardKey) — one
  // radio hop away, which is exactly the direct-neighbour relation a regions request
  // needs. The hop carries only a 2-4 byte prefix of that node's pubkey (the app asks
  // the companion for 2-byte mode on connect), so it has to be resolved first, the
  // same way the discover path above already does; a prefix is not addressable.
  //
  // Node type is unknown here — a path hash carries none. That is acceptable rather
  // than ignored: a node only appears in a path because it RETRANSMITTED the packet,
  // and companions and sensors do not forward, so this population is repeaters (and
  // possibly room servers, which forward but do not answer ANON_REQ_TYPE_REGIONS).
  // A non-answerer costs one ask and is then held off by the existing 5/15/30-minute
  // backoff, the same as a repeater that stays silent.
  //
  // This fills a real gap: isOrganicHeard backs the discover sweep off for 15s after
  // any organic reception, so in busy areas — where forwarder traffic is densest —
  // the sweep is suppressed and yields the FEWEST discover-sourced candidates exactly
  // where there is the most to hear.
  if (asksOn(regionsCfg) && hk.src === 'rxlog') {
    resolvePubkey(hk.heardKey).then((pk) => {
      state.pathResolve.set(hk.heardKey, !!pk);
      if (!pk) return;
      noteRepeaterHeard(pk, f.snr, f.rssi);
    });
  }

  noteHeard(hk.heardKey, hk.heardKeyLen, f.snr, f.rssi, hk.src); // show in the list even without a GPS fix
  if (hk.src === 'advert' || hk.src === 'discover' || hk.src === 'rxlog') state.ping.heard.set(hk.heardKey.toLowerCase(), Date.now());
  state.rxTotal++;
  state.rxTimes.push(Date.now());
  addNodeKey(state.nodeKeys, hk.heardKey);
  state.lastHeard = { key: hk.heardKey, snr: f.snr, at: Date.now() };
  noteSnr(f.snr); // sets bar/peak + colour from the now-current lastHeard
  renderCounters();
  renderLastHeard();

  const fix = currentFix();
  if (!fix) {
    const stale = !!state.gps.latest();
    if (stale && state.bgSpell) state.bgSpell.skipped++;
    dbg('heard ' + hk.heardKey + ' (' + hk.src + ')' + sig
      + (stale ? ' — GPS fix too old while in the background, not queued' : ' — no GPS, not queued'), 'no');
    return;
  }
  // Wake-on-packet (issue #9): a heard packet advances the idle gate too, so movement
  // resumes capture even when the GPS callback cadence stalled while backgrounded /
  // screen-off. A packet from a moved position unpauses; one still at the parked
  // anchor stays paused.
  const dec = captureDecision(state.motion, fix, Date.now());
  state.motion = dec.motion;
  setPaused(state.motion.paused);
  if (!dec.capture) { dbg('heard ' + hk.heardKey + ' (' + hk.src + ')' + sig + ' — stationary, not queued', 'no'); return; }
  dbg('heard ' + hk.heardKey + ' (' + hk.heardKeyLen + 'B, ' + hk.src + ')' + sig, 'ok');
  state.hexCells.add(hexCellAt(fix.lat, fix.lon, HEX_COUNT_RES));
  renderCounters();
  const rec = { rx_at: new Date().toISOString(), raw: rawHex, snr: f.snr, rssi: f.rssi, lat: fix.lat, lon: fix.lon, acc_m: fix.acc_m };
  await state.queue.add(queued(rec));
  if (state.bgSpell) state.bgSpell.saved++;
  if (state.soundEnabled && state.beeper) state.beeper.beep(); // audio cue per mapped node (#7)
  if (state.localMap) state.localMap.addPoint(fix.lat, fix.lon, f.snr); // live hex on the map
  refreshCounters();
}

// nodeLabel returns the resolved name for a heard key if known, else the key itself.
function nodeLabel(key) {
  const e = state.recent.find((x) => sameNode(x.key, key));
  return e && e.name ? e.name : key;
}

async function refreshCounters() {
  renderCounters();
  renderStatusStrip();
}

// drain publishes as much of the buffered queue as the link allows, once. The loop and
// its commit rules live in src/drain.js (tested there); this is only the wiring.
//
// It used to collect every published id and call queue.remove ONCE after the loop, so a
// single rejecting publish threw the progress away — and since publishes are sequential,
// a 59-record backlog needs ~5 s of continuous link at 86 ms round-trip and ~18 s at
// 300 ms. On a mobile link that stayed up about a second at a time, that design could
// never commit anything at all.
// Serialised: drainLoop, the broker 'connect' event, the 'online' event and the Push
// button all call this, and two overlapping passes each take their own queue snapshot
// and publish the SAME rows. Seen in the field as 'published 59 record(s)' followed one
// second later by 'published 49 record(s)' for a 59-record queue — 49 duplicate rows
// delivered to the ingestor. A caller arriving mid-pass now joins the running one.
const drain = serialiseDrain(async () => {
  const r = await drainOnce({
    queue: state.queue,
    publisher: state.publisher,
    pubkey: state.companionPubkey,
    name: state.companionName,
    failures: state.pubFailures,
    log: dbg,
    // Only when CoreScope requires linked companions (src/account.js shouldHold).
    // Off — the default — publishing never looks at the account.
    hold: (pk) => !!state.account && state.account.shouldHold(pk),
  });
  // A pass stopped by the broker link says nothing about the hold either way.
  if (r.stopped !== 'link') {
    state.lastDrainHeld = r.stopped === 'held';
    if (state.lastDrainHeld !== state.holdLogged) {
      state.holdLogged = state.lastDrainHeld;
      dbg(state.lastDrainHeld
        ? 'uploads held — this CoreScope only accepts data from companions linked to an account; the queue keeps everything until this one is linked'
        : 'uploads released — this companion is linked', state.lastDrainHeld ? 'no' : 'ok');
      renderAccount();
    }
    if (r.waiting !== state.waitingLogged) {
      state.waitingLogged = r.waiting;
      if (r.waiting) dbg(r.waiting + ' queued record(s) belong to another companion, kept until that one is connected again', 'no');
    }
  }
  if (r.committed) {
    state.lastUploadAt = Date.now();
    dbg('published ' + r.committed + ' record(s)' + (r.stopped === 'link' ? ' before the link dropped — rest kept' : ''), 'ok');
  }
  return r.committed;
});

// drainLoop runs forever every 5 s. A publish to a dead socket never acks, but
// publisher.publish now times out (rejecting), and rescheduling lives in `finally`, so a
// stalled send can never kill the loop (the +60-pending-on-WiFi bug).
async function drainLoop() {
  state.lastDrainAt = Date.now();
  try {
    await drain();
    refreshCounters();
  } catch (e) {
    dbg('publish error (kept buffered): ' + e.message, 'no');
  } finally {
    setTimeout(drainLoop, 5000);
  }
}

// pushNow is the Settings button: the manual recovery path for a client sitting on a
// backlog. It reports queue depth SEPARATELY from link health and picks the repair
// that matches the actual fault (pushOutcome in src/uplink.js decides both).
//
// What it replaces: a single 'nothing pending / not connected' line that could not
// tell a healthy empty queue from a dead uplink holding hundreds of records — and a
// reconnect branch guarded on `state.publisher && !connected()`, which SKIPPED the
// one case that most needed recovery: no publisher at all (null), where it then
// reported "nothing pending" no matter how deep the queue was.
async function pushNow() {
  const b = els('btnPush');
  b.disabled = true;
  try {
    const pending = await state.queue.count();
    const uplink = currentUplink();
    const published = uplink === 'ok' ? await drain() : 0;
    const outcome = pushOutcome({ uplink, pending, published, held: state.lastDrainHeld });
    dbg(outcome.message, outcome.level);
    if (outcome.reloadConfig) {
      if (await retryConfig()) await drain(); // config arrived — flush immediately
    } else if (outcome.reconnect) {
      if (state.publisher) {
        // drain fires on the 'connect' event
        if (!state.publisher.reconnect()) dbg('a connection attempt is already under way — not starting a second one', 'st');
      } else if (state.connected) await startPublisher();
    }
  } catch (e) {
    dbg('push failed (kept buffered): ' + e.message, 'no');
  } finally {
    b.disabled = false;
    refreshCounters();
    renderUplinkChip();
  }
}

async function connectAll() {
  els('btnConnect').disabled = true;
  progressReset();
  els('companionInfo').textContent = '— not connected —';
  els('hashinfo').textContent = '';
  log('');
  const s1 = step('① Connecting to companion…', 'pending');
  try {
    state.transport = createTransport();
    state.transport.onFrame(processFrame);
    state.transport.onFrame(onMsgWaitingFrame);
    state.transport.onFrame(onRegionsFrame); // no-op unless a region request is in flight
    state.transport.onFrame(onBatteryFrame);
    state.transport.onFrame(() => catchUp());
    state.transport.onStatus((s) => {
      state.bleEpoch++;
      dbg('BLE: ' + s);
      if (state.connected) log(s === 'connected' ? 'capturing' : 'BLE ' + s + '…');
      if (s === 'connected') linkCurrentCompanion(); // a link that dropped mid-sign retries here
    });
    await state.transport.connect();
    s1.textContent = '① Companion connected ✓';
    s1.className = '';

    const s2 = step('② Reading companion ID…', 'pending');
    const info = await requestSelfInfo(state.transport);
    state.companionPubkey = info.pubkey.toLowerCase();
    state.companionName = info.name || ''; // sent as "origin" so the server can name this observer
    s2.textContent = '② Companion: ' + (info.name || '(unnamed)') + ' ✓';
    s2.className = '';
    els('companionInfo').textContent = (info.name ? info.name + ' · ' : '') + state.companionPubkey.slice(0, 20) + '…';
    dbg('SELF_INFO → ' + (info.name || '(unnamed)') + ' ' + state.companionPubkey);
    if (state.account) state.account.newConnection(); // a new connect may try again what the last one gave up on
    await maybeReplayPendingRestore(); // fix up any contact left zero-hop by a crash/BLE-drop last session, before anything else touches it

    // Ensure the companion adverts with 2-byte path hashes — 1-byte mode produces
    // collision-prone IDs that our capture rule rejects, so the contribution is useless.
    // state.regions.supported resets to false BEFORE the query: if requestDeviceInfo
    // throws below, a stale `true` from an earlier connection (e.g. a prior device,
    // or a prior successful connect this session) must never carry over — an
    // unverified device would otherwise spend this feature's one airtime budget on
    // firmware that silently ignores the request, indistinguishable from being out
    // of range.
    state.regions.supported = false;
    try {
      const di = await requestDeviceInfo(state.transport);
      if (di.pathHashMode === 0 || di.pathHashMode == null) {
        await setPathHashMode(state.transport, 1);
        els('hashinfo').textContent = '⚙️ Set companion to 2-byte path-hash mode';
        dbg('path-hash mode was ' + di.pathHashMode + ' → set to 1 (2-byte)');
      } else {
        els('hashinfo').textContent = 'Path-hash mode: ' + (di.pathHashMode + 1) + '-byte ✓';
        dbg('path-hash mode already ' + di.pathHashMode + ' (' + (di.pathHashMode + 1) + '-byte)');
      }
      // Region discovery needs FIRMWARE_VER_CODE >= 13 to address a repeater that
      // isn't already a saved contact (CMD_SEND_ANON_REQ, companion_radio/MyMesh.cpp).
      // di.fwVer IS that byte (RESP_CODE_DEVICE_INFO offset 1). Off by default in
      // config; when on but the firmware is too old, leave it off and say why —
      // no silent failure. Both branches write the Settings line: reconnecting to a
      // v13+ device after a v12 one must not leave a stale "off — firmware v12" on
      // screen while the feature is actually live.
      state.fwVer = di.fwVer;
      state.regions.supported = di.fwVer >= REGION_DISCOVERY_MIN_FW;
      state.ping.maxChannels = di.maxChannels;
    } catch (e) {
      // requestDeviceInfo threw or timed out — supported stays false and fwVer stays
      // null, and applyConfigToSettings/noteRegionInert below both report that as the
      // reason rather than leaving an enabled-looking feature that never transmits.
      dbg('hash-mode check skipped: ' + e.message);
    }
    // One writer for the Settings line and one for the log, both fed by the same
    // pure regionInertReason — the two former writers could disagree.
    applyConfigToSettings();
    noteRegionInert();

    // The native GPS starts asynchronously (permission prompt, foreground service);
    // its failure is logged, as the browser's is not reported either beyond no fix.
    const gpsStarted = state.gps.start((fix) => {
      if (state.localMap) state.localMap.setPosition(fix.lat, fix.lon);
      state.motion = updateMotion(state.motion, fix, Date.now());
      setPaused(state.motion.paused);
      catchUp();
    });
    if (gpsStarted && gpsStarted.catch) gpsStarted.catch((e) => dbg('GPS: ' + e.message, 'no'));

    const s3 = step('③ Connecting to CoreScope…', 'pending');
    // One more attempt at the fetch whose single startup failure used to sink the
    // entire session. Connecting is a deliberate user action with the radio up, so
    // it is the best moment to retry.
    await retryConfig();
    const uploading = await startPublisher();
    if (uploading) {
      s3.textContent = '③ CoreScope connected ✓';
      s3.className = '';
    } else {
      s3.textContent = '③ NOT uploading — ' + (state.uploadBlocked || 'config.json not loaded; needs internet once (retrying)');
      s3.className = 'err';
    }

    // Never claim an uplink we do not have. This line read "✅ All connected —
    // capturing" through an entire session that published nothing at all.
    if (uploading) step('✅ All connected — capturing');
    else step('⚠️ Capturing + buffering — NOT uploading', 'err');
    state.connected = true;
    setButton();
    state.lastFireAt = 0; // fire a discover sweep immediately on the first tick
    state.tick = setInterval(monitorTick, 1000);
    startRfSampler();
    renderUplinkChip();
    log('capturing as ' + (info.name || state.companionPubkey.slice(0, 12)));
    switchView('home'); // connected → jump to the live monitor
    // Last, so the sign exchange starts after setup's own commands (device query,
    // path-hash mode) have been answered.
    linkCurrentCompanion();

  } catch (e) {
    step('✗ ' + e.message, 'err');
    dbg('connect failed: ' + e.message, 'no');
    log('connect failed: ' + e.message);
    await disconnectAll(true);
  }
  els('btnConnect').disabled = false;
  refreshCounters();
}

// RF environment sampler. Three local BLE queries per tick — nothing goes on
// the air. Whole-sample-or-nothing: a tick that does not collect all three
// responses within RF_TIMEOUT_MS is discarded, because a partial sample would
// skew whichever delta chain it landed in on the server.
const RF_TIMEOUT_MS = 2000;

function renderRfSampler() {
  if (!state.lastRfSample) return;
  els('rfSamplerInfo').textContent = 'RF: ' + state.lastRfSample.noise_floor + ' dBm · RX air ' + state.lastRfSample.rx_air_secs + ' s';
}

function startRfSampler() {
  const cfg = getConfig();
  if (!featureEnabled(cfg, 'rfSampler')) return;

  // Generation guard: a tick awaits state.queue.add(sample) mid-cycle. If
  // disconnectAll() → stopRfSampler() → startRfSampler() (reconnect) all happen
  // during that await, the stale tick would otherwise resume, overwrite the new
  // session's state.rfTimer with its own reschedule, and run a second concurrent
  // tick loop against this closure's now-orphaned `pending` map. Each session
  // bumps state.rfGen; a tick only reschedules itself if its captured
  // generation is still current.
  state.rfGen += 1;
  const myGen = state.rfGen;

  const pending = new Map(); // subType -> resolve
  state.transport.onFrame((dvFrame) => {
    const bytes = new Uint8Array(dvFrame.buffer, dvFrame.byteOffset, dvFrame.byteLength);
    const s = parseStats(bytes);
    if (!s) return;
    const resolve = pending.get(s.subType);
    if (resolve) { pending.delete(s.subType); resolve(s); }
  });

  const ask = (subType) => new Promise((resolve) => {
    const timer = setTimeout(() => { pending.delete(subType); resolve(null); }, RF_TIMEOUT_MS);
    pending.set(subType, (v) => { clearTimeout(timer); resolve(v); });
    state.transport.send(buildStatsRequest(subType)).catch(() => {
      clearTimeout(timer);
      pending.delete(subType);
      resolve(null);
    });
  });

  const tick = async () => {
    state.rfDueAt = null; // running now; catch-up must not start a second one
    if (!state.transport || !state.companionPubkey) return;
    // A sample taken over a dead link is three writes that throw and one
    // "rf sample incomplete — discarded" line. Reschedule and wait for the link.
    if (!bleLinkUp() || state.signing) {
      if (state.rfGen !== myGen) return;
      scheduleRf(tick);
      return;
    }
    const fix = currentFix();
    const paused = state.motion ? state.motion.paused : false;
    if (fix && rfSampleDue({ now: Date.now(), last: state.rfLastAt, fix, paused })) {
      state.rfLastAt = { at: Date.now(), lat: fix.lat, lon: fix.lon };
      const core = await ask(STATS_CORE);
      const radio = await ask(STATS_RADIO);
      const packets = await ask(STATS_PACKETS);
      const sample = mergeSample(core, radio, packets, fix, new Date().toISOString(), paused);
      if (sample) {
        await state.queue.add(queued(sample));
        state.lastRfSample = sample; // Settings diagnostics line
        renderRfSampler();
        dbg('rf sample noise=' + sample.noise_floor + 'dBm rx_air=' + sample.rx_air_secs + 's', 'st');
      } else {
        dbg('rf sample incomplete — discarded', 'no');
      }
    }
    if (state.rfGen !== myGen) return; // superseded by a disconnect/reconnect during the await above
    scheduleRf(tick);
  };

  scheduleRf(tick);
}

// scheduleRf arms the next RF sample and records when it is due, so catchUp can run it
// from a frame when the WebView has frozen the timer.
function scheduleRf(tick) {
  const delay = nextSampleDelay(state.motion ? state.motion.paused : false);
  state.rfTick = tick;
  state.rfDueAt = Date.now() + delay;
  state.rfTimer = setTimeout(tick, delay);
}

function stopRfSampler() {
  state.rfGen += 1; // invalidate any tick currently mid-await so it will not reschedule itself
  if (state.rfTimer) { clearTimeout(state.rfTimer); state.rfTimer = null; }
  state.rfDueAt = null;
  state.rfTick = null;
}

async function disconnectAll(keepProgress) {
  state.connected = false;
  // Before anything else, and before the await on the BLE disconnect below: a signature
  // that still arrives must not build a publisher.
  tokenFlight.cancel();
  publisherFlight.cancel();
  state.msg.wait = createMsgWait(); // the count was this connection's; the MeshCore app takes over
  state.msg.channels = [];
  state.msg.channelsTried = false;
  renderMsgChip();
  state.batt = { mv: null, askedAt: null }; // the next companion may be another board
  renderBattery(false);
  state.motion = null;
  state.paused = false;
  renderPauseChip();
  clearInterval(state.tick); state.tick = null;
  state.linkDownAt = null; state.linkQuiet = false; // a link the user closed is not a link that dropped
  renderLinkChip(Date.now());
  stopRfSampler();
  // Outstanding requests die with the transport: no reply can arrive on a link that is
  // gone, and a tag from this session must never match one from the next.
  state.regions.outstanding.clear();
  state.names.outstanding.clear();
  Object.assign(state.ping, { setupTried: false, ready: false, running: false, window: null, maxChannels: null, status: '', companionDefault: null });
  state.ping.heard.clear();
  state.regions.queue.length = 0;
  // A contact left zero-hop here is exactly what the localStorage crash-safety record
  // covers — leave it in place (do NOT restore over a transport that's gone, and do NOT
  // clear the record) so maybeReplayPendingRestore fixes it on the next connect.
  if (state.regions.overridePending) { clearTimeout(state.regions.overridePending.timer); state.regions.overridePending = null; }
  els('discStatus').textContent = '';
  if (state.wakeLock) state.wakeLock.disable(); // let the screen sleep again
  if (state.publisher) { state.publisher.end(); state.publisher = null; }
  // The next connect may bring a companion with other firmware, so ask it again. The
  // last token stays: it names its companion, and tokenFresh re-uses it only for that one.
  clearTimeout(state.brokerRetryTimer); state.brokerRetryTimer = null;
  state.brokerTokenUnsupported = null;
  state.uploadBlocked = '';
  state.brokerState = 'offline';
  renderBroker();
  try { state.gps.stop(); } catch (e) {}
  if (state.transport) { try { await state.transport.disconnect(); } catch (e) {} state.transport = null; }
  els('companionInfo').textContent = '— not connected —';
  els('hashinfo').textContent = '';
  if (!keepProgress) { progressReset(); log('disconnected.'); }
  setButton();
}

window.addEventListener('DOMContentLoaded', async () => {
  els('appver').textContent = 'v' + VERSION;
  // First line of every session names the build. The exported log also carries it in
  // a header (buildLogHeader) because this line rolls out of the 2000-line buffer
  // within minutes — two field logs arrived with no way to tell which version wrote
  // them, which sent a diagnosis down the wrong path entirely.
  dbg('CoreDrive RX v' + VERSION + ' started', 'st');
  const deployment = isNativeApp() ? setupDeployment() : null;
  if (deployment === '') switchView('settings');
  if (deployment) dbg('deployment: ' + deployment, 'st');
  if (isNativeApp()) checkForUpdate(deployment); // not awaited
  try {
    await loadConfig();
    applyConfigToSettings();
    initAccount(); // not awaited: discovery has its own 5 s timeout and must not delay startup
  } catch (e) {
    // Loud on THREE surfaces. This failure previously wrote one line to els('status'),
    // which connectAll then cleared with log('') — so the most consequential startup
    // fault in the app was invisible in the very log people share to report it.
    dbg('config.json failed to load: ' + e.message, 'no');
    if (deployment === '') {
      log('Choose your deployment under Settings to start uploading. Capture and buffering already work.');
      applyConfigToSettings();
    } else {
      // config.json is deliberately never served from the offline cache, so starting
      // the app needs a live connection ONCE. Say that here rather than leaving the
      // user to infer it: capture and buffering are unaffected, only uploading waits.
      dbg('the app needs an internet connection at startup to fetch config.json — capture and buffering still work, uploading waits; retrying every minute and as soon as the network returns', 'no');
      log('Config error: ' + e.message + ' — needs internet to load settings; retrying automatically.');
      applyConfigToSettings();
    }
  }
  renderUplinkChip();
  setButton();
  state.wakeLock = createWakeLock();
  // Audio cue (#7): default off, but remember the choice across app starts.
  state.beeper = createBeeper();
  state.soundEnabled = localStorage.getItem('coredrive.sound') === '1';
  els('chkSound').checked = state.soundEnabled;
  state.msg.notify = localStorage.getItem('coredrive.msgNotify') === '1';
  state.msg.sound = localStorage.getItem('coredrive.msgSound') === '1';
  els('chkMsg').checked = state.msg.notify;
  els('chkMsgSound').checked = state.msg.sound;
  els('chkMsgSound').disabled = !state.msg.notify;
  // Web Bluetooth missing (e.g. iOS Safari) — point the user to a supported browser.
  if (!navigator.bluetooth && !isNativeApp()) els('btnotice').style.display = 'block';
  const startConnect = () => {
    state.wakeLock.enable(); // acquire in the user gesture (iOS needs it for video.play())
    if (state.soundEnabled || state.msg.sound) state.beeper.ensure(); // unlock audio in the same gesture
    connectAll();
  };
  if (isNativeApp()) {
    els('btnStopClose').style.display = 'block';
    els('btnStopClose').addEventListener('click', () => {
      stopAndClose({
        connected: state.connected,
        confirm: (text) => window.confirm(text),
        disconnect: () => { dbg('Stop & close pressed', 'st'); return disconnectAll(); },
        exitApp: exitNativeApp,
      }).catch((e) => dbg('Stop & close failed: ' + e.message, 'no'));
    });
  }
  els('btnConnect').addEventListener('click', () => {
    if (state.connected) { dbg('Disconnect pressed: capture stopped', 'st'); disconnectAll(); return; }
    if (needsBatteryTip(localStorage, isNativeApp())) { els('batteryTip').showModal(); return; }
    startConnect();
  });
  els('btnBatteryTipOk').addEventListener('click', () => {
    markBatteryTipSeen(localStorage);
    els('batteryTip').close();
    startConnect();
  });
  els('btnClear').addEventListener('click', () => { els('log').textContent = ''; });
  els('chkVerbose').addEventListener('change', (e) => { state.verbose = e.target.checked; });
  els('chkSound').addEventListener('change', (e) => {
    state.soundEnabled = e.target.checked;
    localStorage.setItem('coredrive.sound', state.soundEnabled ? '1' : '0');
    if (state.soundEnabled) state.beeper.ensure(); // unlock + confirm audio in this gesture
  });
  els('chkMsg').addEventListener('change', (e) => {
    state.msg.notify = e.target.checked;
    localStorage.setItem('coredrive.msgNotify', state.msg.notify ? '1' : '0');
    els('chkMsgSound').disabled = !state.msg.notify;
    renderMsgChip();
  });
  els('chkMsgSound').addEventListener('change', (e) => {
    state.msg.sound = e.target.checked;
    localStorage.setItem('coredrive.msgSound', state.msg.sound ? '1' : '0');
    if (state.msg.sound) { state.beeper.ensure(); chime(); } // unlock audio + let them hear it
  });
  els('msgchip').addEventListener('click', () => { clearCount(state.msg.wait); renderMsgChip(); });
  els('btnPush').addEventListener('click', pushNow);
  els('btnLogin').addEventListener('click', onLogin);
  els('acctPassword').addEventListener('keydown', (e) => { if (e.key === 'Enter') onLogin(); });
  els('btnLogout').addEventListener('click', onLogout);
  els('btnLinkRetry').addEventListener('click', () => linkCurrentCompanion(true));
  els('btnShareLog').addEventListener('click', async () => {
    const lines = Array.from(els('log').childNodes).map((n) => n.textContent);
    // Built HERE, at share time, so it can never roll out of the ring buffer the way
    // a logged startup line does. It carries everything a reader of a shared log
    // needs and previously had to guess: app version, the EFFECTIVE config flags
    // (which is how a stale cached config becomes visible), firmware version, whether
    // region discovery can transmit at all, uplink state and queue depth.
    const header = buildLogHeader({
      version: VERSION,
      nowISO: new Date().toISOString(),
      config: getConfig(),
      fwVer: state.fwVer,
      regionsSupported: state.regions.supported,
      companionName: state.companionName,
      companionPubkey: state.companionPubkey,
      uplink: currentUplink(),
      pending: state.pendingCount,
      pathResolve: {
        attempted: state.pathResolve.size,
        resolved: Array.from(state.pathResolve.values()).filter(Boolean).length,
      },
      asks: {
        heard: state.regions.heard, seen: state.regions.targets.size,
        asks: state.regions.asks, replies: state.regions.replies,
        answered: state.regions.answered.size, queue: state.regions.queue.length,
        outstanding: state.regions.outstanding.size, flooded: state.regions.flooded, refused: state.regions.refused,
        unmatched: state.regions.unmatched, dropped: state.regions.dropped,
        capped: state.regions.capped, bonus: state.regions.bonus,
        sigAnswered: state.regions.sigAnswered, sigSilent: state.regions.sigSilent,
      },
      ping: { status: state.ping.status, sent: state.ping.sent, echoed: state.ping.echoed, failed: state.ping.failed },
      names: {
        wanted: state.names.wanted.size, named: state.names.named.size,
        asks: state.names.asks, replies: state.names.replies,
        dropped: state.names.dropped, flooded: state.names.flooded,
      },
      lineCount: lines.length,
      lineCap: LOG_LINE_CAP,
    });
    const text = header + (lines.join('\n') || '(empty log)');
    try { await shareLog(text, isNativeApp() ? nativeShareFile : null); } catch (e) { dbg('share failed: ' + e.message, 'no'); }
  });
  els('btnPingNow').addEventListener('click', pingNow);
  els('btnDbg').addEventListener('click', () => {
    const logEl = els('log');
    const show = logEl.style.display === 'none';
    logEl.style.display = show ? 'block' : 'none';
    els('btnDbg').textContent = show ? 'Hide debug log' : 'Show debug log';
  });
  renderRecent();
  renderCounters();
  renderStatusStrip();
  renderBroker();
  drainLoop();
  state.localMap = createLocalMap('liveMap');
  els('tabHome').addEventListener('click', () => switchView('home'));
  els('tabMap').addEventListener('click', () => switchView('map'));
  els('tabSettings').addEventListener('click', () => switchView('settings'));
  switchView(state.connected ? 'home' : 'settings'); // land on Settings (where Connect lives) until connected
  // Network came back (e.g. cellular→WiFi handoff, or the radio finally up after a
  // cold start in a garage). Retry the config FIRST: this is the moment the fetch
  // that failed at startup can finally succeed, and draining before it is pointless
  // — with no config there is no publisher to drain into.
  // Screen off/on in the log, so a field log shows what ran while the screen was off.
  document.addEventListener('visibilitychange', () => {
    dbg(document.hidden ? 'app hidden (screen off or in the background)' : 'app visible again', 'st');
    if (document.hidden) { state.bgSpell = state.connected ? startSpell(Date.now()) : null; return; }
    const s = endSpell(state.bgSpell, Date.now());
    state.bgSpell = null;
    if (!s) return;
    dbg('background ' + Math.round(s.ms / 1000) + 's: ' + s.saved + ' saved, ' + s.skipped + ' not saved (GPS fix too old)', s.skipped ? 'no' : 'st');
    els('bgchip').textContent = spellText(s);
    els('bgchip').style.display = 'block';
  });
  els('bgchip').addEventListener('click', () => { els('bgchip').style.display = 'none'; });
  // The Android app keeps the page visible so it runs with the screen off (android
  // AlwaysVisibleWebView); MainActivity reports the real state. An 'app hidden' line
  // between these two means the page was hidden after all.
  document.addEventListener('appHidden', () => dbg('screen off or app in the background, capture goes on', 'st'));
  document.addEventListener('appVisible', () => dbg('app on screen again', 'st'));
  window.addEventListener('online', () => {
    retryConfig().finally(() => { drain().then(refreshCounters).catch(() => {}); });
    // A start without network never got an answer from CoreScope: ask once more now.
    // Otherwise only a link that was waiting on the network needs another go.
    if (state.account && !state.account.discovered) discoverAccount();
    else linkCurrentCompanion();
  });
  // The native app ships its files inside the APK; a service worker there would only
  // pin an old copy over the one the app update installed.
  if ('serviceWorker' in navigator && !isNativeApp()) {
    navigator.serviceWorker.register('/sw.js').catch(() => {});
  }
});
