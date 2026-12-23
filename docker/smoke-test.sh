#!/usr/bin/env bash
# Smoke test for a built CoreDrive RX image: starts it the way a cluster would (read-only
# root filesystem, non-root, config from RX_* variables) and checks what it serves.
#
#   docker build -t coredrive-rx:smoke . && bash docker/smoke-test.sh coredrive-rx:smoke
#
# SMOKE_PLATFORM (e.g. linux/arm64) runs the image for that platform and checks that the
# container really is that architecture; another architecture than the host's needs QEMU
# (docker/setup-qemu-action in CI). Needs docker, curl and jq. Exits non-zero on the first
# failed check.
set -euo pipefail

IMAGE="${1:?usage: smoke-test.sh IMAGE}"
NAME="rx-smoke-$$"
fail() { echo "FAIL: $*" >&2; docker logs "$NAME" >&2 2>/dev/null || true; exit 1; }
cleanup() { docker rm -f "$NAME" >/dev/null 2>&1 || true; }
trap cleanup EXIT

# A tmpfs is root-owned unless told otherwise; the image runs as uid 10001.
TMPFS_OPTS=uid=10001,gid=10001
RUN_OPTS=(--read-only --tmpfs "/etc/coredrive-rx:$TMPFS_OPTS" --tmpfs "/config:$TMPFS_OPTS" --tmpfs "/data:$TMPFS_OPTS")
PLATFORM="${SMOKE_PLATFORM:-}"
if [ -n "$PLATFORM" ]; then RUN_OPTS+=(--platform "$PLATFORM"); fi
# Under emulation Caddy starts several times slower than natively.
WAIT_TRIES=150

echo "[smoke] start with RX_* variables"
docker run -d --name "$NAME" "${RUN_OPTS[@]}" -p 127.0.0.1::8080 \
  -e RX_MQTT_URL=wss://mqtt.example.com \
  -e RX_MQTT_AUTH=companion-jwt \
  -e RX_MQTT_TOKEN_AUDIENCE=mqtt.example.com \
  -e RX_FULL_RF_LOG=false \
  "$IMAGE" >/dev/null
PORT="$(docker port "$NAME" 8080/tcp | head -1 | sed 's/.*://')"
BASE="http://127.0.0.1:$PORT"
for _ in $(seq 1 "$WAIT_TRIES"); do curl -fs -o /dev/null "$BASE/" && break; sleep 0.2; done
curl -fs -o /dev/null "$BASE/" || fail "the site never answered on $BASE"

echo "[smoke] config.json reflects the variables and is never cached"
CFG="$(curl -fsS "$BASE/config.json")"
echo "$CFG" | jq -e '.mqttUrl == "wss://mqtt.example.com" and .mqttAuth == "companion-jwt" and .mqttTokenAudience == "mqtt.example.com" and .fullRfLog == false and (has("mqttPassword") | not)' >/dev/null \
  || fail "unexpected config.json: $CFG"
curl -fsSI "$BASE/config.json" | grep -qi '^cache-control: no-cache' || fail "config.json is cacheable"

echo "[smoke] index.html, SPA fallback and headers"
curl -fsS "$BASE/" | grep -qi '<!doctype html' || fail "/ is not the app shell"
curl -fsSI "$BASE/" | grep -qi '^cache-control: no-cache' || fail "index.html is cacheable"
curl -fsS "$BASE/some/deep/link" | grep -qi '<!doctype html' || fail "no SPA fallback for unknown paths"
for f in sw.js manifest.webmanifest version.json; do
  curl -fsSI "$BASE/$f" | grep -qi '^cache-control: no-cache' || fail "$f is missing or cacheable"
done
ASSET="$(curl -fsS "$BASE/" | grep -oE '/assets/[^"]+\.js' | head -1)"
[ -n "$ASSET" ] || fail "index.html references no /assets/*.js"
curl -fsSI "$BASE$ASSET" | grep -qi '^cache-control: public, max-age=31536000, immutable' || fail "$ASSET is not immutable"
[ "$(curl -s -o /dev/null -w '%{http_code}' "$BASE/assets/does-not-exist.js")" = 404 ] || fail "a missing asset is not a 404"

echo "[smoke] runs as non-root"
[ "$(docker exec "$NAME" id -u)" != 0 ] || fail "the container runs as root"

if [ -n "$PLATFORM" ]; then
  echo "[smoke] runs as $PLATFORM"
  case "$PLATFORM" in
    linux/amd64) WANT=x86_64 ;;
    linux/arm64) WANT=aarch64 ;;
    *) fail "SMOKE_PLATFORM=$PLATFORM: no expected architecture known" ;;
  esac
  GOT="$(docker exec "$NAME" uname -m)"
  [ "$GOT" = "$WANT" ] || fail "the container runs on $GOT, not $WANT"
fi
cleanup

echo "[smoke] refuses to start without RX_MQTT_URL or with a bad value"
if docker run --rm "${RUN_OPTS[@]}" "$IMAGE" >/dev/null 2>&1; then fail "started without RX_MQTT_URL"; fi
if docker run --rm "${RUN_OPTS[@]}" -e RX_MQTT_URL=wss://m -e RX_RF_SAMPLER=maybe "$IMAGE" >/dev/null 2>&1; then fail "started with RX_RF_SAMPLER=maybe"; fi

echo "[smoke] serves a mounted config.json when no RX_* variables are set"
TMP="$(mktemp -d)"; trap 'cleanup; rm -rf "$TMP"' EXIT
echo '{"mqttUrl":"wss://mounted.example.com"}' > "$TMP/config.json"
chmod 0644 "$TMP/config.json"
docker run -d --name "$NAME" ${PLATFORM:+--platform "$PLATFORM"} --read-only --tmpfs "/config:$TMPFS_OPTS" --tmpfs "/data:$TMPFS_OPTS" -v "$TMP/config.json:/etc/coredrive-rx/config.json:ro" -p 127.0.0.1::8080 "$IMAGE" >/dev/null
PORT="$(docker port "$NAME" 8080/tcp | head -1 | sed 's/.*://')"
for _ in $(seq 1 "$WAIT_TRIES"); do curl -fs -o /dev/null "http://127.0.0.1:$PORT/config.json" && break; sleep 0.2; done
curl -fsS "http://127.0.0.1:$PORT/config.json" | jq -e '.mqttUrl == "wss://mounted.example.com"' >/dev/null || fail "the mounted config.json is not served"

echo "[smoke] all checks passed"
