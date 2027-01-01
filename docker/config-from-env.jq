# Builds CoreDrive RX's config.json from RX_* environment variables.
# Run: jq -n -f docker/config-from-env.jq
#
# Only variables that are set and non-empty become keys, so every key left out keeps
# the default src/config.js gives it. Booleans take true/false (or 1/0, yes/no, on/off);
# numbers must parse as numbers. A bad value stops the container instead of serving a
# config.json that silently turns a feature off. The key list mirrors normalizeConfig in
# src/config.js; test/docker-config.test.mjs checks the two against each other.

def present($e): (env[$e] // "") | length > 0;

def str($k; $e): if present($e) then {($k): env[$e]} else {} end;

def bool($k; $e):
  if present($e) then
    (env[$e] | ascii_downcase) as $v
    | if ($v == "true" or $v == "1" or $v == "yes" or $v == "on") then {($k): true}
      elif ($v == "false" or $v == "0" or $v == "no" or $v == "off") then {($k): false}
      else error("\($e)=\(env[$e]) is not a boolean (use true or false)") end
  else {} end;

def num($k; $e):
  if present($e) then
    (env[$e] | try tonumber catch error("\($e)=\(env[$e]) is not a number")) as $n
    | {($k): $n}
  else {} end;

(
    str("mqttUrl"; "RX_MQTT_URL")
  + str("mqttAuth"; "RX_MQTT_AUTH")
  + str("mqttUsername"; "RX_MQTT_USERNAME")
  + str("mqttPassword"; "RX_MQTT_PASSWORD")
  + str("mqttTokenAudience"; "RX_MQTT_TOKEN_AUDIENCE")
  + num("mqttTokenTtlSec"; "RX_MQTT_TOKEN_TTL_SEC")
  + str("resolveUrl"; "RX_RESOLVE_URL")
  + str("searchUrl"; "RX_SEARCH_URL")
  + str("corescopeUrl"; "RX_CORESCOPE_URL")
  + bool("fullRfLog"; "RX_FULL_RF_LOG")
  + bool("rfSampler"; "RX_RF_SAMPLER")
  + bool("regionDiscovery"; "RX_REGION_DISCOVERY")
  + bool("nodeNames"; "RX_NODE_NAMES")
  + bool("verifyAdverts"; "RX_VERIFY_ADVERTS")
  + num("regionAskGapSec"; "RX_REGION_ASK_GAP_SEC")
  + num("regionTargetGapSec"; "RX_REGION_TARGET_GAP_SEC")
  + num("regionMaxAsks"; "RX_REGION_MAX_ASKS")
  + num("regionForgetMin"; "RX_REGION_FORGET_MIN")
  + num("regionBonusSnrDb"; "RX_REGION_BONUS_SNR_DB")
  + bool("uplinkPing"; "RX_UPLINK_PING")
  + str("uplinkChannel"; "RX_UPLINK_CHANNEL")
  + str("uplinkScope"; "RX_UPLINK_SCOPE")
  + num("uplinkIntervalSec"; "RX_UPLINK_INTERVAL_SEC")
  + num("uplinkMinMoveM"; "RX_UPLINK_MIN_MOVE_M")
  + num("uplinkMaxPerHour"; "RX_UPLINK_MAX_PER_HOUR")
  + num("uplinkSkipDays"; "RX_UPLINK_SKIP_DAYS")
  + str("uplinkRegionsUrl"; "RX_UPLINK_REGIONS_URL")
)
| if (.mqttUrl // "") == "" then error("RX_MQTT_URL is required") else . end
| if .mqttAuth != null and (.mqttAuth | IN("password", "companion-jwt") | not)
    then error("RX_MQTT_AUTH must be password or companion-jwt, not \(.mqttAuth)") else . end
# The companion-jwt rules of src/config.js (brokerHost): the token goes only over wss://,
# and only to the host its audience names.
| if .mqttAuth == "companion-jwt" then
    ((.mqttUrl | capture("^wss://(?<h>[a-z0-9._-]+)(:[0-9]+)?(/.*)?$"; "i") | .h | ascii_downcase) // "") as $host
    | if $host == "" then error("RX_MQTT_URL must look like wss://host[:port][/path] when RX_MQTT_AUTH is companion-jwt")
      elif .mqttTokenAudience != null and (.mqttTokenAudience | ascii_downcase) != $host
        then error("RX_MQTT_TOKEN_AUDIENCE=\(.mqttTokenAudience) must be the host name of RX_MQTT_URL (\($host))")
      else . end
  else . end
