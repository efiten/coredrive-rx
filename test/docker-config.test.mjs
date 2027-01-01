// The container writes config.json from RX_* variables with docker/config-from-env.jq.
// These tests run that jq program for real and feed its output to normalizeConfig, so
// the env mapping cannot drift from src/config.js unnoticed: a key the app learns that
// the container cannot set fails the coverage test below.
// Needs jq on PATH (GitHub's runners have it); skipped without it.
// Run: node --test
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { normalizeConfig } from '../src/config.js';

const PROGRAM = fileURLToPath(new URL('../docker/config-from-env.jq', import.meta.url));
const hasJq = spawnSync('jq', ['--version']).status === 0;
const opts = { skip: hasJq ? false : 'jq is not installed' };

// generate runs the program with ONLY `vars` in the environment (plus PATH).
function generate(vars) {
  const r = spawnSync('jq', ['-n', '-f', PROGRAM], { env: { PATH: process.env.PATH, ...vars }, encoding: 'utf8' });
  return { status: r.status, json: r.status === 0 ? JSON.parse(r.stdout) : null, err: r.stderr };
}

// Every variable the container understands, set to a value normalizeConfig keeps as is.
const ALL = {
  RX_MQTT_URL: 'wss://mqtt.example.com',
  RX_MQTT_AUTH: 'companion-jwt',
  RX_MQTT_USERNAME: 'coredrive-rx',
  RX_MQTT_PASSWORD: 'p "quoted" \\ pass',
  RX_MQTT_TOKEN_AUDIENCE: 'mqtt.example.com',
  RX_MQTT_TOKEN_TTL_SEC: '1800',
  RX_RESOLVE_URL: 'https://cs.example.com/api/nodes/resolve',
  RX_SEARCH_URL: 'https://cs.example.com/api/nodes/search',
  RX_CORESCOPE_URL: 'https://cs.example.com',
  RX_FULL_RF_LOG: 'false',
  RX_RF_SAMPLER: 'off',
  RX_REGION_DISCOVERY: 'no',
  RX_NODE_NAMES: '0',
  RX_VERIFY_ADVERTS: 'TRUE',
  RX_UPLINK_PING: 'yes',
  RX_REGION_ASK_GAP_SEC: '3',
  RX_REGION_TARGET_GAP_SEC: '40',
  RX_REGION_MAX_ASKS: '2',
  RX_REGION_FORGET_MIN: '7',
  RX_REGION_BONUS_SNR_DB: '4.5',
  RX_UPLINK_CHANNEL: '#rx',
  RX_UPLINK_SCOPE: 'de,nl',
  RX_UPLINK_INTERVAL_SEC: '90',
  RX_UPLINK_MIN_MOVE_M: '300',
  RX_UPLINK_MAX_PER_HOUR: '20',
  RX_UPLINK_SKIP_DAYS: '3',
  RX_UPLINK_REGIONS_URL: 'https://cs.example.com/api/nodes/declared-regions',
};

test('every config key the app reads can be set from the environment', opts, () => {
  const r = generate(ALL);
  assert.equal(r.status, 0, r.err);
  const appKeys = Object.keys(normalizeConfig({ mqttUrl: 'wss://x' })).sort();
  assert.deepEqual(Object.keys(r.json).sort(), appKeys);
});

test('values arrive with the types and contents the app expects', opts, () => {
  const c = normalizeConfig(generate(ALL).json);
  assert.equal(c.mqttUrl, 'wss://mqtt.example.com');
  assert.equal(c.mqttAuth, 'companion-jwt');
  assert.equal(c.mqttPassword, 'p "quoted" \\ pass');
  assert.equal(c.mqttTokenAudience, 'mqtt.example.com');
  assert.equal(c.mqttTokenTtlSec, 1800);
  assert.equal(c.corescopeUrl, 'https://cs.example.com');
  assert.equal(c.fullRfLog, false);
  assert.equal(c.rfSampler, false);
  assert.equal(c.regionDiscovery, false);
  assert.equal(c.nodeNames, false);
  assert.equal(c.verifyAdverts, true);
  assert.equal(c.uplinkPing, true);
  assert.equal(c.regionBonusSnrDb, 4.5);
  assert.equal(c.uplinkScope, 'de,nl');
  assert.equal(c.uplinkSkipDays, 3);
});

test('unset and empty variables are left out, so the app defaults apply', opts, () => {
  const r = generate({ RX_MQTT_URL: 'wss://m', RX_FULL_RF_LOG: '', RX_MQTT_PASSWORD: '' });
  assert.equal(r.status, 0, r.err);
  assert.deepEqual(r.json, { mqttUrl: 'wss://m' });
  assert.equal(normalizeConfig(r.json).fullRfLog, true);
});

test('RX_MQTT_URL is required', opts, () => {
  const r = generate({ RX_MQTT_AUTH: 'password' });
  assert.notEqual(r.status, 0);
  assert.match(r.err, /RX_MQTT_URL is required/);
});

test('a bad boolean, number or auth mode stops generation and names the variable', opts, () => {
  assert.match(generate({ RX_MQTT_URL: 'wss://m', RX_RF_SAMPLER: 'maybe' }).err, /RX_RF_SAMPLER=maybe is not a boolean/);
  assert.match(generate({ RX_MQTT_URL: 'wss://m', RX_UPLINK_SKIP_DAYS: 'soon' }).err, /RX_UPLINK_SKIP_DAYS=soon is not a number/);
  assert.match(generate({ RX_MQTT_URL: 'wss://m', RX_MQTT_AUTH: 'jwt' }).err, /RX_MQTT_AUTH must be password or companion-jwt/);
});

test('companion-jwt: a token audience for another host, or no wss://, stops generation', opts, () => {
  const jwt = (url, aud = '') => generate({ RX_MQTT_AUTH: 'companion-jwt', RX_MQTT_URL: url, RX_MQTT_TOKEN_AUDIENCE: aud });
  assert.match(jwt('wss://mqtt.example', 'other.example').err, /RX_MQTT_TOKEN_AUDIENCE=other\.example must be the host name of RX_MQTT_URL \(mqtt\.example\)/);
  for (const url of ['ws://mqtt.example', 'wss://mqtt.example@evil.example/']) assert.match(jwt(url).err, /RX_MQTT_URL must look like wss:/, url);
  for (const [url, aud] of [['wss://mqtt.example:8883/ws', 'MQTT.example'], ['wss://mqtt.example', '']]) {
    const r = jwt(url, aud);
    assert.equal(r.status, 0, r.err);
    assert.equal(normalizeConfig(r.json).mqttTokenAudience, aud || 'mqtt.example');
  }
  assert.equal(generate({ RX_MQTT_URL: 'ws://localhost:8083' }).status, 0, 'password mode is not affected');
});
