// Companion battery (issue #60). CMD_GET_BATT_AND_STORAGE = 20 answers
// RESP_CODE_BATT_AND_STORAGE = 12: [0x0C][u16 mV][u32 used KB][u32 total KB], little-endian
// (meshcore-firmware examples/companion_radio/MyMesh.cpp:1472). A local BLE query: nothing
// goes on the air. The companion reports a voltage only, no chemistry or cell count, so the
// app shows volts and warns below one fixed single-cell LiPo threshold, never a percent.
export const CMD_GET_BATT_AND_STORAGE = 20;
export const RESP_CODE_BATT_AND_STORAGE = 12;
export const BATTERY_POLL_MS = 60000;
export const BATTERY_LOW_MV = 3500;

export function buildBatteryRequest() {
  return new Uint8Array([CMD_GET_BATT_AND_STORAGE]);
}

// parseBattery returns the millivolts, or null for any other frame.
export function parseBattery(bytes) {
  if (!bytes || bytes.length < 3 || bytes[0] !== RESP_CODE_BATT_AND_STORAGE) return null;
  return bytes[1] | (bytes[2] << 8);
}

// batteryDue: one query per BATTERY_POLL_MS, the first right away.
export function batteryDue(lastAskAt, now) {
  return lastAskAt == null || now - lastAskAt >= BATTERY_POLL_MS;
}

// A board without battery sensing reports 0 mV: show nothing rather than "0.00 V".
export function batteryText(mv) {
  return mv ? (mv / 1000).toFixed(2) + ' V' : '';
}

export function batteryWarning(mv) {
  if (!mv || mv >= BATTERY_LOW_MV) return '';
  return '🔋 Companion battery low: ' + batteryText(mv) + '. Charge it soon, capture stops when it dies.';
}
