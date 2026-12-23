#!/bin/sh
# Container entrypoint: writes config.json, then runs the command (Caddy by default).
#
#   RX_MQTT_URL set        → config.json is generated from the RX_* variables
#                            (docker/config-from-env.jq), replacing any earlier one.
#   RX_MQTT_URL not set    → a config.json mounted at $RX_CONFIG_DIR/config.json is
#                            served as it is (e.g. a Kubernetes ConfigMap or Secret).
#   neither                → the container stops: without config.json the app captures
#                            but never uploads, which is worse than failing to start.
#
# RX_MQTT_PASSWORD_FILE reads the password from a file (Docker or Kubernetes secret)
# instead of RX_MQTT_PASSWORD. The values are never printed.
set -eu

CONFIG_DIR="${RX_CONFIG_DIR:-/etc/coredrive-rx}"
CONFIG="$CONFIG_DIR/config.json"
GENERATOR="${RX_CONFIG_GENERATOR:-/usr/local/share/coredrive-rx/config-from-env.jq}"

if [ -n "${RX_MQTT_PASSWORD_FILE:-}" ]; then
  [ -r "$RX_MQTT_PASSWORD_FILE" ] || { echo "[rx] RX_MQTT_PASSWORD_FILE=$RX_MQTT_PASSWORD_FILE is not readable" >&2; exit 1; }
  RX_MQTT_PASSWORD="$(cat "$RX_MQTT_PASSWORD_FILE")"
  export RX_MQTT_PASSWORD
fi

if [ -n "${RX_MQTT_URL:-}" ]; then
  [ -w "$CONFIG_DIR" ] || { echo "[rx] $CONFIG_DIR is not writable by uid $(id -u): mount it writable for that user (tmpfs with uid=$(id -u), or an emptyDir)" >&2; exit 1; }
  # Written next to the target and renamed, so a failed generation never leaves a
  # half-written config.json behind for Caddy to serve.
  jq -n -f "$GENERATOR" > "$CONFIG.tmp" || { rm -f "$CONFIG.tmp"; echo "[rx] config.json NOT written: fix the RX_* variable named above" >&2; exit 1; }
  mv "$CONFIG.tmp" "$CONFIG"
  echo "[rx] config.json written from RX_* variables: $(jq -c 'keys' "$CONFIG")"
elif [ -s "$CONFIG" ]; then
  jq -e 'type == "object" and ((.mqttUrl // "") != "")' "$CONFIG" > /dev/null \
    || { echo "[rx] $CONFIG is not a JSON object with mqttUrl" >&2; exit 1; }
  echo "[rx] serving the config.json mounted at $CONFIG"
else
  echo "[rx] no config: set RX_MQTT_URL (and the other RX_* variables), or mount a config.json at $CONFIG" >&2
  exit 1
fi

exec "$@"
