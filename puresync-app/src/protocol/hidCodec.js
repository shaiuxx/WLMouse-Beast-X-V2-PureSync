/**
 * @fileoverview Pure WebHID packet encoders and decoders for WLMouse mice and receivers.
 * All multi-byte offsets and bitfields are unified through a single `hidOffset` resolver
 * (eliminating the original app's `hidIndex` drift, EID byte-swap, and NUL-name bugs).
 */

import {
  BEAST_X_V2_APP_MAX_END,
  BEAST_X_V2_APP_START,
  BEAST_X_V2_CAVE_BASE,
  BEAST_X_V2_DONGLE_CAVE_BASE,
  BEAST_X_V2_DONGLE_MAX_END,
  ButtonActionType,
  CmdCategory,
  ConsumerUsage,
  DGL_PURESYNC_MAGIC,
  DeviceTarget,
  DpiAction,
  HID_USAGE_TO_KEY,
  KEY_TO_HID_USAGE,
  LoopAction,
  MODIFIER_LABEL_TO_BIT,
  ModifierBits,
  MouseButtonId,
  POLLING_RATE_CODE_TO_HZ,
  POLLING_RATE_HZ_TO_CODE,
  REPORT_SIZE_512,
  REPORT_SIZE_64,
  RESPONSE_MAGIC,
  SLK_FW_NAME_MAGIC,
  SLK_MAGIC,
  SensorLockOp,
  isModifierKeyName,
} from "./constants.js";

/**
 * Determine response header start index (`1` when report-ID byte 0 is present, `0` when stripped).
 * Returns `-1` if `RESPONSE_MAGIC` (0xA1) is not at index 0 or 1.
 * @param {Uint8Array} resp
 * @param {number} [expectedCmd]
 * @param {number} [expectedCat]
 * @returns {number} Header offset (`1` -> hidIndex=0, `0` -> hidIndex=1, `-1` -> invalid/not ready)
 */
export function detectResponseHeaderOffset(resp, expectedCmd = undefined, expectedCat = undefined) {
  if (!resp || resp.length < 8) return -1;
  for (const off of [1, 0]) {
    if (resp[off] === RESPONSE_MAGIC) {
      if (expectedCmd !== undefined && resp[off + 5] !== expectedCmd) continue;
      if (expectedCat !== undefined && resp[off + 4] !== expectedCat) continue;
      return off;
    }
  }
  return -1;
}

/**
 * Check whether `resp` is a complete, matching ACK for request `req`.
 * Unlike the broken original `retrySetGetWithDelayCheckHeader`, this re-evaluates dynamically on every poll.
 * @param {Uint8Array} req
 * @param {Uint8Array} resp
 * @returns {boolean}
 */
export function isAckMatchingRequest(req, resp) {
  if (!req || !resp || resp.length < 8) return false;
  const off = detectResponseHeaderOffset(resp, req[5], req[4]);
  if (off === -1) return false;
  // Consecutive PAW3955HS read/write calls share Cat=0xFE and Op=0x81/0x01.
  // Firmware echoes [bank, reg, count/val] at resp[off+6..off+8], so verify
  // them to prevent matching a stale Feature Report from the previous call.
  if (
    req[4] === CmdCategory.SensorLock &&
    (req[5] === SensorLockOp.ReadPawReg || req[5] === SensorLockOp.WritePawReg)
  ) {
    if (resp.length < off + 10) return false;
    if (resp[off + 6] !== req[6] || resp[off + 7] !== req[7] || resp[off + 8] !== req[8]) {
      return false;
    }
  }
  return true;
}

/**
 * Build a 64-byte feature request buffer.
 * @param {{ target?: number, len?: number, cat?: number, cmd: number, args?: number[] }} spec
 * @returns {Uint8Array}
 */
export function buildCommandPacket({ target = DeviceTarget.Mouse, len = 0, cat = 0, cmd, args = [] }) {
  const pkt = new Uint8Array(REPORT_SIZE_64);
  pkt[2] = target & 0xff;
  pkt[3] = len & 0xff;
  pkt[4] = cat & 0xff;
  pkt[5] = cmd & 0xff;
  for (let i = 0; i < args.length && 6 + i < pkt.length; i++) {
    pkt[6 + i] = args[i] & 0xff;
  }
  return pkt;
}

/**
 * Convert string to GBK-compatible bytes cleanly (ASCII passthrough + Unicode fallback).
 * Preserves ASCII strings in JS runtimes without requiring external huge GBK tables when UTF-8/GBK coincides.
 * @param {string} str
 * @returns {Uint8Array}
 */
export function encodeGbkString(str, maxBytes = 48) {
  const clean = String(str ?? "");
  const out = [];
  for (const ch of clean) {
    const cp = ch.codePointAt(0);
    if (cp < 0x80) {
      if (out.length + 1 > maxBytes) break;
      out.push(cp);
    } else {
      const encoded = new TextEncoder().encode(ch);
      if (out.length + encoded.length > maxBytes) break;
      for (const b of encoded) out.push(b);
    }
  }
  return new Uint8Array(out);
}

/**
 * Decode GBK (or ASCII/UTF-8 fallback) bytes and strip trailing NUL (`0x00`) padding.
 * Fixes the original bug where embedded `0x00` bytes wiped the entire profile name to `""`.
 * @param {Uint8Array} bytes
 * @returns {string}
 */
export function decodeGbkBytes(bytes) {
  if (!bytes || bytes.length === 0) return "";
  let end = bytes.length;
  const zeroIdx = bytes.indexOf(0);
  if (zeroIdx !== -1) end = zeroIdx;
  const slice = bytes.subarray(0, end);
  if (slice.length === 0) return "";
  try {
    return new TextDecoder("gbk").decode(slice).trim();
  } catch {
    return new TextDecoder("utf-8", { fatal: false }).decode(slice).trim();
  }
}

// ---------- Basic Identity & System ----------

export function encodeGetFirmwareVersion(target = DeviceTarget.Mouse) {
  return buildCommandPacket({ target, len: 16, cat: CmdCategory.System, cmd: 129 });
}

export function decodeFirmwareVersion(resp) {
  const off = detectResponseHeaderOffset(resp, 129, CmdCategory.System);
  if (off === -1 || resp.length < off + 10) return "0.0.0.0";
  return `${resp[off + 6]}.${resp[off + 7]}.${resp[off + 8]}.${resp[off + 9]}`;
}

export function decodeFirmwareInfo(resp) {
  const off = detectResponseHeaderOffset(resp, 129, CmdCategory.System);
  if (off === -1 || resp.length < off + 12) {
    return { valid: false, version: "0.0.0.0", reportedPid: 0 };
  }
  const version = `${resp[off + 6]}.${resp[off + 7]}.${resp[off + 8]}.${resp[off + 9]}`;
  const reportedPid = (resp[off + 10] << 8) | resp[off + 11];
  return {
    valid: version !== "0.0.0.0",
    version,
    reportedPid,
  };
}

export function encodeGetBattery() {
  return buildCommandPacket({ target: DeviceTarget.Mouse, len: 2, cat: CmdCategory.System, cmd: 131 });
}

export function decodeBattery(resp) {
  const off = detectResponseHeaderOffset(resp, 131, CmdCategory.System);
  if (off === -1) return { charging: false, percent: 0, valid: false };
  const charging = resp[off + 6] === 1;
  let percent = resp[off + 7];
  if (charging && percent >= 100) percent = 99;
  return { charging, percent, valid: true };
}

export function encodeGetEID() {
  return buildCommandPacket({ target: DeviceTarget.Mouse, len: 2, cat: CmdCategory.System, cmd: 130 });
}

/**
 * Decode little-endian 16-bit EID consistently across `off = 1` and `off = 0`.
 * Fixes original bug where `hidIndex = 1` read `o[7] + (o[6]<<8)` instead of `o[6] + (o[7]<<8)`.
 * @param {Uint8Array} resp
 * @returns {number}
 */
export function decodeEID(resp) {
  const off = detectResponseHeaderOffset(resp, 130, CmdCategory.System);
  if (off === -1) return 0;
  const lo = resp[off + 6];
  const hi = resp[off + 7];
  // Sentinel 0x00 / 0xFF high byte indicates a single-byte EID (e.g. BEAST X V2 returns 0xFF 0xFF -> 255).
  return hi === 0 || hi === 0xff ? lo : lo + (hi << 8);
}

export function encodeGetReceiverEID(target = DeviceTarget.ReceiverAlt) {
  return buildCommandPacket({ target, len: 8, cat: CmdCategory.System, cmd: 149 });
}

export function decodeReceiverEID(resp) {
  const off = detectResponseHeaderOffset(resp, 149, CmdCategory.System);
  if (off === -1) return 0;
  const v = resp[off + 6];
  return v === 255 ? 0 : v;
}

export function encodeGetSerialNumber() {
  return buildCommandPacket({ target: DeviceTarget.Mouse, len: 20, cat: CmdCategory.System, cmd: 130 });
}

export function decodeSerialNumber(resp) {
  const off = detectResponseHeaderOffset(resp, 130, CmdCategory.System);
  if (off === -1) return "";
  let sn = "";
  for (let i = 0; i < 16; i++) {
    const b = resp[off + 8 + i];
    if (b === 0) break;
    sn += String.fromCharCode(b);
  }
  return sn.trim();
}

export function encodeGetDevicePidVid() {
  return buildCommandPacket({ target: DeviceTarget.ReceiverAlt, len: 6, cat: CmdCategory.System, cmd: 139, args: [2] });
}

export function decodeDevicePidVid(resp) {
  const off = detectResponseHeaderOffset(resp, 139, CmdCategory.System);
  if (off === -1) return { vid: 0, pid: 0 };
  return {
    vid: (resp[off + 8] << 8) + resp[off + 9],
    pid: (resp[off + 10] << 8) + resp[off + 11],
  };
}

// ---------- Profiles ----------

export function encodeGetProfileId() {
  return buildCommandPacket({ target: DeviceTarget.Mouse, len: 1, cat: CmdCategory.System, cmd: 133 });
}

export function decodeProfileId(resp) {
  const off = detectResponseHeaderOffset(resp, 133, CmdCategory.System);
  return off === -1 ? 0 : resp[off + 6];
}

export function encodeSetProfileId(profileId) {
  return buildCommandPacket({ target: DeviceTarget.Mouse, len: 1, cat: CmdCategory.System, cmd: 5, args: [profileId] });
}

export function encodeGetProfileList() {
  return buildCommandPacket({ target: DeviceTarget.Mouse, len: 1, cat: CmdCategory.System, cmd: 134 });
}

export function decodeProfileCount(resp) {
  const off = detectResponseHeaderOffset(resp, 134, CmdCategory.System);
  return off === -1 ? 0 : resp[off + 6];
}

export function encodeGetProfileName(profileId) {
  return buildCommandPacket({ target: DeviceTarget.Mouse, len: 58, cat: CmdCategory.System, cmd: 142, args: [profileId] });
}

export function decodeProfileName(resp) {
  const off = detectResponseHeaderOffset(resp, 142, CmdCategory.System);
  if (off === -1) return "";
  const byteLen = Math.min(48, resp[off + 7]);
  return decodeGbkBytes(resp.subarray(off + 8, off + 8 + byteLen));
}

export function encodeSetProfileName(profileId, name) {
  const gbk = encodeGbkString(name, 48);
  return buildCommandPacket({
    target: DeviceTarget.Mouse,
    len: gbk.length + 2,
    cat: CmdCategory.System,
    cmd: 14,
    args: [profileId, gbk.length, ...gbk],
  });
}

export function encodeResetProfile(profileId) {
  return buildCommandPacket({ target: DeviceTarget.Mouse, len: 1, cat: CmdCategory.System, cmd: 13, args: [profileId] });
}

export function encodeFactoryResetDevice(target = DeviceTarget.Mouse, mode = 1) {
  if (target !== DeviceTarget.Mouse && mode === 0) {
    return buildCommandPacket({ target, len: 0, cat: CmdCategory.System, cmd: 0, args: [192] });
  }
  return buildCommandPacket({ target, len: 2, cat: CmdCategory.System, cmd: 0, args: [192, mode] });
}

// ---------- Sensor & Performance ----------

export function pollingRateHzToCode(hz) {
  return POLLING_RATE_HZ_TO_CODE[Number(hz)] ?? 1;
}

export function pollingRateCodeToHz(code) {
  return POLLING_RATE_CODE_TO_HZ[Number(code)] ?? 1000;
}

export function encodeGetPollingRate(profileId, isNewProtocol = true) {
  return buildCommandPacket({
    target: DeviceTarget.Mouse,
    len: 2,
    cat: CmdCategory.Sensor,
    cmd: 128,
    args: [isNewProtocol ? profileId : 0],
  });
}

export function decodePollingRate(resp, isNewProtocol = true) {
  const off = detectResponseHeaderOffset(resp, 128, CmdCategory.Sensor);
  if (off === -1) return 1000;
  const code = isNewProtocol ? resp[off + 7] : resp[off + 6];
  return pollingRateCodeToHz(code);
}

export function encodeSetPollingRate(profileId, hz, isNewProtocol = true) {
  const code = pollingRateHzToCode(hz);
  return buildCommandPacket({
    target: DeviceTarget.Mouse,
    len: 2,
    cat: CmdCategory.Sensor,
    cmd: 0,
    args: isNewProtocol ? [profileId, code] : [code],
  });
}

export function encodeLodMmToByte(mm) {
  const n = Number(mm);
  if (n < 1) return Math.round(n * 10) | 0x80;
  if (n > 1 && n < 2) {
    const tenths = Math.round(n * 10);
    return (Math.floor(tenths / 10) << 4) | (tenths % 10);
  }
  return Math.round(n);
}

export function decodeLodByteToMm(byteVal) {
  const b = byteVal & 0xff;
  if (b >= 128) return (b - 128) / 10;
  if (b === 1 || b === 2) return b;
  return ((b >> 4) * 10 + (b & 15)) / 10;
}

export function encodeGetLod(profileId, isNewProtocol = true) {
  return buildCommandPacket({
    target: DeviceTarget.Mouse,
    len: 3,
    cat: CmdCategory.Sensor,
    cmd: 136,
    args: [isNewProtocol ? profileId : 0],
  });
}

export function decodeLod(resp, isNewProtocol = true) {
  const off = detectResponseHeaderOffset(resp, 136, CmdCategory.Sensor);
  if (off === -1) return { mm: 1, multiGearRaw: 0 };
  const raw = isNewProtocol ? resp[off + 7] : resp[off + 6];
  const multiGearRaw = isNewProtocol ? resp[off + 8] : resp[off + 7];
  return { mm: decodeLodByteToMm(raw), multiGearRaw, isCustomMultiGear: multiGearRaw === 11 };
}

export function encodeSetLod(profileId, mm, multiGear = 0, isNewProtocol = true) {
  const lodByte = encodeLodMmToByte(mm);
  return buildCommandPacket({
    target: DeviceTarget.Mouse,
    len: 3,
    cat: CmdCategory.Sensor,
    cmd: 8,
    args: isNewProtocol ? [profileId, lodByte, multiGear] : [lodByte, multiGear],
  });
}

export function encodeGetDebounce(profileId) {
  return buildCommandPacket({ target: DeviceTarget.Mouse, len: 2, cat: CmdCategory.System, cmd: 136, args: [profileId] });
}

export function decodeDebounce(resp) {
  const off = detectResponseHeaderOffset(resp, 136, CmdCategory.System);
  return off === -1 ? 0 : resp[off + 7];
}

export function encodeSetDebounce(profileId, ms) {
  return buildCommandPacket({ target: DeviceTarget.Mouse, len: 2, cat: CmdCategory.System, cmd: 8, args: [profileId, ms] });
}

export function encodeGetSleepTime(profileId, isNewProtocol = true) {
  return buildCommandPacket({
    target: DeviceTarget.Mouse,
    len: 3,
    cat: CmdCategory.System,
    cmd: 135,
    args: [isNewProtocol ? profileId : 0],
  });
}

export function decodeSleepTime(resp, isNewProtocol = true) {
  const off = detectResponseHeaderOffset(resp, 135, CmdCategory.System);
  if (off === -1) return 0;
  const raw = isNewProtocol
    ? (resp[off + 7] << 8) + resp[off + 8]
    : (resp[off + 6] << 8) + resp[off + 7];
  return raw === 65535 || raw === 65280 ? 0 : raw;
}

export function encodeSetSleepTime(profileId, seconds, isNewProtocol = true) {
  const hi = (seconds >> 8) & 0xff;
  const lo = seconds & 0xff;
  return buildCommandPacket({
    target: DeviceTarget.Mouse,
    len: 3,
    cat: CmdCategory.System,
    cmd: 7,
    args: isNewProtocol ? [profileId, hi, lo] : [hi, lo],
  });
}

// Generic Sensor Bool Flags (cat 1)
function encodeSensorFlagGet(cmd, profileId, isNewProtocol = true) {
  return buildCommandPacket({
    target: DeviceTarget.Mouse,
    len: 2,
    cat: CmdCategory.Sensor,
    cmd,
    args: [isNewProtocol ? profileId : 0],
  });
}

function encodeSensorFlagSet(cmd, profileId, enabled, isNewProtocol = true) {
  const v = enabled ? 1 : 0;
  return buildCommandPacket({
    target: DeviceTarget.Mouse,
    len: 2,
    cat: CmdCategory.Sensor,
    cmd,
    args: isNewProtocol ? [profileId, v] : [v],
  });
}

function decodeSensorFlag(resp, cmd, isNewProtocol = true) {
  const off = detectResponseHeaderOffset(resp, cmd, CmdCategory.Sensor);
  if (off === -1) return false;
  return (isNewProtocol ? resp[off + 7] : resp[off + 6]) === 1;
}

export const SensorBoolCommands = {
  AngleSnap: { getCmd: 132, setCmd: 4 },
  MotionSync: { getCmd: 137, setCmd: 9 },
  RippleControl: { getCmd: 138, setCmd: 10 },
  HyperMode: { getCmd: 139, setCmd: 11 },
  DpiXY: { getCmd: 141, setCmd: 13 },
  TrackingMode: { getCmd: 147, setCmd: 19 },
};

export const encodeGetSensorBool = (key, profileId, isNew = true) =>
  encodeSensorFlagGet(SensorBoolCommands[key].getCmd, profileId, isNew);
export const encodeSetSensorBool = (key, profileId, val, isNew = true) =>
  encodeSensorFlagSet(SensorBoolCommands[key].setCmd, profileId, val, isNew);
export const decodeSensorBool = (key, resp, isNew = true) =>
  decodeSensorFlag(resp, SensorBoolCommands[key].getCmd, isNew);

// System category flags: DPI Indicator (cmd 130/2), Button Combine (cat 3 cmd 129/1)
export function encodeGetDpiIndicator() {
  return buildCommandPacket({ target: DeviceTarget.Mouse, len: 2, cat: CmdCategory.System, cmd: 130, args: [0] });
}
export function encodeSetDpiIndicator(enabled) {
  return buildCommandPacket({ target: DeviceTarget.Mouse, len: 2, cat: CmdCategory.System, cmd: 2, args: [0, enabled ? 1 : 0] });
}
export function decodeDpiIndicator(resp) {
  const off = detectResponseHeaderOffset(resp, 130, CmdCategory.System);
  return off !== -1 && resp[off + 7] === 1;
}

export function encodeGetButtonCombine(profileId, isNew = true) {
  return buildCommandPacket({ target: DeviceTarget.Mouse, len: 2, cat: CmdCategory.Button, cmd: 129, args: [isNew ? profileId : 0] });
}
export function encodeSetButtonCombine(profileId, enabled, isNew = true) {
  const v = enabled ? 1 : 0;
  return buildCommandPacket({ target: DeviceTarget.Mouse, len: 2, cat: CmdCategory.Button, cmd: 1, args: isNew ? [profileId, v] : [v] });
}
export function decodeButtonCombine(resp, isNew = true) {
  const off = detectResponseHeaderOffset(resp, 129, CmdCategory.Button);
  if (off === -1) return false;
  return (isNew ? resp[off + 7] : resp[off + 6]) === 1;
}

// Angle Tune (-30..+30 deg signed int8)
export function encodeGetAngleTune(profileId, isNew = true) {
  return buildCommandPacket({ target: DeviceTarget.Mouse, len: 2, cat: CmdCategory.Sensor, cmd: 148, args: [isNew ? profileId : 0] });
}
export function decodeAngleTune(resp, isNew = true) {
  const off = detectResponseHeaderOffset(resp, 148, CmdCategory.Sensor);
  if (off === -1) return 0;
  const raw = isNew ? resp[off + 7] : resp[off + 6];
  return raw > 127 ? raw - 256 : raw;
}
export function encodeSetAngleTune(profileId, deg, isNew = true) {
  const clamped = Math.max(-30, Math.min(30, Math.round(deg)));
  const u8 = clamped < 0 ? (256 + clamped) & 0xff : clamped & 0xff;
  return buildCommandPacket({
    target: DeviceTarget.Mouse,
    len: 2,
    cat: CmdCategory.Sensor,
    cmd: 20,
    args: isNew ? [profileId, u8] : [u8],
  });
}

// Sensor COG (-5..+5 signed int8 X, Y)
export function encodeGetSensorCog(profileId) {
  return buildCommandPacket({ target: DeviceTarget.Mouse, len: 3, cat: CmdCategory.Sensor, cmd: 149, args: [profileId] });
}
export function decodeSensorCog(resp) {
  const off = detectResponseHeaderOffset(resp, 149, CmdCategory.Sensor);
  if (off === -1) return { x: 0, y: 0 };
  const rawX = resp[off + 8];
  const rawY = resp[off + 7];
  return {
    x: rawX > 127 ? rawX - 256 : rawX,
    y: rawY > 127 ? rawY - 256 : rawY,
  };
}
export function encodeSetSensorCog(profileId, x, y) {
  const cx = Math.max(-5, Math.min(5, Math.round(x))) & 0xff;
  const cy = Math.max(-5, Math.min(5, Math.round(y))) & 0xff;
  return buildCommandPacket({ target: DeviceTarget.Mouse, len: 3, cat: CmdCategory.Sensor, cmd: 21, args: [profileId, cy, cx] });
}

// ---------- SensorLock (SLK5 · Category 0xFE) ----------

export function encodeGetSensorLockTelemetry(target = DeviceTarget.Mouse) {
  return buildCommandPacket({
    target,
    len: 2,
    cat: CmdCategory.SensorLock,
    cmd: SensorLockOp.GetTelemetry,
  });
}

export function decodeSensorLockTelemetry(resp) {
  if (!resp || resp.length < 8) {
    return { supported: false, active: false };
  }
  for (const nackOff of [1, 0]) {
    if (
      (resp[nackOff] === 0xa3 || resp[nackOff] === 0xa4) &&
      resp[nackOff + 4] === CmdCategory.SensorLock &&
      resp[nackOff + 5] === SensorLockOp.GetTelemetry
    ) {
      return {
        supported: false,
        active: false,
        asleep: resp[nackOff] === 0xa4,
        status: resp[nackOff],
      };
    }
  }

  const off = detectResponseHeaderOffset(resp, SensorLockOp.GetTelemetry, CmdCategory.SensorLock);
  if (off === -1 || resp.length < off + 58) {
    return { supported: false, active: false };
  }

  const dv = new DataView(resp.buffer, resp.byteOffset + off, resp.length - off);
  const magic = dv.getUint32(6, true);
  if (magic !== SLK_MAGIC) {
    return { supported: false, active: false, magic };
  }

  const flags = resp[off + 10];
  const hookEnabled = Boolean(flags & 0x01);
  const userMsync = Boolean((flags >> 1) & 0x01);
  const usofSync = Boolean((flags >> 2) & 0x01);
  const idleStream = Boolean((flags >> 3) & 0x01);
  const sensorOk = Boolean((flags >> 4) & 0x01);
  const usbHidOk = Boolean((flags >> 5) & 0x01);
  const rfMode = Boolean((flags >> 6) & 0x01);
  const pwrSwitch = Boolean((flags >> 7) & 0x01);

  const pollRateCode = resp[off + 11];
  const pollHz = pollRateCode === 0 ? 8000 : pollingRateCodeToHz(pollRateCode);
  const framesPerPoll = pollHz <= 8000 ? Math.max(1, Math.floor(8000 / pollHz)) : 1;

  const rawTrigMode = resp[off + 12];
  const trigMode = rawTrigMode & 0x0f;
  const idleSyncLocked = Boolean(rawTrigMode & 0x80);
  const trigBank = resp[off + 13];
  const isCompatPureRaw = trigMode === 0 && trigBank === 0x53;
  const isCompatPureMsync = trigMode === 0 && trigBank === 0x54;
  const isCliPureSync = trigMode === 0 && trigBank === 0 && usofSync && !idleStream;
  let syncMode = "off";
  let syncModeLabel = "Stock 20,000 FPS";
  if (hookEnabled) {
    if (trigMode === 5) {
      syncMode = "sensorlock-20k";
      syncModeLabel = "SensorLock 20K (Q16)";
    } else if (trigMode === 3 || isCompatPureRaw || isCliPureSync) {
      syncMode = "puresync-raw";
      syncModeLabel = "PureSync Raw 20K";
    } else if (trigMode === 4 || isCompatPureMsync) {
      syncMode = "puresync-msync";
      syncModeLabel = "PureSync + MotionSync";
    } else if (trigMode === 1 || trigMode === 2) {
      syncMode = "shutter-lock";
      syncModeLabel = "1:1 Shutter Gate";
    }
  }
  const active = hookEnabled && syncMode !== "off";
  const trigReg = resp[off + 14];
  const trigValA = resp[off + 15];
  const trigValB = resp[off + 16];
  const usofPhaseUs = resp[off + 17];

  const periodUs = dv.getUint16(18, true);
  const leadUs = dv.getUint16(20, true);
  const cc0 = dv.getUint16(22, true);
  const cc2 = dv.getUint16(24, true);
  const usbhsSoffn = dv.getUint16(26, true);
  const usofPhaseErr = dv.getInt16(28, true);

  const isrTicks = dv.getUint32(30, true);
  const trigFires = dv.getUint32(34, true);
  const spimBusySkips = dv.getUint32(38, true);
  const motionPolls = dv.getUint32(42, true);
  const midSwipeZeros = dv.getUint32(46, true);
  const magSum = dv.getUint32(50, true);
  const adjDiffSum = dv.getUint32(54, true);

  let lastBurst = { motion: 0, observation: 0, dx: 0, dy: 0 };
  if (resp.length >= off + 64) {
    lastBurst = {
      motion: resp[off + 58],
      observation: resp[off + 59],
      dx: dv.getInt16(60, true),
      dy: dv.getInt16(62, true),
    };
  }

  const totalSwipeSlots = motionPolls + midSwipeZeros;
  const zeroSkipPct = totalSwipeSlots > 0 ? Number(((midSwipeZeros * 100) / totalSwipeSlots).toFixed(2)) : 0;
  const oscRatio = magSum > 0 ? Number((adjDiffSum / magSum).toFixed(4)) : 0;
  const syncSource = rfMode && !usbHidOk ? "8K RF Slot (TIMER20)" : "USBHS uSOF";

  return {
    supported: true,
    magic,
    magicLabel: "SLK5",
    hookEnabled,
    active,
    syncMode,
    syncModeLabel,
    idleStream,
    idleSyncLocked,
    userMsync,
    usofSync,
    sensorOk,
    usbHidOk,
    rfMode,
    pwrSwitch,
    pollRateCode,
    pollHz,
    framesPerPoll,
    trigMode,
    trigBank,
    trigReg,
    trigValA,
    trigValB,
    usofPhaseUs,
    periodUs,
    leadUs,
    cc0,
    cc2,
    usbhsSoffn,
    usofPhaseErr,
    isrTicks,
    trigFires,
    spimBusySkips,
    motionPolls,
    midSwipeZeros,
    zeroSkipPct,
    magSum,
    adjDiffSum,
    oscRatio,
    syncSource,
    lastBurst,
  };
}

export function encodeReadPawReg(target, bank, reg, count = 1) {
  const safeCount = Math.max(1, Math.min(16, count));
  return buildCommandPacket({
    target,
    len: 5,
    cat: CmdCategory.SensorLock,
    cmd: SensorLockOp.ReadPawReg,
    args: [bank & 0x3f, reg & 0x7f, safeCount],
  });
}

export function decodeReadPawReg(resp, count = 1) {
  const off = detectResponseHeaderOffset(resp, SensorLockOp.ReadPawReg, CmdCategory.SensorLock);
  if (off === -1 || resp.length < off + 9 + count) return null;
  return resp.slice(off + 9, off + 9 + count);
}

export function encodeWritePawReg(target, bank, reg, val) {
  return buildCommandPacket({
    target,
    len: 5,
    cat: CmdCategory.SensorLock,
    cmd: SensorLockOp.WritePawReg,
    args: [bank & 0x3f, Math.min(0x7e, reg & 0x7f), val & 0xff],
  });
}

export function decodeWritePawReg(resp) {
  const off = detectResponseHeaderOffset(resp, SensorLockOp.WritePawReg, CmdCategory.SensorLock);
  if (off === -1 || resp.length < off + 10) return null;
  return resp[off + 9];
}

export function encodeConfigureSensorLock(
  target,
  {
    enable = false,
    usofSync = true,
    periodUs = 125,
    leadUs = 60,
    trigMode = 0,
    trigBank = 0,
    trigReg = 0,
    trigValA = 0,
    trigValB = 0,
    usofPhaseUs = 28,
    idleStream = false,
    idleSyncLocked = true,
    noSkip = false,
    backupDiv = 3,
    landingMode = 0, // 0 = 12.5 ms (default), 1 = 6.25 ms (2-frame), 2 = 450 ms (stock fallback)
    noSmooth5050 = false, // 0x0D:0x4F = 0x00 (0-frame >= 5050 DPI)
    noDownshift = false, // 0x05:0x44 = 0x44 + 0x00:0x4E..52 = 0xA40F (42,000 DPI native ceiling)
    rxAckPll = false, // Synchronized wireless ACK timing lock
    ackFirstTryOnly = true, // Reject retransmitted/duplicate RF ACKs
    ackGainMode = 0, // 0 = 1:8 Balanced (default), 1 = 1:4 Fast, 2 = 1:16 Gentle, 3 = 1:2 Turbo
    lowLatRf = false, // Runtime-toggleable Low-Latency RF wireless alignment (1K-8K wireless)
    fastClick = false, // Runtime-toggleable phase-locked 8K optical click scan
    fixedFpsLock = false, // bit6 (0x40): 0x00:0x40 = 0x03 (HyperMode fixed FPS) vs 0x83 (dynamic FPS)
    paw0653 = 0, // Optional PAW 0x06:0x53 divider (1..255; sends len=18 when custom or paw0654 != 0x0E)
    paw0654 = 0x0e, // Optional PAW 0x06:0x54 dynamic FPS floor (0x0E=8K stock, 0x08=4K, 0x04=1K)
  } = {}
) {
  // bit2 = never-skip retries, bits4..5 = legacy 0x06:0x53 divider (0 -> 3=140us, 1 -> 1=50us, 2 -> 2=95us, 3 -> 6=250us),
  // bits6..7 = post-landing smoothing (0 = 12.5 ms default, 1 = 6.25 ms, 2 = 450 ms stock fallback).
  const lm = landingMode === 1 || landingMode === 2 ? landingMode : 0;
  const effDiv = Math.max(1, Math.min(255, Math.round(Number(backupDiv) || 3)));
  const divBits =
    effDiv === 6 ? 0x30 : effDiv === 2 ? 0x20 : effDiv === 1 ? 0x10 : 0x00;
  const idleFlags =
    (idleStream ? 0x01 : 0x00) |
    (idleSyncLocked ? 0x02 : 0x00) |
    (noSkip ? 0x04 : 0x00) |
    (lowLatRf ? 0x08 : 0x00) |
    divBits |
    (lm << 6);
  const gainBits = (ackGainMode >= 0 && ackGainMode <= 3 ? ackGainMode & 0x03 : 0) << 4;
  const rawFlags =
    (noSmooth5050 ? 0x01 : 0x00) |
    (noDownshift ? 0x02 : 0x00) |
    (rxAckPll ? 0x04 : 0x00) |
    (ackFirstTryOnly ? 0x00 : 0x08) |
    gainBits |
    (fixedFpsLock ? 0x40 : 0x00) |
    (fastClick ? 0x80 : 0x00);
  const p53 = Number(paw0653) & 0xff;
  const p54 = paw0654 !== undefined && paw0654 !== null ? Number(paw0654) & 0xff : 0x0e;
  const nonLegacyDiv = trigMode > 0 && trigMode < 3 && ![1, 2, 3, 6].includes(effDiv);
  const hasFinePaw = (p53 >= 1 && p53 <= 255) || nonLegacyDiv || p54 !== 0x0e;
  const args = [
    enable ? 1 : 0,
    usofSync ? 1 : 0,
    periodUs & 0xff,
    (periodUs >> 8) & 0xff,
    leadUs & 0xff,
    (leadUs >> 8) & 0xff,
    trigMode & 0x0f,
    trigBank & 0xff,
    trigReg & 0xff,
    trigValA & 0xff,
    trigValB & 0xff,
    usofPhaseUs & 0xff,
    idleFlags & 0xff,
    rawFlags & 0xff,
  ];
  if (hasFinePaw) {
    const fallback53 = trigMode >= 3 ? 1 : effDiv;
    args.push(p53 >= 1 && p53 <= 255 ? p53 : fallback53, p54);
  }
  return buildCommandPacket({
    target,
    len: hasFinePaw ? 18 : 16,
    cat: CmdCategory.SensorLock,
    cmd: SensorLockOp.Configure,
    args,
  });
}

export function encodeGetDiag84(target = DeviceTarget.Mouse) {
  return buildCommandPacket({
    target,
    len: 2,
    cat: CmdCategory.SensorLock,
    cmd: SensorLockOp.GetDiag84,
  });
}

export function decodeDiag84(resp) {
  const none = { supported: false };
  if (!resp || resp.length < 62) return none;
  const off = detectResponseHeaderOffset(resp, SensorLockOp.GetDiag84, CmdCategory.SensorLock);
  if (off === -1 || resp.length < off + 64) return none;
  const dv = new DataView(resp.buffer, resp.byteOffset + off, resp.length - off);
  if (dv.getUint16(6, true) !== 0xd101) return none;
  const ticks = dv.getUint32(8, true);
  const buckets = [];
  for (let i = 0; i < 12; i++) {
    buckets.push(dv.getUint32(12 + i * 4, true));
  }
  const trigFires = dv.getUint32(60, true);
  return {
    supported: true,
    ticks,
    trigFires,
    unclassified: buckets[0],
    schedRelOk: buckets[1],
    trigOff: buckets[2],
    priorRecovery: buckets[3],
    sensorRest: buckets[4],
    liftoffLanding: buckets[5],
    aecExposureSlot: buckets[6],
    c1DeadlineGuard: buckets[7],
    bankBusy: buckets[8],
    holdBusy: buckets[9],
    relBusy: buckets[10],
    lateReleases: buckets[11],
  };
}

export function encodeGetNoSkipStats(target = DeviceTarget.Mouse) {
  return buildCommandPacket({
    target,
    len: 2,
    cat: CmdCategory.SensorLock,
    cmd: SensorLockOp.GetNoSkipStats,
  });
}

/** Op 0x85 pipeline stats: 'NK' marker, divider echo and health counters. */
export function decodeNoSkipStats(resp) {
  const none = { supported: false };
  if (!resp || resp.length < 36) return none;
  const off = detectResponseHeaderOffset(resp, SensorLockOp.GetNoSkipStats, CmdCategory.SensorLock);
  if (off === -1 || resp.length < off + 34) return none;
  if (resp[off + 6] !== 0x4e || resp[off + 7] !== 0x4b) return none;
  const dv = new DataView(resp.buffer, resp.byteOffset + off, resp.length - off);
  const s2 = dv.getUint32(18, true);
  const s3 = dv.getUint32(22, true);
  const s4 = dv.getUint32(26, true);
  const s5 = dv.getUint32(30, true);
  const hasRawFlags = resp[off + 3] >= 32 && resp.length >= off + 36;
  const rawFlags = hasRawFlags ? resp[off + 35] & 0x7f : 0;
  const rxAckLocked = hasRawFlags ? Boolean(resp[off + 35] & 0x80) : false;
  const hasR5Stats = resp[off + 3] >= 36 && resp.length >= off + 40;
  const ackRetrySkips = hasR5Stats ? dv.getUint16(36, true) : 0;
  const q16Apportioned = hasR5Stats ? dv.getUint16(38, true) : 0;
  const hasFinePaw = resp[off + 3] >= 38 && resp.length >= off + 42;
  const paw0653 = hasFinePaw ? resp[off + 40] : 0;
  const paw0654 = hasFinePaw ? resp[off + 41] : 0x0e;
  const byte34 = resp[off + 3] >= 31 && resp.length >= off + 35 ? resp[off + 34] : 0;
  return {
    supported: true,
    noSkip: resp[off + 8] === 1,
    backupDiv: resp[off + 9] >= 1 && resp[off + 9] <= 255 ? resp[off + 9] : 3,
    landingMode: byte34 & 0x03,
    lowLatRfEn: Boolean(byte34 & 0x04),
    lowLatRfActive: Boolean(byte34 & 0x08),
    fastClickEn: Boolean(byte34 & 0x10),
    fastClickActive: Boolean(byte34 & 0x20),
    hasRawFlags,
    rawFlags,
    noSmooth5050: Boolean(rawFlags & 0x01),
    noDownshift: Boolean(rawFlags & 0x02),
    rxAckPll: Boolean(rawFlags & 0x04),
    ackFirstTryOnly: !(rawFlags & 0x08),
    ackGainMode: (rawFlags >> 4) & 0x03,
    fixedFpsLock: Boolean(rawFlags & 0x40),
    rxAckLocked,
    hasR5Stats,
    ackRetrySkips,
    q16Apportioned,
    hasFinePaw,
    paw0653,
    paw0654,
    isrTicks: dv.getUint32(10, true),
    readsBlocked: dv.getUint32(14, true),
    consecZeros: s2,
    syncWritesOk: s3,
    lateReleases: s4,
    bankRecoveries: s5,
    relTry: s2,
    relOk: s3,
    bankTry: s4,
    bankOk: s5,
  };
}

export function encodeGetSensorLockFwLabel(target = DeviceTarget.Mouse) {
  return buildCommandPacket({
    target,
    len: 2,
    cat: CmdCategory.SensorLock,
    cmd: SensorLockOp.GetFwLabel,
  });
}

export function decodeSensorLockFwLabel(resp) {
  if (!resp || resp.length < 14) return "";
  const off = detectResponseHeaderOffset(resp, SensorLockOp.GetFwLabel, CmdCategory.SensorLock);
  if (off === -1 || resp.length < off + 14) return "";
  const dv = new DataView(resp.buffer, resp.byteOffset + off, resp.length - off);
  if (dv.getUint32(6, true) !== SLK_FW_NAME_MAGIC) return "";
  const maxEnd = Math.min(resp.length, off + 54);
  const raw = resp.subarray(off + 10, maxEnd);
  const nul = raw.indexOf(0);
  const slice = nul === -1 ? raw : raw.subarray(0, nul);
  return new TextDecoder("utf-8", { fatal: false }).decode(slice).trim();
}

export function decodeSensorLockIdlePkts(resp) {
  if (!resp || resp.length < 58) return 0;
  const off = detectResponseHeaderOffset(resp, SensorLockOp.GetFwLabel, CmdCategory.SensorLock);
  if (off === -1 || resp.length < off + 58 || resp[off + 3] < 52) return 0;
  const dv = new DataView(resp.buffer, resp.byteOffset + off, resp.length - off);
  return dv.getUint32(54, true);
}

// ---------- 8K Dongle PureSync RX (`Category 0xFE`, `target = DeviceTarget.Dongle (0)`) ----------

export function encodeGetDonglePureSyncTelemetry() {
  return buildCommandPacket({
    target: DeviceTarget.Dongle,
    len: 2,
    cat: CmdCategory.SensorLock,
    cmd: SensorLockOp.GetTelemetry,
  });
}

export function decodeDonglePureSyncTelemetry(resp) {
  const none = { supported: false };
  if (!resp || resp.length < 46) return none;
  const off = detectResponseHeaderOffset(resp, SensorLockOp.GetTelemetry, CmdCategory.SensorLock);
  if (off === -1 || resp.length < off + 46) return none;
  const dv = new DataView(resp.buffer, resp.byteOffset + off, resp.length - off);
  const magic = dv.getUint32(6, true);
  if (magic !== DGL_PURESYNC_MAGIC) return none;

  const statusFlags = resp[off + 10];
  const pollRateCode = resp[off + 11];
  const targetUs = resp[off + 12];
  const cc0Us = resp[off + 13];
  const ipr202 = resp[off + 14];
  const usofDiv = resp[off + 15];
  const lastPhaseUs = dv.getUint16(16, true);
  const lastErrUs = dv.getInt16(18, true);
  const minPhaseUs = dv.getUint16(20, true);
  const maxPhaseUs = dv.getUint16(22, true);
  const rxDirectPkts = dv.getUint32(24, true);
  const ep1TxCount = dv.getUint32(28, true);
  const ep1Coalesced = dv.getUint32(32, true);
  const ackSyncTx = dv.getUint32(36, true);
  const usofTicks = dv.getUint32(40, true);
  const phaseSamples = dv.getUint16(44, true);
  const hasR5Ext = resp[off + 3] >= 44 && resp.length >= off + 50;
  const rxTuneEcho = hasR5Ext ? resp[off + 46] : 0x0d;
  const maxMotDepth = Math.max(1, Math.min(3, rxTuneEcho & 0x03 || 1));
  const cleanAckOn = Boolean(rxTuneEcho & 0x04);
  const clickBarrierActive = Boolean(rxTuneEcho & 0x08);
  const clickBarriers = hasR5Ext ? resp[off + 47] : 0;
  const lateAckSkips = hasR5Ext ? dv.getUint16(48, true) : 0;
  const hasTinExt = resp[off + 3] >= 46 && resp.length >= off + 52;
  const rawTinUs = hasTinExt ? resp[off + 50] : 0xff;
  const tinFlags = hasTinExt ? resp[off + 51] : 0;
  const hostTinUs = rawTinUs <= 124 ? rawTinUs : null;
  const autoTinEn = Boolean(tinFlags & 0x01);
  const tinLocked = Boolean(tinFlags & 0x02) && hostTinUs !== null;
  const tinMarginUs = hasTinExt ? (tinFlags >> 2) & 0x3f : 16;
  const hasMarginExt = resp[off + 3] >= 48 && resp.length >= off + 54;
  const epBusyDefers = hasMarginExt ? dv.getUint16(52, true) : 0;

  const hasSpan = minPhaseUs <= 124 && maxPhaseUs <= 124 && maxPhaseUs >= minPhaseUs && phaseSamples > 0;
  return {
    supported: true,
    magic,
    magicLabel: "DGL1",
    statusFlags,
    enabled: Boolean(statusFlags & 0x01),
    featUsofPrio: Boolean(statusFlags & 0x02),
    featDirectEp1: Boolean(statusFlags & 0x04),
    featAckSync: Boolean(statusFlags & 0x08),
    sofMode: Boolean(statusFlags & 0x10),
    usbHidReady: Boolean(statusFlags & 0x20),
    rfLinkAlive: Boolean(statusFlags & 0x40),
    phaseLocked: Boolean(statusFlags & 0x80),
    pollRateCode,
    pollHz: POLLING_RATE_CODE_TO_HZ[pollRateCode] ?? 1000,
    targetUs,
    cc0Us,
    ipr202,
    usofDiv,
    lastPhaseUs,
    lastErrUs,
    minPhaseUs,
    maxPhaseUs,
    hasSpan,
    phaseSpanUs: hasSpan ? maxPhaseUs - minPhaseUs : null,
    rxDirectPkts,
    ep1TxCount,
    ep1Coalesced,
    ackSyncTx,
    usofTicks,
    phaseSamples,
    hasR5Ext,
    maxMotDepth,
    cleanAckOn,
    clickBarrierActive,
    clickBarriers,
    lateAckSkips,
    hasTinExt,
    hostTinUs,
    autoTinEn,
    tinLocked,
    tinMarginUs,
    hasMarginExt,
    epBusyDefers,
  };
}

export function encodeConfigureDonglePureSync({
  enable = false,
  featUsofPrio = false,
  featDirectEp1 = false,
  featAckSync = false,
  targetUs = 32,
  cc0Us = 62,
  resetMinMax = false,
  resetCounters = false,
  maxMotDepth = 3, // 3 = Steady (375 us), 2 = Balanced (250 us), 1 = Instant (Zero-Queue)
  cleanAckFilter = true, // Filter late wide-listen recovery packets from phase tracking
  autoTin = false, // Hardware Auto-T_IN host USB phase lock: target_us = (T_IN - margin) mod 125
  tinMarginMode = 0, // 0 = 16 us Opt, 1 = 12 us Turbo, 2 = 22 us Safe, 3 = 10 us Ultra
  recalTin = false, // Trigger fresh hardware T_IN port phase scan
} = {}) {
  const featFlags =
    (featUsofPrio ? 0x01 : 0x00) |
    (featDirectEp1 ? 0x02 : 0x00) |
    (featAckSync ? 0x04 : 0x00);
  const clampedTarget = Math.max(1, Math.min(124, Math.round(Number(targetUs) || 32)));
  const clampedCc0 = Math.max(40, Math.min(82, Math.round(Number(cc0Us) || 62)));
  const resetFlags = (resetMinMax ? 0x01 : 0x00) | (resetCounters ? 0x02 : 0x00);
  const depthSel = maxMotDepth === 3 ? 2 : maxMotDepth === 2 ? 1 : 0;
  const mSel = tinMarginMode >= 0 && tinMarginMode <= 3 ? tinMarginMode & 0x03 : 0;
  const rxTuneFlags =
    (depthSel & 0x03) |
    (cleanAckFilter ? 0x00 : 0x04) |
    (autoTin ? 0x08 : 0x00) |
    (mSel << 4) |
    (recalTin ? 0x40 : 0x00);
  return buildCommandPacket({
    target: DeviceTarget.Dongle,
    len: 8,
    cat: CmdCategory.SensorLock,
    cmd: SensorLockOp.Configure,
    args: [
      enable ? 1 : 0,
      featFlags & 0x07,
      clampedTarget & 0xff,
      clampedCc0 & 0xff,
      resetFlags & 0x03,
      rxTuneFlags & 0x7f,
    ],
  });
}

/**
 * Clamp a custom firmware name to at most 43 UTF-8 bytes so it fits cleanly inside the 44-byte NUL-terminated MCU slot.
 */
export function sanitizeCustomFirmwareLabel(label) {
  const clean = String(label ?? "").replace(/[\r\n\0]/g, "").trim();
  if (!clean) return "";
  const enc = new TextEncoder();
  let out = "";
  let used = 0;
  for (const ch of clean) {
    const b = enc.encode(ch);
    if (used + b.length > 43) break;
    out += ch;
    used += b.length;
  }
  return out.trim();
}

/**
 * Parse, safety-audit, optionally stamp a custom firmware label into the `SKMN` Flash cave slot,
 * and packetize a Beast X V2 Mouse or 8K Receiver (nRF54LM20) Intel HEX image into 32-byte XOR-0x55 Dual-Bank DFU chunks.
 * Matches `wlmouse_dfu.parse_and_validate_hex` & `wlmouse_dongle_dfu.parse_and_validate_dongle_hex` byte-for-byte,
 * including bidirectional cross-flash protection between Mouse (`>0x38000`) and 8K Receiver (`<=0x38000`).
 */
export function prepareBeastXV2DfuImage(hexText, { customLabel = "", targetKind = "mouse" } = {}) {
  let upper = 0;
  let minAddr = Infinity;
  let maxAddr = 0;
  const sparse = new Map();

  const lines = String(hexText).split(/\r?\n/);
  for (let idx = 0; idx < lines.length; idx++) {
    const line = lines[idx].trim();
    if (!line) continue;
    if (!line.startsWith(":")) {
      throw new Error(`Line ${idx + 1}: invalid Intel HEX prefix`);
    }
    const byteLen = (line.length - 1) >>> 1;
    const rec = new Uint8Array(byteLen);
    let sum = 0;
    for (let i = 0; i < byteLen; i++) {
      const v = parseInt(line.slice(1 + i * 2, 3 + i * 2), 16);
      rec[i] = v;
      sum = (sum + v) & 0xff;
    }
    if (sum !== 0) {
      throw new Error(`Line ${idx + 1}: Intel HEX checksum mismatch`);
    }
    const bc = rec[0];
    const addr16 = (rec[1] << 8) | rec[2];
    const rtype = rec[3];
    if (rtype === 0x00) {
      const full = (upper + addr16) >>> 0;
      if (full < minAddr) minAddr = full;
      if (full + bc > maxAddr) maxAddr = full + bc;
      for (let i = 0; i < bc; i++) {
        sparse.set(full + i, rec[4 + i]);
      }
    } else if (rtype === 0x04) {
      upper = (((rec[4] << 8) | rec[5]) << 16) >>> 0;
    } else if (rtype === 0x02) {
      upper = (((rec[4] << 8) | rec[5]) << 4) >>> 0;
    } else if (rtype === 0x01) {
      break;
    } else if (rtype !== 0x05) {
      throw new Error(`Line ${idx + 1}: unsupported Intel HEX record 0x${rtype.toString(16)}`);
    }
  }

  if (!Number.isFinite(minAddr) || maxAddr <= minAddr) {
    throw new Error("Empty Intel HEX firmware image");
  }
  if (minAddr !== BEAST_X_V2_APP_START) {
    throw new Error(
      `SAFETY BLOCK: startAddr=0x${minAddr.toString(16).toUpperCase()} != 0x00015000 (refusing to touch bootloader sectors)`
    );
  }
  if (maxAddr > BEAST_X_V2_APP_MAX_END) {
    throw new Error(
      `SAFETY BLOCK: endAddr=0x${maxAddr.toString(16).toUpperCase()} > 0x00088000 (refusing to overlap Bank B staging or NVS)`
    );
  }
  if (targetKind === "dongle" && maxAddr > BEAST_X_V2_DONGLE_MAX_END) {
    throw new Error(
      `SAFETY BLOCK: endAddr=0x${maxAddr.toString(16).toUpperCase()} > 0x00038000 — looks like a Mouse firmware image; refusing to cross-flash onto 8K Receiver!`
    );
  }
  if (targetKind === "mouse" && maxAddr <= BEAST_X_V2_DONGLE_MAX_END) {
    throw new Error(
      `SAFETY BLOCK: endAddr=0x${maxAddr.toString(16).toUpperCase()} <= 0x00038000 — looks like an 8K Receiver firmware image; refusing to cross-flash onto Mouse!`
    );
  }

  const size = maxAddr - minAddr;
  if (size % 4 !== 0) {
    throw new Error(`SAFETY BLOCK: image size 0x${size.toString(16)} is not 4-byte aligned`);
  }

  const image = new Uint8Array(size);
  image.fill(0xff);
  for (const [addr, b] of sparse.entries()) {
    image[addr - minAddr] = b;
  }

  const checkSentinel = () => {
    const n = image.length;
    if (
      n < 8 ||
      image[n - 4] !== 0x15 ||
      image[n - 3] !== 0xe0 ||
      image[n - 2] !== 0x15 ||
      image[n - 1] !== 0xe0
    ) {
      throw new Error("SAFETY BLOCK: missing trailing 0xE015E015 firmware sentinel");
    }
  };
  checkSentinel();

  const vecDv = new DataView(image.buffer, image.byteOffset, 8);
  const msp = vecDv.getUint32(0, true);
  const resetVec = vecDv.getUint32(4, true);
  if (msp < 0x20004000 || msp > 0x20080000) {
    throw new Error(`SAFETY BLOCK: invalid Vector[0] MSP=0x${msp.toString(16).toUpperCase()}`);
  }
  if (resetVec < (BEAST_X_V2_APP_START | 1) || resetVec >= BEAST_X_V2_APP_MAX_END || (resetVec & 1) === 0) {
    throw new Error(`SAFETY BLOCK: invalid Vector[1] Reset_Handler=0x${resetVec.toString(16).toUpperCase()}`);
  }

  // Locate optional 48-byte "SKMN" (0x4E4D4B53) custom firmware label slot inside appended cave
  let labelSlotOffset = -1;
  const caveBase = targetKind === "dongle" ? BEAST_X_V2_DONGLE_CAVE_BASE : BEAST_X_V2_CAVE_BASE;
  const searchStart = Math.max(0, caveBase - minAddr);
  for (let pos = searchStart; pos <= image.length - 52; pos += 4) {
    if (
      image[pos] === 0x53 &&
      image[pos + 1] === 0x4b &&
      image[pos + 2] === 0x4d &&
      image[pos + 3] === 0x4e
    ) {
      labelSlotOffset = pos;
      break;
    }
  }

  let embeddedLabel = "";
  if (labelSlotOffset !== -1) {
    const cleanReq = sanitizeCustomFirmwareLabel(customLabel);
    if (cleanReq) {
      const encoded = new TextEncoder().encode(cleanReq);
      image.fill(0x00, labelSlotOffset + 4, labelSlotOffset + 48);
      image.set(encoded, labelSlotOffset + 4);
    }
    const rawSlot = image.subarray(labelSlotOffset + 4, labelSlotOffset + 48);
    const nul = rawSlot.indexOf(0);
    embeddedLabel = new TextDecoder("utf-8", { fatal: false })
      .decode(nul === -1 ? rawSlot : rawSlot.subarray(0, nul))
      .trim();
    checkSentinel();
  }

  const chunks = [];
  for (let off = 0; off < size; off += 32) {
    const clen = Math.min(32, size - off);
    const addr = (minAddr + off) >>> 0;
    const progPkt = new Uint8Array(REPORT_SIZE_64);
    progPkt[2] = 0x00; // devId = 0 (local USB-C MCU ONLY; never RF!)
    progPkt[3] = 5 + clen;
    progPkt[4] = CmdCategory.Bootloader;
    progPkt[5] = 0x02;
    progPkt[6] = clen;
    progPkt[7] = (addr >>> 24) & 0xff;
    progPkt[8] = (addr >>> 16) & 0xff;
    progPkt[9] = (addr >>> 8) & 0xff;
    progPkt[10] = addr & 0xff;

    const expectedXor = new Uint8Array(clen);
    for (let i = 0; i < clen; i++) {
      const xb = (image[off + i] ^ 0x55) & 0xff;
      progPkt[11 + i] = xb;
      expectedXor[i] = xb;
    }

    const verifyPkt = new Uint8Array(REPORT_SIZE_64);
    verifyPkt[2] = 0x00;
    verifyPkt[3] = 0x20;
    verifyPkt[4] = CmdCategory.Bootloader;
    verifyPkt[5] = 0x83;
    verifyPkt[6] = clen;
    verifyPkt.set(progPkt.subarray(7, 11), 7);

    chunks.push({ addr, len: clen, progPkt, verifyPkt, expectedXor });
  }

  return {
    targetKind: targetKind === "dongle" ? "dongle" : "mouse",
    minAddr,
    maxAddr,
    totalBytes: size,
    msp,
    resetVec,
    hasCustomLabelSlot: labelSlotOffset !== -1,
    embeddedLabel,
    image,
    chunks,
  };
}

// Scroll HP & BHOP (System cat 0)
export function encodeGetScrollHp(profileId) {
  return buildCommandPacket({ target: DeviceTarget.Mouse, len: 4, cat: CmdCategory.System, cmd: 153, args: [profileId] });
}
export function decodeScrollHp(resp) {
  const off = detectResponseHeaderOffset(resp, 153, CmdCategory.System);
  if (off === -1) return { enabled: false, value: 0 };
  return { enabled: resp[off + 7] === 1, value: (resp[off + 8] << 8) + resp[off + 9] };
}
export function encodeSetScrollHp(profileId, enabled, value) {
  return buildCommandPacket({
    target: DeviceTarget.Mouse,
    len: 4,
    cat: CmdCategory.System,
    cmd: 25,
    args: [profileId, enabled ? 1 : 0, (value >> 8) & 0xff, value & 0xff],
  });
}

export function encodeGetWheelBhop(profileId) {
  return buildCommandPacket({ target: DeviceTarget.Mouse, len: 5, cat: CmdCategory.System, cmd: 164, args: [profileId] });
}
export function decodeWheelBhop(resp) {
  const off = detectResponseHeaderOffset(resp, 164, CmdCategory.System);
  if (off === -1) return { dirMode: 0, windowMs: 0 };
  return { dirMode: resp[off + 7], windowMs: (resp[off + 9] << 8) + resp[off + 10] };
}
export function encodeSetWheelBhop(profileId, dirMode, windowMs) {
  return buildCommandPacket({
    target: DeviceTarget.Mouse,
    len: 5,
    cat: CmdCategory.System,
    cmd: 36,
    args: [profileId, dirMode & 0xff, 0, (windowMs >> 8) & 0xff, windowMs & 0xff],
  });
}

// DPI Stages, Active DPI, Stage Colors, Adaptive DPI Curve
export function encodeGetDpiStages(profileId, maxStages = 6) {
  return buildCommandPacket({ target: DeviceTarget.Mouse, len: 10, cat: CmdCategory.Sensor, cmd: 129, args: [profileId, maxStages] });
}

export function decodeDpiStages(resp) {
  const off = detectResponseHeaderOffset(resp, 129, CmdCategory.Sensor);
  if (off === -1) return { count: 0, stages: [], allStages: [] };
  const count = Math.max(1, Math.min(6, resp[off + 7] || 1));
  const allStages = [];
  const fallbacks = [400, 800, 1600, 3200, 6400, 12800];
  for (let i = 0; i < 6; i++) {
    const base = off + 8 + i * 4;
    const rx = base + 1 < resp.length ? (resp[base] << 8) + resp[base + 1] : 0;
    const ry = base + 3 < resp.length ? (resp[base + 2] << 8) + resp[base + 3] : 0;
    const x = rx >= 50 && rx <= 50000 ? rx : fallbacks[i];
    const y = ry >= 50 && ry <= 50000 ? ry : x;
    allStages.push({ x, y });
  }
  return { count, stages: allStages.slice(0, count), allStages };
}

export function encodeSetDpiStages(profileId, activeCount, stages) {
  const clampedCount = Math.max(1, Math.min(6, activeCount));
  const payload = [];
  for (let i = 0; i < 6; i++) {
    const s = stages[i] ?? { x: 800, y: 800 };
    payload.push((s.x >> 8) & 0xff, s.x & 0xff, (s.y >> 8) & 0xff, s.y & 0xff);
  }
  return buildCommandPacket({
    target: DeviceTarget.Mouse,
    len: 26,
    cat: CmdCategory.Sensor,
    cmd: 1,
    args: [profileId, clampedCount, ...payload],
  });
}

export function encodeGetActiveDpi(profileId) {
  return buildCommandPacket({ target: DeviceTarget.Mouse, len: 2, cat: CmdCategory.Sensor, cmd: 130, args: [profileId] });
}
export function decodeActiveDpi(resp) {
  const off = detectResponseHeaderOffset(resp, 130, CmdCategory.Sensor);
  return off === -1 ? 1 : resp[off + 7];
}
export function encodeSetActiveDpi(profileId, stage) {
  return buildCommandPacket({ target: DeviceTarget.Mouse, len: 2, cat: CmdCategory.Sensor, cmd: 2, args: [profileId, stage] });
}

export function encodeGetDpiColors(profileId, maxStages = 6) {
  return buildCommandPacket({ target: DeviceTarget.Mouse, len: 19, cat: CmdCategory.Light, cmd: 129, args: [profileId, maxStages] });
}
export function decodeDpiColors(resp, maxStages = 6) {
  const off = detectResponseHeaderOffset(resp, 129, CmdCategory.Light);
  const colors = [];
  for (let i = 0; i < maxStages; i++) {
    if (off === -1) {
      colors.push({ r: 255, g: 128, b: 0 });
    } else {
      const b = off + 7 + i * 3;
      colors.push({ r: resp[b], g: resp[b + 1], b: resp[b + 2] });
    }
  }
  return colors;
}
export function encodeSetDpiColors(profileId, colors) {
  const bytes = [];
  for (let i = 0; i < 6; i++) {
    const c = colors[i] ?? { r: 255, g: 128, b: 0 };
    bytes.push(c.r & 0xff, c.g & 0xff, c.b & 0xff);
  }
  return buildCommandPacket({ target: DeviceTarget.Mouse, len: 19, cat: CmdCategory.Light, cmd: 1, args: [profileId, ...bytes] });
}

export function encodeGetAdaptiveDpiCurve(profileId) {
  return buildCommandPacket({ target: DeviceTarget.Mouse, len: 9, cat: CmdCategory.Sensor, cmd: 154, args: [profileId] });
}

export function decodeAdaptiveDpiCurve(resp) {
  const off = detectResponseHeaderOffset(resp, 154, CmdCategory.Sensor);
  if (off === -1) return { enabled: false, points: [] };
  const enabled = resp[off + 7] === 1;
  const count = Math.min(5, resp[off + 11]);
  const points = [];
  for (let i = 0; i < count; i++) {
    const b = off + 12 + i * 4;
    const speed = (resp[b] << 8) + resp[b + 1];
    const ratio = ((resp[b + 2] << 8) + resp[b + 3]) / 100;
    points.push({ key: i + 1, label: `P${i + 1}`, speed, ratio });
  }
  return { enabled, points };
}

export function encodeSetAdaptiveDpiCurve(profileId, enabled, points) {
  const args = [profileId, enabled ? 1 : 0, 0, points.length];
  for (const pt of points) {
    const sp = Math.max(0, Math.round(pt.speed));
    const rt = Math.max(10, Math.round(pt.ratio * 100));
    args.push((sp >> 8) & 0xff, sp & 0xff, (rt >> 8) & 0xff, rt & 0xff);
  }
  return buildCommandPacket({
    target: DeviceTarget.Mouse,
    len: 4 + points.length * 4,
    cat: CmdCategory.Sensor,
    cmd: 26,
    args,
  });
}

export function encodeSetAdaptivePreviewEnable(enabled) {
  return buildCommandPacket({ target: DeviceTarget.Mouse, len: 9, cat: CmdCategory.Sensor, cmd: 26, args: [0, enabled ? 1 : 0, 100] });
}

// ---------- Buttons ----------

export function encodeGetButton(profileId, buttonId, target = DeviceTarget.Mouse) {
  return buildCommandPacket({
    target,
    len: 15,
    cat: CmdCategory.Button,
    cmd: 128,
    args: [profileId, buttonId, 0, 255, 10],
  });
}

export function decodeButtonBinding(resp) {
  const off = detectResponseHeaderOffset(resp, 128, CmdCategory.Button);
  if (off === -1) return { actionType: ButtonActionType.OFF, label: "OFF", raw: [] };
  const actionType = resp[off + 9];
  const argLen = resp[off + 10];
  const data = resp.subarray(off + 11, off + 11 + Math.min(16, Math.max(argLen, 4)));

  switch (actionType) {
    case ButtonActionType.OFF:
      return { actionType, label: "OFF" };
    case ButtonActionType.ButtonCode: {
      const code = data[0];
      return { actionType, buttonCode: code, label: mouseButtonCodeLabel(code) };
    }
    case ButtonActionType.X_Click: {
      const count = data[0];
      const code = data[1];
      return { actionType, clickCount: count, buttonCode: code, label: `${mouseButtonCodeLabel(code)} x${count}` };
    }
    case ButtonActionType.KeyboardCode: {
      const modMask = data[0];
      const hidKey = data[1];
      return { actionType, modMask, hidKey, label: formatShortcutLabel(modMask, hidKey) };
    }
    case ButtonActionType.ConsumerKeys: {
      const usage = (data[0] << 8) + data[1];
      return { actionType, usage, label: consumerUsageLabel(usage) };
    }
    case ButtonActionType.DPI: {
      const sub = data[0];
      const lockDpi = sub === DpiAction.DPIStageLock ? (data[1] << 8) + data[2] : undefined;
      const names = {
        [DpiAction.DPIStageCycleUp]: "DPI Loop",
        [DpiAction.DPIStageUp]: "DPI +",
        [DpiAction.DPIStageDown]: "DPI -",
        [DpiAction.DPIStageLock]: `DPI Lock (${lockDpi})`,
      };
      return { actionType, subAction: sub, lockDpi, label: names[sub] ?? `DPI (${sub})` };
    }
    case ButtonActionType.Profile:
      return { actionType, subAction: data[0], label: "Profile Loop" };
    case ButtonActionType.ReportRate:
      return { actionType, subAction: data[0], label: "Polling Loop" };
    case ButtonActionType.LOD:
      return { actionType, subAction: data[0], label: "LOD Loop" };
    case ButtonActionType.HPMode:
      return { actionType, label: "Game Mode" };
    case ButtonActionType.MacroI:
    case ButtonActionType.MacroII:
    case ButtonActionType.MacroIII: {
      const macroId = (data[0] << 8) + data[1];
      const runTimes = actionType === ButtonActionType.MacroI ? (data[2] || 1) : 1;
      const modeName = actionType === ButtonActionType.MacroI ? "Repeat Count"
        : actionType === ButtonActionType.MacroII ? "Hold" : "Toggle";
      return { actionType, macroId, runTimes, label: `Macro ${macroId} (${modeName})` };
    }
    default:
      return { actionType, label: `Action ${actionType}` };
  }
}

export function encodeSetButton(profileId, buttonId, binding, target = DeviceTarget.Mouse) {
  let actionType = binding.actionType ?? ButtonActionType.OFF;
  let data = [];

  switch (actionType) {
    case ButtonActionType.OFF:
      data = [];
      break;
    case ButtonActionType.ButtonCode:
      data = [binding.buttonCode ?? MouseButtonId.LeftButton];
      break;
    case ButtonActionType.X_Click:
      data = [binding.clickCount ?? 1, binding.buttonCode ?? MouseButtonId.LeftButton, 2, 0, 100];
      break;
    case ButtonActionType.KeyboardCode:
      data = [binding.modMask ?? 0, binding.hidKey ?? 0];
      break;
    case ButtonActionType.ConsumerKeys: {
      const u = binding.usage ?? ConsumerUsage.MediaPlayPause;
      data = [(u >> 8) & 0xff, u & 0xff];
      break;
    }
    case ButtonActionType.DPI:
      if (binding.subAction === DpiAction.DPIStageLock) {
        const d = binding.lockDpi ?? 400;
        data = [DpiAction.DPIStageLock, (d >> 8) & 0xff, d & 0xff, (d >> 8) & 0xff, d & 0xff];
      } else {
        data = [binding.subAction ?? DpiAction.DPIStageCycleUp];
      }
      break;
    case ButtonActionType.Profile:
    case ButtonActionType.ReportRate:
    case ButtonActionType.LOD:
      data = [binding.subAction ?? LoopAction.LoopUp];
      break;
    case ButtonActionType.MacroI: {
      const id = binding.macroId ?? 1;
      data = [(id >> 8) & 0xff, id & 0xff, binding.runTimes ?? 1];
      break;
    }
    case ButtonActionType.MacroII:
    case ButtonActionType.MacroIII: {
      const id = binding.macroId ?? 1;
      data = [(id >> 8) & 0xff, id & 0xff];
      break;
    }
    default:
      data = [];
  }

  return buildCommandPacket({
    target,
    len: 5 + data.length,
    cat: CmdCategory.Button,
    cmd: 0,
    args: [profileId, buttonId, 0, actionType, data.length, ...data],
  });
}

export function mouseButtonCodeLabel(code) {
  switch (code) {
    case MouseButtonId.LeftButton: return "Left Click";
    case MouseButtonId.RightButton: return "Right Click";
    case MouseButtonId.MiddleButton: return "Middle Click";
    case MouseButtonId.BackwardButton: return "Back";
    case MouseButtonId.ForwardButton: return "Forward";
    case MouseButtonId.ScrollUp: return "Scroll Up";
    case MouseButtonId.ScrollDown: return "Scroll Down";
    default: return `Button ${code}`;
  }
}

export function consumerUsageLabel(usage) {
  const map = {
    [ConsumerUsage.MediaSelect]: "Media Player",
    [ConsumerUsage.MediaPlayPause]: "Play / Pause",
    [ConsumerUsage.NextTrack]: "Next Track",
    [ConsumerUsage.PreviousTrack]: "Previous Track",
    [ConsumerUsage.VolumeUp]: "Volume Up",
    [ConsumerUsage.VolumeDown]: "Volume Down",
    [ConsumerUsage.MuteSound]: "Mute",
    [ConsumerUsage.MediaStop]: "Stop",
    [ConsumerUsage.Calc]: "Calculator",
    [ConsumerUsage.MyComputer]: "My PC",
    [ConsumerUsage.WWWHome]: "Browser Home",
    [ConsumerUsage.WWWRefresh]: "Browser Refresh",
    [ConsumerUsage.MyExplorer]: "Explorer",
    [ConsumerUsage.MyMail]: "Email",
    [ConsumerUsage.LightingUp]: "Brightness +",
    [ConsumerUsage.LightingDown]: "Brightness -",
  };
  return map[usage] ?? `Media (${usage})`;
}

export function formatShortcutLabel(modMask, hidKey) {
  const parts = [];
  if (modMask & ModifierBits.L_Ctrl) parts.push("Ctrl");
  if (modMask & ModifierBits.L_Alt) parts.push("Alt");
  if (modMask & ModifierBits.L_Shift) parts.push("Shift");
  if (modMask & ModifierBits.L_GUI) parts.push("Win");
  const key = HID_USAGE_TO_KEY[hidKey] ?? (hidKey ? `Key(${hidKey})` : "");
  if (key) parts.push(key);
  return parts.join(" + ") || "None";
}

// ---------- RGB Lighting ----------

const WAVE_SPEED_MAP = { 6: 128, 5: 108, 4: 88, 3: 68, 2: 48, 1: 28 };
const WAVE_SPEED_REV = { 128: 6, 108: 5, 88: 4, 68: 3, 48: 2, 28: 1 };

export function encodeGetLightEffect(target = DeviceTarget.Mouse, rgbBytes = 21) {
  return buildCommandPacket({ target, len: 5 + rgbBytes, cat: CmdCategory.Light, cmd: 128, args: [1] });
}

export function decodeLightEffect(resp) {
  const off = detectResponseHeaderOffset(resp, 128, CmdCategory.Light);
  if (off === -1) return { mode: 0, effect: 0, dir: 0, speed: 3, r: 255, g: 128, b: 0 };
  const mode = resp[off + 7];
  const effect = resp[off + 8];
  const dir = resp[off + 9];
  const rawSpeed = resp[off + 10];
  let r = resp[off + 11];
  let g = resp[off + 12];
  let b = resp[off + 13];
  if (effect === 2 && r === 0 && g === 0 && b === 0) {
    r = 116; g = 59; b = 188;
  }
  let speed = 7 - rawSpeed;
  if (effect === 2) {
    // Hardware echoes either the encoded WAVE_SPEED_MAP byte (128..28) or (7 - hwSpeed) & 0xff (135..235).
    speed = WAVE_SPEED_REV[rawSpeed] ?? WAVE_SPEED_REV[(7 - rawSpeed) & 0xff] ?? 4;
  } else {
    speed = 7 - rawSpeed;
  }
  speed = Math.max(1, Math.min(6, speed));
  return { mode, effect, dir, speed, r, g, b };
}

export function encodeSetLightEffect(target, { mode = 0, effect = 4, dir = 0, speed = 3, r = 255, g = 128, b = 0 }) {
  const effDir = effect === 2 ? 1 : dir;
  let hwSpeed = speed;
  if (effect === 2) {
    hwSpeed = WAVE_SPEED_MAP[speed] ?? 88;
  }
  const args = [1, mode, effect, effDir, 7 - hwSpeed, r, g, b];
  return buildCommandPacket({ target, len: 5 + 3, cat: CmdCategory.Light, cmd: 0, args });
}

export function encodeGetLightness(target, zone = 1) {
  return buildCommandPacket({ target, len: 3, cat: CmdCategory.Light, cmd: 130, args: [1, zone] });
}

export function decodeLightness(resp) {
  const off = detectResponseHeaderOffset(resp, 130, CmdCategory.Light);
  if (off === -1) return 100;
  return Math.min(100, Math.max(0, Math.ceil((resp[off + 8] * 100) / 255)));
}

export function encodeSetLightness(target, zone, percent) {
  const raw = Math.round(Math.max(0, Math.min(100, percent)) * 255 / 100);
  return buildCommandPacket({ target, len: 3, cat: CmdCategory.Light, cmd: 2, args: [1, zone, raw] });
}

// ---------- Macros ----------

/**
 * Macro event item format:
 * `{ kind: 'key-down'|'key-up'|'mouse-down'|'mouse-up'|'wheel'|'delay', key?: string, button?: 'Left'|'Right'|'Middle'|'Backward'|'Forward', dir?: 'up'|'down', ms?: number }`
 */
export function encodeMacroEvents(events) {
  const bytes = [];
  let mouseMask = 0;
  const mouseBit = { Left: 1, Right: 2, Middle: 4, Backward: 8, Forward: 16 };

  for (const ev of events) {
    if (ev.kind === "key-down" || ev.kind === "key-up") {
      const isDown = ev.kind === "key-down";
      if (isModifierKeyName(ev.key)) {
        bytes.push(isDown ? 9 : 10, MODIFIER_LABEL_TO_BIT[ev.key]);
      } else {
        bytes.push(isDown ? 2 : 3, KEY_TO_HID_USAGE[ev.key] ?? 0);
      }
    } else if (ev.kind === "mouse-down" || ev.kind === "mouse-up") {
      const bit = mouseBit[ev.button] ?? 1;
      if (ev.kind === "mouse-down") mouseMask |= bit;
      else mouseMask &= ~bit;
      bytes.push(1, mouseMask);
    } else if (ev.kind === "wheel") {
      bytes.push(16, ev.dir === "down" ? 255 : 1);
    } else if (ev.kind === "delay") {
      const ms = Math.max(1, Math.round(ev.ms ?? 10)) >>> 0;
      if (ms <= 255) {
        bytes.push(32, ms);
      } else if (ms <= 65535) {
        bytes.push(33, (ms >> 8) & 0xff, ms & 0xff);
      } else if (ms <= 16777215) {
        bytes.push(34, (ms >> 16) & 0xff, (ms >> 8) & 0xff, ms & 0xff);
      } else {
        bytes.push(35, (ms >>> 24) & 0xff, (ms >> 16) & 0xff, (ms >> 8) & 0xff, ms & 0xff);
      }
    }
  }
  return new Uint8Array(bytes);
}

const MOD_BIT_TO_LABEL = Object.fromEntries(
  Object.entries(MODIFIER_LABEL_TO_BIT)
    .filter(([k]) => !k.endsWith("GUI"))
    .map(([k, v]) => [v, k])
);

const MOUSE_BIT_TO_NAME = {
  1: "Left",
  2: "Right",
  4: "Middle",
  8: "Backward",
  16: "Forward",
};

export function decodeMacroEvents(rawBytes) {
  const events = [];
  let mouseMask = 0;
  let i = 0;
  const len = rawBytes.length;

  while (i < len) {
    const op = rawBytes[i];
    if (op === 2 && i + 1 < len) {
      events.push({ kind: "key-down", key: HID_USAGE_TO_KEY[rawBytes[i + 1]] ?? `Key(${rawBytes[i + 1]})` });
      i += 2;
    } else if (op === 3 && i + 1 < len) {
      events.push({ kind: "key-up", key: HID_USAGE_TO_KEY[rawBytes[i + 1]] ?? `Key(${rawBytes[i + 1]})` });
      i += 2;
    } else if (op === 9 && i + 1 < len) {
      events.push({ kind: "key-down", key: MOD_BIT_TO_LABEL[rawBytes[i + 1]] ?? "LCtrl" });
      i += 2;
    } else if (op === 10 && i + 1 < len) {
      events.push({ kind: "key-up", key: MOD_BIT_TO_LABEL[rawBytes[i + 1]] ?? "LCtrl" });
      i += 2;
    } else if (op === 1 && i + 1 < len) {
      const nextMask = rawBytes[i + 1];
      const delta = nextMask ^ mouseMask;
      const isDown = (nextMask & delta) !== 0;
      const btn = MOUSE_BIT_TO_NAME[delta] ?? "Left";
      events.push({ kind: isDown ? "mouse-down" : "mouse-up", button: btn });
      mouseMask = nextMask;
      i += 2;
    } else if (op === 16 && i + 1 < len) {
      events.push({ kind: "wheel", dir: rawBytes[i + 1] === 1 ? "up" : "down" });
      i += 2;
    } else if (op === 32 && i + 1 < len) {
      events.push({ kind: "delay", ms: rawBytes[i + 1] });
      i += 2;
    } else if (op === 33 && i + 2 < len) {
      events.push({ kind: "delay", ms: (rawBytes[i + 1] << 8) + rawBytes[i + 2] });
      i += 3;
    } else if (op === 34 && i + 3 < len) {
      events.push({ kind: "delay", ms: (rawBytes[i + 1] << 16) + (rawBytes[i + 2] << 8) + rawBytes[i + 3] });
      i += 4;
    } else if (op === 35 && i + 4 < len) {
      events.push({
        kind: "delay",
        ms: ((rawBytes[i + 1] << 24) >>> 0) + (rawBytes[i + 2] << 16) + (rawBytes[i + 3] << 8) + rawBytes[i + 4],
      });
      i += 5;
    } else {
      break;
    }
  }
  return events;
}

// ---------- Pairing / RF Address ----------

export function decodeIp4Addr(resp, cmd) {
  const off = detectResponseHeaderOffset(resp, cmd, CmdCategory.System);
  if (off === -1) return "0.0.0.0";
  return `${resp[off + 6]}.${resp[off + 7]}.${resp[off + 8]}.${resp[off + 9]}`;
}

export function encodeIp4AddrSet(target, cmd, addr) {
  const parts = String(addr).split(".").map((n) => parseInt(n, 10) & 0xff);
  return buildCommandPacket({ target, len: 4, cat: CmdCategory.System, cmd, args: parts.slice(0, 4) });
}

export function encodeWriteMousePidToDongle(target, vid, pid) {
  return buildCommandPacket({
    target,
    len: 6,
    cat: CmdCategory.System,
    cmd: 11,
    args: [2, 1, (vid >> 8) & 0xff, vid & 0xff, (pid >> 8) & 0xff, pid & 0xff],
  });
}

// ---------- LCD Image Conversion & Packetizer ----------

export function rgbaToRgb565BigEndian(rgba, width, height) {
  const out = new Uint8Array(width * height * 2);
  let k = 0;
  for (let i = 0; i < width * height; i++) {
    const p = i * 4;
    const r = rgba[p] >> 3;
    const g = rgba[p + 1] >> 2;
    const b = rgba[p + 2] >> 3;
    const rgb565 = (r << 11) | (g << 5) | b;
    out[k++] = (rgb565 >> 8) & 0xff;
    out[k++] = rgb565 & 0xff;
  }
  return out;
}

export function detectImageTypeFromBytes(bytes, mime = "") {
  if (mime === "image/gif" || (bytes?.length >= 3 && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46)) {
    return 4; // GIF
  }
  if (mime === "image/jpeg" || (bytes?.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xd8)) {
    return 3; // JPEG
  }
  return 2; // PNG/raw/RGB565 per BEAST X V2 vs 1 for circular LCD
}

export function buildLcdImageFrames({ target = 0, width, height, imageType, payload, is512 = true }) {
  const chunkSize = is512 ? 496 : 32;
  const pktLen = is512 ? REPORT_SIZE_512 : REPORT_SIZE_64;
  const frames = [];

  // Header frame
  const header = new Uint8Array(pktLen);
  header[2] = target;
  header[3] = 13;
  header[4] = CmdCategory.Lcd;
  header[5] = 0;
  // Offset = 0
  header[10] = payload.length & 0xff;
  header[11] = (payload.length >> 8) & 0xff;
  header[12] = (payload.length >> 16) & 0xff;
  header[13] = (payload.length >> 24) & 0xff;
  header[14] = width & 0xff;
  header[15] = (width >> 8) & 0xff;
  header[16] = height & 0xff;
  header[17] = (height >> 8) & 0xff;
  header[18] = imageType & 0xff;
  frames.push(header);

  for (let offset = 0; offset < payload.length; offset += chunkSize) {
    const slice = payload.subarray(offset, offset + chunkSize);
    const frame = new Uint8Array(pktLen);
    const addr = 9 + offset;
    frame[2] = target;
    frame[3] = Math.min(4 + slice.length, 255);
    frame[4] = CmdCategory.Lcd;
    frame[5] = 0;
    frame[6] = addr & 0xff;
    frame[7] = (addr >> 8) & 0xff;
    frame[8] = (addr >> 16) & 0xff;
    frame[9] = (addr >> 24) & 0xff;
    frame.set(slice, 10);
    frames.push(frame);
  }
  return frames;
}

// ---------- Intel HEX & DFU Firmware Framing ----------

/**
 * Parse Intel HEX firmware text into fixed-size 0xFF-filled pages starting at segment offsets.
 * @param {string} hexText
 * @param {{ pageSize?: number }} [opts]
 * @returns {{ minAddr: number, maxAddr: number, totalBytes: number, pages: Array<{ address: number, data: Uint8Array }> }}
 */
export function parseIntelHex(hexText, opts = {}) {
  const pageSize = opts.pageSize ?? 512;
  let upperBase = 0;
  const segments = [];
  let minAddr = Infinity;
  let maxAddr = 0;

  for (const rawLine of String(hexText).split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || !line.startsWith(":")) continue;
    const len = parseInt(line.slice(1, 3), 16);
    const addr = parseInt(line.slice(3, 7), 16);
    const recType = parseInt(line.slice(7, 9), 16);

    let checksum = 0;
    for (let i = 1; i < line.length - 2; i += 2) {
      checksum = (checksum + parseInt(line.slice(i, i + 2), 16)) & 0xff;
    }
    const expectedCs = parseInt(line.slice(-2), 16);
    if (((checksum + expectedCs) & 0xff) !== 0) {
      throw new Error(`Intel HEX checksum mismatch at line: ${line.slice(0, 20)}`);
    }

    if (recType === 0x04) {
      upperBase = parseInt(line.slice(9, 13), 16) << 16;
    } else if (recType === 0x02) {
      upperBase = parseInt(line.slice(9, 13), 16) << 4;
    } else if (recType === 0x00) {
      const fullAddr = (upperBase + addr) >>> 0;
      const data = new Uint8Array(len);
      for (let i = 0; i < len; i++) {
        data[i] = parseInt(line.slice(9 + i * 2, 11 + i * 2), 16);
      }
      if (fullAddr < minAddr) minAddr = fullAddr;
      if (fullAddr + len > maxAddr) maxAddr = fullAddr + len;
      segments.push({ address: fullAddr, data });
    } else if (recType === 0x01) {
      break;
    }
  }

  if (segments.length === 0) {
    return { minAddr: 0, maxAddr: 0, totalBytes: 0, pages: [] };
  }

  const pageMap = new Map();
  for (const seg of segments) {
    for (let i = 0; i < seg.data.length; i++) {
      const byteAddr = seg.address + i;
      const pageBase = Math.floor(byteAddr / pageSize) * pageSize;
      let page = pageMap.get(pageBase);
      if (!page) {
        page = new Uint8Array(pageSize);
        page.fill(0xff);
        pageMap.set(pageBase, page);
      }
      page[byteAddr - pageBase] = seg.data[i];
    }
  }

  const pages = Array.from(pageMap.entries())
    .sort((a, b) => a[0] - b[0])
    .map(([address, data]) => ({ address, data }));

  return { minAddr, maxAddr, totalBytes: maxAddr - minAddr, pages };
}

/**
 * Decode hardware Input Report (`reportId === 0x04`) notifications emitted live by mouse/dongle.
 * Matches every `04 XX` event type observed in firmware (`SW()` handler).
 * @param {number} reportId
 * @param {Uint8Array} payload Bytes from WebHID `event.data`
 * @returns {{ type: string, [key: string]: any } | null}
 */
export function decodeInputNotification(reportId, payload) {
  if (!payload || payload.length < 2) return null;
  // WebHID `event.data` excludes reportId, while raw HID dumps may include leading `0x04`
  let s = payload;
  if (reportId === 4 && payload[0] !== 4) {
    s = new Uint8Array(payload.length + 1);
    s[0] = 4;
    s.set(payload, 1);
  }
  if (s[0] !== 4) return null;

  switch (s[1]) {
    case 1:
      return {
        type: "dpi",
        stage: s[2],
        x: (s[3] << 8) + s[4],
        y: (s[5] << 8) + s[6],
      };
    case 4:
      return {
        type: "dpi",
        stage: s[3],
        x: (s[4] << 8) + s[5],
        y: (s[6] << 8) + s[7],
      };
    case 2:
      return { type: "profile", profileId: s[2] };
    case 3: {
      if (s[3] <= 0) return null;
      const charging = s[4] === 1;
      const percent = charging && s[3] >= 100 ? 99 : s[3];
      return { type: "battery", percent, charging };
    }
    case 6:
      return { type: "link", connected: s[2] === 1 };
    case 7:
      return { type: "lod", mm: decodeLodByteToMm(s[2]), isCustomMultiGear: s[3] === 11 };
    case 8:
      return { type: "pollingRate", hz: pollingRateCodeToHz(s[2]) };
    case 13:
      return { type: "hyperMode", hyper: s[2] === 1, tracking20k: s[3] === 1 };
    case 15:
      return { type: "motionSync", enabled: s[2] === 1 };
    case 16:
      return { type: "rippleControl", enabled: s[2] === 1 };
    case 17:
      return { type: "angleSnap", enabled: s[2] === 1 };
    case 20: {
      const sec = (s[3] << 8) + s[4];
      return { type: "sleepTime", seconds: sec === 65535 || sec === 65280 ? -1 : sec };
    }
    case 21:
      return { type: "debounce", ms: s[3] };
    case 33:
      return { type: "audioDpi", x: (s[2] << 8) + s[3], y: (s[4] << 8) + s[5] };
    case 34:
      return { type: "buttonCombine", enabled: s[2] === 1 };
    case 35:
      return { type: "dpiXY", enabled: s[2] === 1 };
    case 40:
      return { type: "angleTune", degrees: s[2] > 30 ? s[2] - 256 : s[2] };
    case 41:
      return {
        type: "adaptivePreview",
        speed: Math.round(((s[2] << 8) + s[3]) / 100),
        ratio: Number((((s[4] << 8) + s[5]) / 100).toFixed(2)),
      };
    case 43:
      return { type: "lcdDefaultScreen", index: s[2] };
    default:
      return { type: "raw", subCmd: s[1], bytes: Array.from(s.slice(0, 12)) };
  }
}
