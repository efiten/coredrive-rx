# coredrive-rx

Mobile RX-coverage capture for [CoreScope](https://github.com/Kpa-clawbot/CoreScope). A mobile PWA
that connects over BLE to a MeshCore **companion** radio, captures which nodes it hears (SNR/RSSI),
tags each reception with the phone's GPS, and publishes to MQTT so a CoreScope ingestor stores it in
`client_receptions` and renders per-node hex coverage on the Reach page.

**Using the app?** Read the [user guide](docs/user-guide.md). The rest of this README is for
people hosting it.

## Supported browsers

The app needs **Web Bluetooth**, which not every browser has:

- **Android:** Chrome.
- **iOS / iPadOS:** the **[Bluefy](https://apps.apple.com/app/bluefy-web-ble-browser/id1492822055)**
  browser — Safari (and every other normal iOS browser) has **no Web Bluetooth**, so the app cannot
  connect there. Opening the app in plain iOS Safari shows an in-app notice pointing to Bluefy.
- **Desktop (for testing):** Chrome or Edge.

The screen is kept awake while capturing (native Screen Wake Lock where available, with a video
fallback for Bluefy), so the phone won't dim/lock mid-drive.

## How it works

```
companion ──BLE 0x88 (snr+rssi+raw)──▶ frames.js ──▶ meshpacket.js (path[last] / advert pubkey)
                                                          │
phone GPS (gps.js) ───────────────────────────────────────┤
                                                          ▼
                                          queue.js (IndexedDB, offline) ──▶ publisher.js (MQTT/WSS)
                                                          │
                                          meshcore/client/{PUBLIC_KEY}/packets ──▶ CoreScope ingestor
```

- **Capture source:** the companion's `PUSH_CODE_LOG_RX_DATA` (0x88) frame — emitted for every
  received packet on stock firmware, carrying SNR + RSSI + the raw packet.
- **Direct-only rule:** records only `path[last]` (last forwarder, FLOOD routes) or a 0-hop advert's
  full pubkey. Upstream hops are discarded.
- **Auto-discover:** a zero-hop node-discover request is sent automatically while connected so nodes
  in direct range reply with their ID. It backs off for 15 s whenever organic traffic is overheard
  (no point polling a busy channel) and is suspended while stationary.
- **GPS:** the phone's (`navigator.geolocation`), not the companion's.
- **Trust:** the companion pubkey is the identity; the EMQX ACL binds each client to its own topic.

## Screens

- **🏠 Home** — a live monitor: session counters (distinct nodes / hex cells covered / total
  receptions), a status strip (GPS accuracy, pending uploads, upload health + last-upload age,
  capture rate), the last reception's SNR on a peak-hold meter, and the recently-heard list.
- **🗺️ Map** — live per-cell coverage for this session.
- **⚙️ Settings** — the **Connect/Disconnect** button (with connection progress), CoreScope broker
  status + a **Push pending now** button, the **CoreScope account** card (only when CoreScope has
  user management on, see section 7), companion info, and diagnostics (verbose toggle, debug log,
  share/mail the log). The app opens here until a companion is connected, then jumps to Home.

## Self-hosting (for a CoreScope sysop)

You host this app for your own CoreScope environment so your users can contribute RX coverage. There
is **no central server** — you point the app at your own MQTT broker and CoreScope.

### 1. Prerequisites
- A running **CoreScope** deployment with its ingestor.
- An **MQTT broker** reachable over **WSS with a valid TLS certificate** — Web Bluetooth and
  PWA install both require a secure (HTTPS) context. Connect via the hostname (not an IP).
  Either **EMQX** with a shared publish-only account (step 2), or
  **[meshcore-mqtt-broker](https://github.com/Dhovin/meshcore-mqtt-broker)**, where each companion
  logs in with a token it signs itself and no shared password exists (step 2b).

### 2. EMQX: a publish-only account
Create a dedicated account and an ACL so a client can only publish to its own topics:
- **Allow** `publish` to `meshcore/client/${clientid}/#`
- **Deny** everything else (publish `#`, subscribe `#`)
- Enable the WebSocket/TLS listener (default port `8084`, path `/ws`).

The app publishes to five subtopics under that prefix:

| Subtopic | Content | Feature flag |
|---|---|---|
| `/packets` | receptions | always used |
| `/rf` | RF samples | `rfSampler`, on by default |
| `/regions` | region answers | `regionDiscovery` |
| `/names` | names repeaters gave for themselves | `nodeNames` |
| `/uplink` | uplink pings | `uplinkPing` |

> **Allow all of them from the start**, even if you intend to leave a feature off: several
> flags default to on, so a client will try. If you list subtopics one by one instead of
> `/#`, list all five. What a denied publish does
> depends on your EMQX `authorization.deny_action` — with the default `ignore` the message
> is silently dropped and still PUBACKed (the app logs `published N record(s)` while the
> server stores nothing, see the flag warnings below); with `disconnect` the broker **kicks
> the client**, which produces an endless connect→drop→reconnect loop and a queue that never
> drains. Adding the rules up front avoids both.

The app sets `clientId` = the companion's pubkey, so the ACL binds each user to their own topic.

> The shared account cannot prove which companion is publishing: anyone who reads the password
> from `config.json` can connect with any `clientId` and publish under that companion's topic.
> Step 2b closes that.

### 2b. meshcore-mqtt-broker: companion-signed tokens (optional, instead of step 2)
With `"mqttAuth": "companion-jwt"` in `config.json`, the app logs in the way
[meshcore-mqtt-broker](https://github.com/Dhovin/meshcore-mqtt-broker) authenticates MeshCore
publishers: username `v1_<PUBKEY>`, password a short-lived token signed by the **companion's own
Ed25519 key** over BLE (`CMD_SIGN_*`). The private key never leaves the companion, and the broker
checks that the key that signed the token is the one in the topic `meshcore/client/<pubkey>/…`.
`mqttUsername` and `mqttPassword` are not used and can be left out.

Broker side:
- `ENABLE_CLIENT_TOPICS=true`, so it accepts `meshcore/client/*`.
- `AUTH_EXPECTED_AUDIENCE=<the host name of mqttUrl>`. Set it: the app signs every token for that
  host, and only a broker that checks the audience refuses a token signed for another one.
- Optionally `AUTH_MAX_TOKEN_AGE_SECONDS=3600` to refuse tokens that live longer than an hour.
  It applies to every publisher on the broker, observers included, so turn it on only once they
  all sign tokens with an `exp`.

App side:
- The companion signs a fresh token on connect, valid for `mqttTokenTtlSec` (default 3600, at
  least 60, at most 86400). While the broker link is down it signs a new one once half the
  lifetime is gone, so the next reconnect is accepted; a session that stays up is never
  interrupted (the broker checks a token only at connect).
- **Companion firmware must support signing.** On firmware that cannot, the app says so on the
  connect screen and in the debug log, keeps capturing, and holds every reception in the queue.
- The phone's clock sets the token's `iat`/`exp`. A clock behind by more than the lifetime makes
  every token look expired; with `AUTH_MAX_TOKEN_AGE_SECONDS` set, one more than 5 minutes ahead
  is refused too.
- The token is a bearer credential until it expires, so the app refuses a `config.json` whose
  `mqttUrl` is not plain `wss://host[:port][/path]`, or whose `mqttTokenAudience` is another host
  than the one in `mqttUrl`: a deployment cannot collect tokens that are valid at someone else's
  broker.

Example CoreDrive RX `config.json` for this setup (the optional keys of step 5 can be added as
usual; `mqttUsername` and `mqttPassword` are left out):
```json
{
  "mqttUrl": "wss://mqtt.yourdomain.com",
  "mqttAuth": "companion-jwt",
  "mqttTokenAudience": "mqtt.yourdomain.com",
  "mqttTokenTtlSec": 3600,
  "resolveUrl": "https://corescope.yourdomain.com/api/nodes/resolve",
  "corescopeUrl": "https://corescope.yourdomain.com"
}
```

and the matching part of the broker's `docker-compose.yml`:
```yaml
    environment:
      - ENABLE_CLIENT_TOPICS=true
      - AUTH_EXPECTED_AUDIENCE=mqtt.yourdomain.com   # must equal mqttTokenAudience
```

`mqttUrl` is the broker's WebSocket listener (`MQTT_WS_PORT`, 8883 by default) behind your TLS
reverse proxy; use `wss://mqtt.yourdomain.com:8883` if TLS terminates on that port instead. The
broker compares `aud` with `AUTH_EXPECTED_AUDIENCE` as an exact string: a bare host name, no
`wss://`, port or trailing slash. Leaving `mqttTokenAudience` empty uses the host name of `mqttUrl`
in lowercase; set it only if the broker spells its audience with capitals.

### 3. CoreScope server
- Enable the coverage screen via its config flag (see CoreScope docs).
- Ensure the ingestor subscribes to the client topic (`meshcore/#` or `meshcore/client/#`) so
  receptions land in `client_receptions`.

### 4. Get the app and host it
Choose **(A) a prebuilt release** (no Node/npm) or **(B) build from source**:

**(A) Download a release — recommended, no build:**
Grab `coredrive-rx-<version>.zip` from
[Releases](https://github.com/efiten/coredrive-rx/releases) and unzip it into your web root.

**(B) Build from source:**
```bash
npm install
npm run build          # outputs static files to dist/
```
Copy the contents of `dist/` to your web root.

Or **(C) run the container image** and skip to step 5b: it serves the site with the settings
below already in place and writes `config.json` from environment variables.

Either way, serve the files over **HTTPS on a subdomain** (e.g. `rx.yourdomain`). Requirements:
- **SPA fallback:** unknown paths serve `/index.html` (e.g. nginx `try_files $uri /index.html;`).
- **Cache headers:** `index.html`, `sw.js`, the web-app manifest, and **`config.json`** = `no-cache`;
  `/assets/*` = immutable. Without this, a cached `index.html` pins old assets after an update.

### 5. config.json (runtime config — no rebuild to change)
Put a `config.json` in the served directory (next to `index.html`). Start from the example:
```json
{
  "mqttUrl": "wss://broker.yourdomain:8084/ws",
  "mqttUsername": "coredrive-rx",
  "mqttPassword": "<your publish-only EMQX account password>",
  "resolveUrl": "https://corescope.yourdomain/api/nodes/resolve",
  "corescopeUrl": "https://corescope.yourdomain",
  "fullRfLog": true,
  "rfSampler": true,
  "regionDiscovery": true,
  "verifyAdverts": false
}
```
> `mqttPassword` is a **publish-only, ACL-constrained** account — it is shipped to browsers, so treat
> it as shared, not a secret. With `"mqttAuth": "companion-jwt"` (step 2b) there is no password in
> `config.json` at all; `mqttTokenAudience` and `mqttTokenTtlSec` are optional. `resolveUrl` is optional (see CORS below); omit it and the app shows
> heard-key prefixes instead of node names. `fullRfLog` is optional and **defaults to `true` when the key is absent**; when on,
> packets the direct-only rule can't attribute (a DIRECT-route path, or noise) are queued and
> published too, as diagnostic-only rows — never coverage. **This is pure waste unless the CoreScope
> ingestor also has `clientRxObservations.enabled: true`**: with it off, the ingestor decodes and
> discards every one of these packets, writing no row and logging no warning, while `fullRfLog`
> multiplies your normal upload volume. Confirm the ingestor-side flag with your CoreScope sysop
> before turning this on. `rfSampler` is optional and **defaults to `true` when the key is absent**; when on, the app polls the
> companion's own radio counters (noise floor, RX/TX airtime, CRC errors) over local Bluetooth and
> publishes them on `meshcore/client/<pubkey>/rf`. **Enable it only after your broker's ACL permits
> that `/rf` subtopic for this client** — this app negotiates MQTT 3.1.1, whose PUBACK carries no
> reason code, so a publish denied by the ACL is still acknowledged: the app logs `published N
> record(s)` and looks healthy while the server receives zero rows. Confirm the topic is allowed
> (and that the CoreScope ingestor has `clientRfSamples.enabled: true`) with your CoreScope sysop
> before turning this on. `regionDiscovery` is optional and **defaults to `true` when the key is absent from an existing `config.json`** (but never when no config loaded at all — see below); when on, this is the
> **only** part of the app that transmits: once connected it addresses one repeater at a time,
> round-robin, asking for its declared flood-allowed region list roughly every 60 seconds, and
> publishes the answer on `meshcore/client/<pubkey>/regions`. It requires companion firmware **v13+**
> — on older firmware the app logs why and never sends. **Enable it only after your broker's ACL
> permits that `/regions` subtopic for this client**, for the same silent-PUBACK reason as `rfSampler`
> above. Confirm the topic is allowed (and that the CoreScope ingestor has `clientRegions.enabled:
> true`) with your CoreScope sysop before turning this on — otherwise the ingestor decodes and
> discards every upload, same as `fullRfLog` off. `verifyAdverts` is optional and **defaults to
> `false`, absent or not** (the one flag that does — see below); when on, a 0-hop advert's Ed25519
> signature is checked against the bytes the firmware signed before its pubkey is recorded as the
> node heard. An advert that fails loses its identity: the reception is still published, with its
> SNR, RSSI and position, but unattributed, and the node is not asked for its regions either. This
> costs nothing on the air and runs on roughly 3% of captured traffic, but it is the only flag that
> makes the app record **less** than it heard, so turn it on deliberately.

> **Why an absent flag means ON — and the two places it does not.** An absent flag used to mean
> off, which made two failures invisible: a `config.json` cached before these keys existed
> reported the features off while the served file said on, and a config that failed to fetch
> stopped data *collection* as well as uploading. Data never collected is gone for good; data
> collected and discarded server-side costs only bandwidth. So in a `config.json` that **exists**,
> silence on any of the three flags is read as "on", and an explicit `false` always wins. Set them
> to `false` if your ingestor or broker ACL is not ready — per the warnings above the uploads are
> otherwise pure volume.
>
> When **no config has loaded at all** (a cold start with no connection — `config.json` is
> deliberately never served from the offline cache), the two logging flags still apply, so the
> session keeps capturing and the queue publishes once config arrives. `regionDiscovery` does
> **not**: it is the only feature that TRANSMITS, and repeaters rate-limit anonymous requests to
> 4 per 180 s shared across every requester and type — one client asking once a minute already
> claims most of that budget. An existing `config.json` is a deployment whose operator owns the
> repeaters being asked; no config means the app knows nothing about whose mesh it is on.
> Collecting on an assumption spends your own bandwidth, transmitting on one spends a stranger's
> airtime, so only the former is assumed.
>
> `verifyAdverts` is the second exception, and the only flag that is off in **both** cases. The rule
> above assumes more data is the safe default; this flag inverts that, because a failed check
> removes an identity the capture would otherwise have recorded. Inheriting that silently would look
> like adverts going missing, so it is opt-in.

Changing any value later is just a `config.json` edit + page refresh — no rebuild.

> **`config.json` is never cached offline, so starting the app needs a live connection once.**
> The service worker deliberately excludes it (both directions): a copy cached in an earlier
> era silently disables every flag added since, because an absent flag normalizes to `false`.
> That failure is invisible — it looks exactly like the feature being broken — whereas *no*
> config is a state the app detects, warns about on the Home screen, and retries (every minute
> and on the `online` event) until it loads. Capture and buffering are unaffected by a cold
> start with no network; only uploading waits, and the queue drains as soon as config arrives.
>
> Because the effective flags are what matter, they are stamped into the header of every
> exported debug log (**Share log** in Settings), together with the app version, the companion
> firmware version, whether region discovery can transmit at all, and the queue depth. Compare
> that header against the served `config.json` to spot a client running on something else.

### 5b. Docker / Kubernetes (instead of steps 4 and 5)
The `Dockerfile` builds the site and serves it with [Caddy](https://caddyserver.com/) on plain
HTTP port **8080**, with the SPA fallback and cache headers of step 4 already set
(`docker/Caddyfile`). At startup the container writes `config.json` from **`RX_*` environment
variables**, so one image serves every deployment. TLS belongs to your ingress or reverse proxy,
and the app must be reached over HTTPS.

The GitHub workflow `.github/workflows/docker.yml` publishes one multi-arch image for
`linux/amd64` and `linux/arm64` to GitHub Packages. It runs the unit tests, builds each
architecture and runs `docker/smoke-test.sh` against it (arm64 under QEMU, checking the container
really is `aarch64`), and after pushing fails unless the published manifest lists both platforms:

| Event | Tags on `ghcr.io/<owner>/<repo>` |
|---|---|
| push to `master` (unreleased work) | `master`, `sha-<short>` |
| tag `vX.Y.Z` | `latest`, `X.Y.Z`, `X.Y`, `sha-<short>` |
| pull request | both architectures built and smoke-tested, not pushed |

A new package is private on GitHub Packages until you make it public (package settings), or
your cluster needs a pull secret.

**Environment variables.** Each config key of step 5 has a variable named `RX_` plus the key in
upper snake case: `mqttUrl` → `RX_MQTT_URL`, `mqttTokenAudience` → `RX_MQTT_TOKEN_AUDIENCE`,
`fullRfLog` → `RX_FULL_RF_LOG`, and so on; `.env.example` lists them all. Only `RX_MQTT_URL` is
required. A variable left unset or empty is left out of `config.json`, so the app's default
applies. Booleans take `true`/`false` and numbers must be numbers: a bad value, a missing
`RX_MQTT_URL`, an unknown `RX_MQTT_AUTH` or a token audience for another host stops the container
with the variable's name in the log, rather than serving a config that silently turns something off.
`RX_MQTT_PASSWORD_FILE` reads the password from a mounted secret instead of
`RX_MQTT_PASSWORD`. With no `RX_MQTT_URL` at all, a `config.json` mounted at
`/etc/coredrive-rx/config.json` (a ConfigMap, say) is served as it is.

**Docker Compose.** `docker-compose.yml` builds the image and passes every `RX_*` variable
through:
```bash
cp .env.example .env     # fill in RX_MQTT_URL and the rest
docker compose up -d --build
```
Set `RX_IMAGE=ghcr.io/<owner>/<repo>:latest` in `.env` to run the published image instead
(`docker compose pull && docker compose up -d`).

**Kubernetes.** The image runs as uid/gid **10001** and writes only `/etc/coredrive-rx`
(`config.json`) and Caddy's `/config` and `/data`. With `readOnlyRootFilesystem: true`, mount
an `emptyDir` on each of those three and set `fsGroup: 10001`. Probe `GET /` on port 8080; the
image's own `HEALTHCHECK` does the same.

Check an image locally the way CI does (needs `curl` and `jq`):
```bash
docker build -t coredrive-rx:smoke . && bash docker/smoke-test.sh coredrive-rx:smoke
```
To check the arm64 image on an amd64 machine, install QEMU binfmt handlers first, then build
with `docker buildx build --platform linux/arm64 --load -t coredrive-rx:smoke-arm64 .` and run
`SMOKE_PLATFORM=linux/arm64 bash docker/smoke-test.sh coredrive-rx:smoke-arm64`.

### 6. CORS (optional, for node names)
The app calls CoreScope's `GET /api/nodes/resolve?prefix=…` cross-origin. Set `resolveUrl` to either:
- a **CORS-enabled reverse-proxy** location in front of the CoreScope API (adds
  `Access-Control-Allow-Origin` for the app's origin), or
- the CoreScope API directly, if it already sends CORS headers for your app's origin.

Leave `resolveUrl` empty to disable name resolution entirely.

### 7. CoreScope accounts and companion linking (optional)
When your CoreScope has user management on (`userManagement.enabled`, with companion linking,
sub-project F), Settings shows a **CoreScope account** card. A user logs in with their CoreScope
email and password; the app stores only a device token (it appears under **Devices** on their
CoreScope account page and can be revoked there). Every companion they connect while logged in is
linked to their account: the companion signs a server challenge with its own key, so only someone
holding the companion can link it. Linked companions show under **Companions** on the user's
CoreScope account page, and the coverage they collect is attributed to that user. The MQTT topics and payload do not change.

- `corescopeUrl` (optional) is CoreScope's origin. Without it the app uses the origin of
  `resolveUrl`; set it when `resolveUrl` goes through a proxy. Its host must be the host of
  CoreScope's `publicBaseUrl`: the app refuses to sign a link for any other host, so another
  server cannot pass on a challenge and take over the companion.
- When this app runs on another origin than CoreScope, add this app's origin to CoreScope's
  `corsAllowedOrigins`. Without it the card stays hidden and the debug log says why.
- If CoreScope has `clientRxCoverage.requireLinkedCompanion` on, it drops data from unlinked
  companions. The app then holds an unlinked companion's queue (nothing is lost) and sends it once
  the companion is linked. Upgrade every client to v1.19.0 or later before turning that on.

```
## Develop

```bash
npm install
cp public/config.example.json public/config.json   # fill in your dev broker; gitignored
npm run dev      # Vite dev server (Android Chrome; Web Bluetooth needs HTTPS or localhost)
npm test         # node --test
```

Web Bluetooth requires a secure context (HTTPS or `localhost`). For phone testing over LAN, serve via
HTTPS (e.g. a dev tunnel) — Chrome blocks Web Bluetooth on plain HTTP origins.

### Android app (experimental)

The same code also builds as a native Android app with [Capacitor](https://capacitorjs.com/)
(`android/`, `capacitor.config.json`). `src/platform.js` picks the native Bluetooth plugin and a
background GPS watcher there, so mapping can continue with the screen off; a persistent
notification shows while it runs. Not in any store yet: build and install it yourself.

Needs JDK 21 and the Android SDK (Android Studio installs both).

```bash
npm run android:sync     # vite build + copy dist/ into android/ (without any config.json)
npx cap open android     # build / run from Android Studio
```

The APK carries no deployment. On first start the app asks for the URL of a CoreDrive RX web
deployment (for example `https://rx.on8ar.eu`) under Settings, reads that deployment's
`config.json` and keeps the last good copy for starts without network (`src/deployment.js`).
So one APK works for every deployment, and no broker login is ever built into it.

The broker login is the deployment's too: with `"mqttAuth": "companion-jwt"` in that
`config.json` (step 2b) the app has the companion sign its broker token over the native
Bluetooth plugin, exactly as the web app does over Web Bluetooth. The Android shell needs no
change for it; rebuild the APK (`npm run android:sync`) so it carries the new web bundle.

For operators: the web deployment you already host is all the app needs. The app's origin is
`https://localhost`, so add that to `corsAllowedOrigins` of your CoreScope (login and companion
linking), and to any proxy in front of `resolveUrl` / `searchUrl`.

For the maintainer: `scripts/play-upload.mjs` puts a signed bundle on a Google Play track as a
draft; rolling it out stays a click in Play Console. It needs a service account key with Play
access (default `~/.coredrive-rx-signing/play-api.json`, or `PLAY_API_KEY`).

```bash
node scripts/play-upload.mjs tracks                          # list tracks, changes nothing
node scripts/play-upload.mjs upload app.aab --track alpha \
  --mapping android/app/build/outputs/mapping/release/mapping.txt   # draft with notes + R8 mapping
```

## Deploy

Two optional SSH helpers — both leave the server's `config.json` intact:

**From a prebuilt release — no Node/npm** (`deploy-release.sh`, needs only `curl` + `unzip`):
```bash
RX_DEPLOY_HOST=user@host RX_DEPLOY_DEST=/var/www/rx.yourdomain/ bash deploy-release.sh
# defaults to the latest release; pin one with  RX_VERSION=v0.9.0
```
Downloads the latest release zip and `scp`s the static files to the host. The release zip
contains no `config.json`, so your server config is never overwritten.

**From source** (`deploy.sh`, builds locally then uploads):
```bash
RX_DEPLOY_HOST=user@host RX_DEPLOY_DEST=/var/www/rx.yourdomain/ npm run deploy
```
Builds, drops `dist/config.json`, and uploads `dist/` — never touching the server's `config.json`.

## License

GPL-3.0-or-later — see [LICENSE](LICENSE). Companion to
[CoreScope](https://github.com/Kpa-clawbot/CoreScope).
