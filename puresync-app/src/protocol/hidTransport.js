/**
 * @fileoverview High-performance serialized WebHID transport layer with adaptive backoff polling,
 * composite interface matching, live input report subscription, and zero main-thread busy-waits.
 */

import { HidCommandQueue } from "./hidQueue.js";
import * as codec from "./hidCodec.js";
import {
  CmdCategory,
  DeviceTarget,
  INPUT_REPORT_ID,
  REPORT_SIZE_512,
  REPORT_SIZE_64,
  RESPONSE_MAGIC,
  isAllowedWlMouseVid,
} from "./constants.js";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Compute total feature report byte size of a HID collection.
 * @param {HIDCollectionInfo} collection
 * @returns {number}
 */
export function getCollectionFeatureByteLength(collection) {
  if (!collection?.featureReports?.length) return 0;
  let maxBytes = 0;
  for (const rep of collection.featureReports) {
    if (!rep?.items) continue;
    let bits = 0;
    for (const item of rep.items) {
      bits += (item.reportSize || 0) * (item.reportCount || 0);
    }
    const bytes = Math.ceil(bits / 8);
    if (bytes > maxBytes) maxBytes = bytes;
  }
  return maxBytes;
}

/**
 * Inspect an array of HIDDevice objects sharing a VID/PID and select the optimal interfaces:
 * - `cmdDevice`: 64-byte feature report command channel
 * - `lcdDevice`: 512-byte feature report channel (for BEAST X V2 / dual-MCU LCD & DFU)
 * - `inputDevice`: interface carrying `inputReport` `reportId === 4` for push telemetry
 * @param {HIDDevice[]} devices
 */
export function selectCompositeInterfaces(devices) {
  const safeDevices = (devices || []).filter(
    (d) => d && (d.vendorId === undefined || isAllowedWlMouseVid(d.vendorId))
  );
  let cmdDevice = null;
  let fallbackCmd64 = null;
  let lcdDevice = null;
  let inputDevice = null;

  let fallbackInputDevice = null;

  for (const dev of safeDevices) {
    const cols = dev?.collections || [];
    let has64 = false;
    let has512 = false;
    let hasInput4 = false;
    let hasVendorPage = false;

    for (const col of cols) {
      const fLen = getCollectionFeatureByteLength(col);
      if (fLen === REPORT_SIZE_512) has512 = true;
      else if (fLen === REPORT_SIZE_64) has64 = true;

      if (typeof col.usagePage === "number" && col.usagePage >= 0xff00) {
        hasVendorPage = true;
      }

      if (col.inputReports?.some((r) => r.reportId === INPUT_REPORT_ID)) {
        hasInput4 = true;
      }
    }

    if (hasInput4) {
      if (!has512 && !inputDevice) inputDevice = dev;
      else if (!fallbackInputDevice) fallbackInputDevice = dev;
    }
    if (has512 && !lcdDevice) lcdDevice = dev;
    if (has64 && !has512) {
      if (hasVendorPage && !cmdDevice) cmdDevice = dev;
      else if (!fallbackCmd64) fallbackCmd64 = dev;
    }
  }

  if (!cmdDevice) cmdDevice = fallbackCmd64;
  if (!inputDevice) inputDevice = fallbackInputDevice;

  if (!cmdDevice) {
    // Only fall back to collections that actually carry a non-512B Feature Report (or synthetic devices without collections).
    // Never select Boot Mouse (0x0001) or Keyboard/Consumer collections that have 0 feature reports!
    cmdDevice =
      safeDevices.find((d) => {
        const cols = d.collections;
        if (!cols || cols.length === 0) return true;
        const hasAnyFeature = cols.some((c) => getCollectionFeatureByteLength(c) > 0);
        const has512 = cols.some((c) => getCollectionFeatureByteLength(c) === REPORT_SIZE_512);
        return hasAnyFeature && !has512;
      }) ?? null;
  }

  return { cmdDevice, lcdDevice, inputDevice };
}

const hidOpenLocks = new WeakMap();

async function safeOpenHidDevice(dev) {
  if (!dev || dev.opened) return;
  let pending = hidOpenLocks.get(dev);
  if (!pending) {
    pending = (async () => {
      try {
        if (!dev.opened) await dev.open();
      } finally {
        hidOpenLocks.delete(dev);
      }
    })();
    hidOpenLocks.set(dev, pending);
  }
  await pending;
}

export class WLMouseHidTransport {
  /**
   * @param {{
   *   cmdDevice: { opened?: boolean, open: () => Promise<void>, close?: () => Promise<void>, sendFeatureReport: (id: number, data: BufferSource) => Promise<void>, receiveFeatureReport: (id: number) => Promise<DataView>, vendorId?: number, productId?: number, productName?: string },
   *   lcdDevice?: any,
   *   inputDevice?: any,
   *   isNewProtocol?: boolean,
   *   queue?: HidCommandQueue,
   *   initialSettleMs?: number,
   *   retryBackoffMs?: number[],
   * }} opts
   */
  constructor(opts) {
    const vid = opts?.cmdDevice?.vendorId;
    if ((vid !== undefined && !isAllowedWlMouseVid(vid))) {
      throw new Error(`Refusing to open non-WLMouse HID device (VID=0x${Number(vid).toString(16)})`);
    }
    this.cmdDevice = opts.cmdDevice;
    this.lcdDevice = opts.lcdDevice ?? null;
    this.inputDevice = opts.inputDevice ?? null;
    this.isNewProtocol = opts.isNewProtocol ?? true;
    this.queue = opts.queue ?? new HidCommandQueue();
    this.initialSettleMs = opts.initialSettleMs ?? 3;
    this.retryBackoffMs = opts.retryBackoffMs ?? [2, 4, 6, 10, 14, 18, 22, 26, 30, 30, 30, 30];
    this._listeners = new Set();
    this._boundInputHandler = null;
    this.closed = false;
  }

  get vendorId() {
    return this.cmdDevice?.vendorId ?? 0;
  }

  get productId() {
    return this.cmdDevice?.productId ?? 0;
  }

  get productName() {
    return this.cmdDevice?.productName ?? "";
  }

  hasLcd512() {
    return Boolean(this.lcdDevice);
  }

  async ensureOpen() {
    await safeOpenHidDevice(this.cmdDevice);
    await safeOpenHidDevice(this.lcdDevice);
    await safeOpenHidDevice(this.inputDevice);
    this._attachInputListener();
  }

  async close() {
    this.closed = true;
    this._cachedSlkFwLabel = "";
    this.queue.clearAll("Transport closed");
    if (this.inputDevice && this._boundInputHandler && typeof this.inputDevice.removeEventListener === "function") {
      this.inputDevice.removeEventListener("inputreport", this._boundInputHandler);
    }
    this._boundInputHandler = null;
  }

  onNotification(cb) {
    this._listeners.add(cb);
    return () => this._listeners.delete(cb);
  }

  _attachInputListener() {
    if (!this.inputDevice || this._boundInputHandler) return;
    if (typeof this.inputDevice.addEventListener !== "function") return;
    this._boundInputHandler = (event) => {
      const view = event.data;
      const bytes = new Uint8Array(view.buffer, view.byteOffset, view.byteLength);
      this.queue.recordTrace({ dir: "EVT", channel: "IN4", bytes, note: `reportId=${event.reportId}` });
      const parsed = codec.decodeInputNotification(event.reportId, bytes);
      if (parsed) {
        for (const cb of this._listeners) {
          try {
            cb(parsed);
          } catch (err) {
            console.error("HID notification listener error:", err);
          }
        }
      }
    };
    this.inputDevice.addEventListener("inputreport", this._boundInputHandler);
  }

  /**
   * Low-level serialized Feature Report 0 transaction with adaptive polling backoff and header matching.
   * Eliminates mailbox corruption and fixed 30-200ms sleep penalties.
   *
   * @param {Uint8Array} req
   * @param {{ priority?: 'critical'|'high'|'normal'|'low', label?: string, coalesceKey?: string, use512?: boolean, initialDelayMs?: number, maxAttempts?: number, expectAck?: boolean }} [opts]
   * @returns {Promise<Uint8Array>}
   */
  transact(req, opts = {}) {
    const priority = opts.priority ?? "normal";
    const label = opts.label ?? `cmd:${req[4]}/${req[5]}`;
    const coalesceKey = opts.coalesceKey ?? null;
    const use512 = opts.use512 ?? false;
    const expectAck = opts.expectAck ?? true;
    const dev = use512 ? this.lcdDevice : this.cmdDevice;

    return this.queue.enqueue(
      async () => {
        if (this.closed || !dev) {
          throw new Error(`HID interface unavailable for ${label}`);
        }
        await safeOpenHidDevice(dev);

        const ch = use512 ? "512" : "64";
        this.queue.recordTrace({ dir: "TX", channel: ch, bytes: req, note: label });
        await dev.sendFeatureReport(0, req);

        if (!expectAck) {
          await sleep(opts.initialDelayMs ?? this.initialSettleMs);
          return new Uint8Array(req.length);
        }

        const initialWait = opts.initialDelayMs ?? this.initialSettleMs;
        if (initialWait > 0) await sleep(initialWait);

        const maxAttempts = opts.maxAttempts ?? this.retryBackoffMs.length;
        let lastResp = new Uint8Array(req.length);
        let retransmitUsed = false;

        for (let attempt = 0; attempt < maxAttempts; attempt++) {
          let view;
          try {
            view = await dev.receiveFeatureReport(0);
          } catch {
            const backoff = this.retryBackoffMs[Math.min(attempt, this.retryBackoffMs.length - 1)];
            await sleep(backoff);
            continue;
          }

          lastResp = new Uint8Array(view.buffer, view.byteOffset, view.byteLength);
          if (codec.isAckMatchingRequest(req, lastResp)) {
            this.queue.recordTrace({ dir: "RX", channel: ch, bytes: lastResp, note: `${label} (try ${attempt + 1})` });
            return lastResp;
          }

          // Check magic with command match ignoring category byte on quirks (e.g. legacy firmware cmds)
          if (req[4] !== CmdCategory.SensorLock) {
            const off = codec.detectResponseHeaderOffset(lastResp, req[5]);
            if (off !== -1 && (req[4] === 0 || lastResp[off + 4] === req[4])) {
              this.queue.recordTrace({ dir: "RX", channel: ch, bytes: lastResp, note: `${label} (try ${attempt + 1})` });
              return lastResp;
            }
          }

          // If MCU reported an error code > 0xA1 (device busy/rejected), re-issue SET once after short pause;
          // if MCU deterministically responds 0xA3 (Unknown Category/Op) matching our request, return immediately.
          const statusOff = lastResp[1] >= RESPONSE_MAGIC ? 1 : lastResp[0] >= RESPONSE_MAGIC ? 0 : -1;
          if (statusOff !== -1 && lastResp[statusOff] === 0xa3 && lastResp[statusOff + 4] === req[4] && lastResp[statusOff + 5] === req[5]) {
            this.queue.recordTrace({ dir: "RX", channel: ch, bytes: lastResp, note: `${label} (unsupported 0xA3)` });
            return lastResp;
          }
          if (statusOff !== -1 && lastResp[statusOff] > RESPONSE_MAGIC && !retransmitUsed) {
            retransmitUsed = true;
            await sleep(8);
            this.queue.recordTrace({ dir: "TX", channel: ch, bytes: req, note: `${label} (retry)` });
            await dev.sendFeatureReport(0, req);
          }

          const backoff = this.retryBackoffMs[Math.min(attempt, this.retryBackoffMs.length - 1)];
          await sleep(backoff);
        }

        this.queue.recordTrace({ dir: "RX", channel: ch, bytes: lastResp, note: `${label} (timeout)` });
        return lastResp;
      },
      { priority, label, coalesceKey }
    );
  }

  // ---------- High-Level Protocol Methods ----------

  async getFirmwareVersion(target = DeviceTarget.Mouse, priority = "normal") {
    const req = codec.encodeGetFirmwareVersion(target);
    const resp = await this.transact(req, { priority, label: `getFW(${target})`, initialDelayMs: 6 });
    return codec.decodeFirmwareVersion(resp);
  }

  async getFirmwareInfo(target = DeviceTarget.Mouse, priority = "normal") {
    const req = codec.encodeGetFirmwareVersion(target);
    const resp = await this.transact(req, { priority, label: `getFWInfo(${target})`, initialDelayMs: 6 });
    return codec.decodeFirmwareInfo(resp);
  }

  async getBattery(priority = "low") {
    const req = codec.encodeGetBattery();
    const resp = await this.transact(req, { priority, label: "getBattery", initialDelayMs: 4 });
    return codec.decodeBattery(resp);
  }

  async getEID(priority = "normal") {
    const req = codec.encodeGetEID();
    const resp = await this.transact(req, { priority, label: "getEID", initialDelayMs: 4 });
    return codec.decodeEID(resp);
  }

  async getReceiverEID(target = DeviceTarget.ReceiverAlt) {
    const req = codec.encodeGetReceiverEID(target);
    const resp = await this.transact(req, { priority: "normal", label: "getReceiverEID", initialDelayMs: 4 });
    return codec.decodeReceiverEID(resp);
  }

  async getSerialNumber() {
    const req = codec.encodeGetSerialNumber();
    const resp = await this.transact(req, { priority: "normal", label: "getSN", initialDelayMs: 4 });
    return codec.decodeSerialNumber(resp);
  }

  async getDevicePidVid() {
    const req = codec.encodeGetDevicePidVid();
    const resp = await this.transact(req, { priority: "normal", label: "getDevicePidVid" });
    return codec.decodeDevicePidVid(resp);
  }

  async getProfileId() {
    const req = codec.encodeGetProfileId();
    const resp = await this.transact(req, { priority: "normal", label: "getProfileId" });
    return codec.decodeProfileId(resp) || 1;
  }

  async setProfileId(profileId) {
    const req = codec.encodeSetProfileId(profileId);
    await this.transact(req, { priority: "high", label: `setProfileId(${profileId})`, initialDelayMs: 6 });
  }

  async getProfileCount() {
    const req = codec.encodeGetProfileList();
    const resp = await this.transact(req, { priority: "normal", label: "getProfileCount" });
    return codec.decodeProfileCount(resp) || 4;
  }

  async getProfileName(profileId) {
    const req = codec.encodeGetProfileName(profileId);
    const resp = await this.transact(req, { priority: "normal", label: `getProfileName(${profileId})` });
    return codec.decodeProfileName(resp);
  }

  async setProfileName(profileId, name) {
    const req = codec.encodeSetProfileName(profileId, name);
    await this.transact(req, { priority: "high", label: `setProfileName(${profileId})` });
  }

  async resetProfile(profileId) {
    const req = codec.encodeResetProfile(profileId);
    await this.transact(req, { priority: "high", label: `resetProfile(${profileId})`, initialDelayMs: 12 });
  }

  async factoryReset(target = DeviceTarget.Mouse, mode = 1) {
    const req = codec.encodeFactoryResetDevice(target, mode);
    await this.transact(req, { priority: "critical", label: "factoryReset", expectAck: false, initialDelayMs: 40 });
  }

  async getPollingRate(profileId) {
    const req = codec.encodeGetPollingRate(profileId, this.isNewProtocol);
    const resp = await this.transact(req, { priority: "normal", label: "getPollingRate" });
    return codec.decodePollingRate(resp, this.isNewProtocol);
  }

  async setPollingRate(profileId, hz) {
    const req = codec.encodeSetPollingRate(profileId, hz, this.isNewProtocol);
    await this.transact(req, { priority: "high", label: `setPollingRate(${hz})`, coalesceKey: "polling-rate" });
  }

  async getLod(profileId) {
    const req = codec.encodeGetLod(profileId, this.isNewProtocol);
    const resp = await this.transact(req, { priority: "normal", label: "getLod" });
    return codec.decodeLod(resp, this.isNewProtocol);
  }

  async setLod(profileId, mm, multiGear = 0) {
    const req = codec.encodeSetLod(profileId, mm, multiGear, this.isNewProtocol);
    await this.transact(req, { priority: "high", label: `setLod(${mm})`, coalesceKey: "lod" });
  }

  async getDebounce(profileId) {
    const req = codec.encodeGetDebounce(profileId);
    const resp = await this.transact(req, { priority: "normal", label: "getDebounce" });
    return codec.decodeDebounce(resp);
  }

  async setDebounce(profileId, ms) {
    const req = codec.encodeSetDebounce(profileId, ms);
    await this.transact(req, { priority: "high", label: `setDebounce(${ms})`, coalesceKey: "debounce" });
  }

  async getSleepTime(profileId) {
    const req = codec.encodeGetSleepTime(profileId, this.isNewProtocol);
    const resp = await this.transact(req, { priority: "normal", label: "getSleepTime" });
    return codec.decodeSleepTime(resp, this.isNewProtocol);
  }

  async setSleepTime(profileId, seconds) {
    const req = codec.encodeSetSleepTime(profileId, seconds, this.isNewProtocol);
    await this.transact(req, { priority: "high", label: `setSleepTime(${seconds})`, coalesceKey: "sleep-time" });
  }

  async getSensorFlag(key, profileId) {
    const req = codec.encodeGetSensorBool(key, profileId, this.isNewProtocol);
    const resp = await this.transact(req, { priority: "normal", label: `get${key}` });
    return codec.decodeSensorBool(key, resp, this.isNewProtocol);
  }

  async setSensorFlag(key, profileId, enabled) {
    const req = codec.encodeSetSensorBool(key, profileId, enabled, this.isNewProtocol);
    await this.transact(req, { priority: "high", label: `set${key}(${enabled})`, coalesceKey: `flag-${key}` });
  }

  async getDpiIndicator() {
    const req = codec.encodeGetDpiIndicator();
    const resp = await this.transact(req, { priority: "normal", label: "getDpiIndicator" });
    return codec.decodeDpiIndicator(resp);
  }

  async setDpiIndicator(enabled) {
    const req = codec.encodeSetDpiIndicator(enabled);
    await this.transact(req, { priority: "high", label: `setDpiIndicator(${enabled})` });
  }

  async getButtonCombine(profileId) {
    const req = codec.encodeGetButtonCombine(profileId, this.isNewProtocol);
    const resp = await this.transact(req, { priority: "normal", label: "getButtonCombine" });
    return codec.decodeButtonCombine(resp, this.isNewProtocol);
  }

  async setButtonCombine(profileId, enabled) {
    const req = codec.encodeSetButtonCombine(profileId, enabled, this.isNewProtocol);
    await this.transact(req, { priority: "high", label: `setButtonCombine(${enabled})` });
  }

  async getAngleTune(profileId) {
    const req = codec.encodeGetAngleTune(profileId, this.isNewProtocol);
    const resp = await this.transact(req, { priority: "normal", label: "getAngleTune" });
    return codec.decodeAngleTune(resp, this.isNewProtocol);
  }

  async setAngleTune(profileId, deg) {
    const req = codec.encodeSetAngleTune(profileId, deg, this.isNewProtocol);
    await this.transact(req, { priority: "high", label: `setAngleTune(${deg})`, coalesceKey: "angle-tune" });
  }

  async getSensorCog(profileId) {
    const req = codec.encodeGetSensorCog(profileId);
    const resp = await this.transact(req, { priority: "normal", label: "getSensorCog" });
    return codec.decodeSensorCog(resp);
  }

  async setSensorCog(profileId, x, y) {
    const req = codec.encodeSetSensorCog(profileId, x, y);
    await this.transact(req, { priority: "high", label: `setSensorCog(${x},${y})`, coalesceKey: "sensor-cog" });
  }

  // ---------- SensorLock (SLK5 · Category 0xFE) ----------

  sensorLockTarget() {
    // Direct USB-C Beast X V2 (0xA857) dispatches Category 0xFE on devId=0;
    // 8K Wireless Dongle (0xA856) forwards devId=2 over 4 Mbps RF to the mouse MCU.
    return this.productId === 0xa857 ? DeviceTarget.Dongle : DeviceTarget.Mouse;
  }

  _slkDelayMs(wiredMs) {
    return this.productId === 0xa856 ? Math.max(wiredMs, 12) : wiredMs;
  }

  async getSensorLockTelemetry(priority = "normal") {
    const req = codec.encodeGetSensorLockTelemetry(this.sensorLockTarget());
    const resp = await this.transact(req, {
      priority,
      label: "getSensorLockTelemetry",
      initialDelayMs: this._slkDelayMs(3),
    });
    return codec.decodeSensorLockTelemetry(resp);
  }

  async readPawReg(bank, reg, count = 1) {
    const req = codec.encodeReadPawReg(this.sensorLockTarget(), bank, reg, count);
    const resp = await this.transact(req, {
      priority: "high",
      label: `readPawReg(0x${bank.toString(16)}:0x${reg.toString(16)})`,
      initialDelayMs: this._slkDelayMs(3),
    });
    const out = codec.decodeReadPawReg(resp, count);
    if (!out) throw new Error("PAW3955HS register read failed");
    return out;
  }

  async writePawReg(bank, reg, val) {
    const req = codec.encodeWritePawReg(this.sensorLockTarget(), bank, reg, val);
    const resp = await this.transact(req, {
      priority: "high",
      label: `writePawReg(0x${bank.toString(16)}:0x${reg.toString(16)}=0x${val.toString(16)})`,
      initialDelayMs: this._slkDelayMs(3),
    });
    const rb = codec.decodeWritePawReg(resp);
    if (rb === null) throw new Error("PAW3955HS register write failed");
    return rb;
  }

  async configureSensorLock(opts = {}) {
    const req = codec.encodeConfigureSensorLock(this.sensorLockTarget(), opts);
    const resp = await this.transact(req, {
      priority: "high",
      label: `cfgSensorLock(en=${Boolean(opts.enable)})`,
      initialDelayMs: this._slkDelayMs(5),
    });
    if (codec.detectResponseHeaderOffset(resp, 0x02, CmdCategory.SensorLock) === -1) {
      throw new Error("SensorLock configuration command rejected by device");
    }
    return this.getSensorLockTelemetry("high");
  }

  async _applyRawPawTweaks({
    wantMsync = false,
    noSmooth5050 = false,
    noDownshift = false,
    restoreStock = false,
    userMsync = false,
    userRipple = false,
  } = {}) {
    await this.writePawReg(0x0d, 0x48, (restoreStock ? userMsync : wantMsync) ? 0xfd : 0xfc);
    await this.writePawReg(0x0d, 0x4f, restoreStock ? (userRipple ? 0x82 : 0x80) : noSmooth5050 ? 0x00 : 0x80);
    const dsOff = !restoreStock && Boolean(noDownshift);
    await this.writePawReg(0x05, 0x44, dsOff ? 0x44 : 0x04);
    await this.writePawReg(0x00, 0x4e, dsOff ? 0xa4 : 0x4e);
    await this.writePawReg(0x00, 0x4f, dsOff ? 0x0f : 0xfc);
    await this.writePawReg(0x00, 0x51, dsOff ? 0xa4 : 0x4e);
    await this.writePawReg(0x00, 0x52, dsOff ? 0x0f : 0x70);
    await this.writePawReg(0x00, 0x47, 0x01);
    await this.writePawReg(0x00, 0x40, 0x83);
  }

  async applySensorLockMode({
    opticalLock = false,
    syncMode = "shutter-lock", // "puresync-raw" | "sensorlock-20k" | "puresync-msync" | "native-8k" | "native-8k-msync" | "shutter-lock"
    nativeSync = undefined,
    leadUs = null,
    usofSync = true,
    periodUs = 125,
    usofPhaseUs = 28,
    idleStream = false,
    idleSyncLocked = true,
    noSkip = false,
    backupDiv = 3,
    landingMode = 0, // 0 = 12.5 ms (default), 1 = 6.25 ms (2-frame), 2 = 450 ms (stock fallback)
    noSmooth5050 = false,
    noDownshift = false,
    rxAckPll = false,
    ackFirstTryOnly = true,
    ackGainMode = 0,
    lowLatRf = false,
    fastClick = false,
    q16RatioMode = 0, // 0 = 5/6 Exact 20K (54613), 1 = 7/8 Gentle (57344), 2 = 11/12 Light (60075)
    fixedFpsLock = false, // 0x00:0x40 = 0x03 (Fixed FPS) vs 0x83 (Dynamic variable FPS)
    paw0654 = null, // Optional PAW 0x06:0x54 floor override (0x0E=8K stock, 0x08=4K, 0x04=1K)
    motionSync = undefined, // Optional explicit Hardware MotionSync override (0x0D:0x48 = 0xFD vs 0xFC)
  } = {}) {
    const isCustomFreeFps = syncMode === "native-8k" || syncMode === "native-8k-msync";
    const div = Math.max(1, Math.min(255, Math.round(Number(backupDiv) || 3)));
    const custom54 = paw0654 !== null && paw0654 !== undefined ? Number(paw0654) & 0xff : null;
    const fine0654 = custom54 !== null ? custom54 : 0x0e;
    const needExplicit53 =
      isCustomFreeFps ||
      (syncMode === "shutter-lock" && (![1, 2, 3, 6].includes(div) || fine0654 !== 0x0e));
    const fine0653 = needExplicit53 ? div : fine0654 !== 0x0e ? 1 : 0;
    const lm = landingMode === 1 || landingMode === 2 ? landingMode : 0;
    const sdVal = lm === 1 ? 0x02 : lm === 2 ? 0x90 : 0x04;
    const sdR78 = lm === 1 ? 0x0a : 0x01;
    const sdR79 = lm === 1 ? 0x10 : 0x9c;

    if (!this._cachedSlkFwLabel) {
      this._cachedSlkFwLabel = await this.getSensorLockFwLabel("high").catch(() => "");
    }
    const fwLbl = this._cachedSlkFwLabel;
    const labelLooksPureSync = /PureSync/i.test(String(fwLbl || ""));
    if (!labelLooksPureSync && this._cachedNativeSyncSupported === undefined) {
      const stProbe = await this.getNoSkipStats("high").catch(() => null);
      this._cachedNativeSyncSupported = Boolean(stProbe?.supported && (stProbe?.hasR5Stats || stProbe?.hasRawFlags));
    }
    const isPureSyncFw = Boolean(labelLooksPureSync || this._cachedNativeSyncSupported);
    const useNativeSync = nativeSync !== undefined ? Boolean(nativeSync) : isPureSyncFw;

    // PureSync FW (`op_cfg` in Flash Cave) atomically programs all PAW3955HS registers & hooks in
    // 1 single command (< 0.6 ms) without closing `0x07:0x40=0x41` across multi-packet wireless round-trips!
    if (isPureSyncFw && !opticalLock && !idleStream) {
      return this.configureSensorLock({ enable: false });
    }
    if (isPureSyncFw && !opticalLock && idleStream) {
      return this.configureSensorLock({
        enable: true,
        usofSync: Boolean(idleSyncLocked),
        periodUs,
        leadUs: 65,
        trigMode: 0,
        trigBank: 0,
        trigReg: 0,
        trigValA: 0,
        trigValB: 0,
        usofPhaseUs,
        idleStream: true,
        idleSyncLocked: Boolean(idleSyncLocked),
        noSkip: Boolean(noSkip),
        landingMode: lm,
        lowLatRf: Boolean(lowLatRf),
        fastClick: Boolean(fastClick),
      });
    }
    if (isPureSyncFw && opticalLock) {
      const isQ16 = syncMode === "sensorlock-20k";
      const isRawOrMsync =
        isQ16 || isCustomFreeFps || syncMode === "puresync-raw" || syncMode === "puresync-msync";
      const autoLead = isRawOrMsync ? 62 : 60;
      const chosenLead =
        leadUs != null && leadUs >= 30 ? Math.max(30, Math.min(80, Math.round(leadUs))) : autoLead;
      const wantMsync =
        motionSync !== undefined
          ? Boolean(motionSync)
          : syncMode === "puresync-msync" || syncMode === "native-8k-msync";
      const q16Sel = q16RatioMode === 1 ? 1 : q16RatioMode === 2 ? 2 : 0;
      const trigMode = isQ16 ? 5 : isRawOrMsync ? (wantMsync ? 4 : 3) : 2;
      const tel = await this.configureSensorLock({
        enable: true,
        usofSync: Boolean(usofSync),
        periodUs,
        leadUs: chosenLead,
        trigMode,
        trigBank: isRawOrMsync ? 0x00 : 0x07,
        trigReg: isRawOrMsync ? 0x00 : 0x40,
        trigValA: isQ16 ? q16Sel : isRawOrMsync ? 0x00 : 0x41,
        trigValB: isRawOrMsync ? 0x00 : 0x40,
        usofPhaseUs,
        idleStream: Boolean(idleStream),
        idleSyncLocked: Boolean(idleSyncLocked),
        noSkip: Boolean(noSkip),
        backupDiv: isCustomFreeFps ? div : isRawOrMsync ? 1 : div,
        landingMode: lm,
        noSmooth5050: Boolean(noSmooth5050),
        noDownshift: Boolean(noDownshift),
        rxAckPll: Boolean(rxAckPll),
        ackFirstTryOnly: Boolean(ackFirstTryOnly),
        ackGainMode,
        lowLatRf: Boolean(lowLatRf),
        fastClick: Boolean(fastClick),
        fixedFpsLock: Boolean(fixedFpsLock),
        paw0653: fine0653,
        paw0654: fine0654,
      });
      if (wantMsync && trigMode !== 4) {
        await this.writePawReg(0x0d, 0x48, 0xfd).catch(() => {});
      } else if (motionSync === false && trigMode !== 4) {
        await this.writePawReg(0x0d, 0x48, 0xfc).catch(() => {});
      }
      return tel;
    }

    const info0 = await this.configureSensorLock({ enable: false });

    if (!opticalLock && !idleStream) {
      // Restore 100% stock 20,000 fps PAW3955HS scan rate, factory 450 ms landing smoothing, stock downshift + user prefs
      await this.writePawReg(0x07, 0x40, 0x41);
      await this.writePawReg(0x06, 0x53, 0x01);
      await this.writePawReg(0x06, 0x54, 0x0e);
      await this.writePawReg(0x0c, 0x4d, 0x90);
      await this.writePawReg(0x18, 0x54, 0x90);
      await this.writePawReg(0x00, 0x78, 0x01);
      await this.writePawReg(0x00, 0x79, 0x9c);
      await this.writePawReg(0x07, 0x40, 0x40);
      await this._applyRawPawTweaks({ restoreStock: true, userMsync: Boolean(info0.userMsync), userRipple: false });
      return this.getSensorLockTelemetry("high");
    }

    if (opticalLock) {
      const autoLead = syncMode === "shutter-lock" ? 60 : 62;
      const chosenLead =
        leadUs != null && leadUs >= 30 ? Math.max(30, Math.min(80, Math.round(leadUs))) : autoLead;

      if (isCustomFreeFps || syncMode === "puresync-raw" || syncMode === "puresync-msync") {
        const wantMsync = syncMode === "puresync-msync" || syncMode === "native-8k-msync";
        const leg53 = isCustomFreeFps ? div : 0x01;
        await this.writePawReg(0x07, 0x40, 0x41);
        await this.writePawReg(0x06, 0x53, leg53);
        await this.writePawReg(0x06, 0x54, fine0654);
        await this.writePawReg(0x0c, 0x4d, sdVal);
        await this.writePawReg(0x18, 0x54, sdVal);
        await this.writePawReg(0x00, 0x78, sdR78);
        await this.writePawReg(0x00, 0x79, sdR79);
        await this.writePawReg(0x07, 0x40, 0x40);

        const tel = await this.configureSensorLock({
          enable: true,
          usofSync: Boolean(usofSync),
          periodUs,
          leadUs: chosenLead,
          trigMode: useNativeSync ? (wantMsync ? 4 : 3) : 0,
          trigBank: useNativeSync ? 0x00 : wantMsync ? 0x54 : 0x53,
          trigReg: 0x00,
          trigValA: 0x00,
          trigValB: 0x00,
          usofPhaseUs,
          idleStream: Boolean(idleStream),
          idleSyncLocked: Boolean(idleSyncLocked),
          noSkip: Boolean(noSkip),
          backupDiv: isCustomFreeFps ? div : 1,
          landingMode: lm,
          noSmooth5050: Boolean(noSmooth5050),
          noDownshift: Boolean(noDownshift),
          rxAckPll: Boolean(rxAckPll),
          ackGainMode,
          lowLatRf: Boolean(lowLatRf),
          fastClick: Boolean(fastClick),
          fixedFpsLock: Boolean(fixedFpsLock),
          paw0653: fine0653,
          paw0654: fine0654,
        });
        if (!isPureSyncFw) {
          await this._applyRawPawTweaks({ wantMsync, noSmooth5050, noDownshift });
        }
        return tel;
      }

      // Legacy 1:1 Shutter Gate (`0x07:0x40` = 0x41 -> 0x40):
      await this.writePawReg(0x00, 0x40, 0x83);
      await this.writePawReg(0x07, 0x40, 0x41);
      await this.writePawReg(0x06, 0x53, div); // real PAW3955HS steps: 3=140us, 2=95us (or 120us w/ 0x9E), 1=50us, 6=260us
      await this.writePawReg(0x06, 0x54, fine0654);
      await this.writePawReg(0x0c, 0x4d, sdVal);
      await this.writePawReg(0x18, 0x54, sdVal);
      await this.writePawReg(0x00, 0x78, sdR78);
      await this.writePawReg(0x00, 0x79, sdR79);
      await this.writePawReg(0x07, 0x40, 0x40);

      const tel = await this.configureSensorLock({
        enable: true,
        usofSync: Boolean(usofSync),
        periodUs,
        leadUs: chosenLead,
        trigMode: 2,
        trigBank: 0x07,
        trigReg: 0x40,
        trigValA: 0x41,
        trigValB: 0x40,
        usofPhaseUs,
        idleStream: Boolean(idleStream),
        idleSyncLocked: Boolean(idleSyncLocked),
        noSkip: Boolean(noSkip),
        backupDiv: div,
        landingMode: lm,
        noSmooth5050: Boolean(noSmooth5050),
        noDownshift: Boolean(noDownshift),
        rxAckPll: Boolean(rxAckPll),
        ackGainMode,
        lowLatRf: Boolean(lowLatRf),
        fastClick: Boolean(fastClick),
        paw0653: fine0653,
        paw0654: fine0654,
      });
      if (!isPureSyncFw) {
        await this._applyRawPawTweaks({ wantMsync: false, noSmooth5050, noDownshift });
      }
      return tel;
    }

    // Continuous Idle Stream ON with Optical SensorLock OFF:
    await this.writePawReg(0x07, 0x40, 0x41);
    await this.writePawReg(0x06, 0x53, 0x01);
    await this.writePawReg(0x06, 0x54, 0x0e);
    await this.writePawReg(0x0c, 0x4d, sdVal);
    await this.writePawReg(0x18, 0x54, sdVal);
    await this.writePawReg(0x00, 0x78, sdR78);
    await this.writePawReg(0x00, 0x79, sdR79);
    await this.writePawReg(0x07, 0x40, 0x40);

    const tel = await this.configureSensorLock({
      enable: true,
      usofSync: Boolean(idleSyncLocked),
      periodUs,
      leadUs: 65,
      trigMode: 0,
      trigBank: 0,
      trigReg: 0,
      trigValA: 0,
      trigValB: 0,
      usofPhaseUs,
      idleStream: true,
      idleSyncLocked: Boolean(idleSyncLocked),
      landingMode: lm,
      noSmooth5050: Boolean(noSmooth5050),
      noDownshift: Boolean(noDownshift),
      rxAckPll: Boolean(rxAckPll),
      fastClick: Boolean(fastClick),
    });
    await this._applyRawPawTweaks({ wantMsync: Boolean(info0.userMsync), noSmooth5050, noDownshift });
    return tel;
  }

  async enableSensorLock(opts = {}) {
    return this.applySensorLockMode({ ...opts, opticalLock: true });
  }

  async disableSensorLock(opts = {}) {
    return this.applySensorLockMode({ ...opts, opticalLock: false });
  }

  async getSensorLockIdlePkts(priority = "normal") {
    const req = codec.encodeGetSensorLockFwLabel(this.sensorLockTarget());
    const resp = await this.transact(req, {
      priority,
      label: "getSensorLockIdlePkts",
      initialDelayMs: this._slkDelayMs(3),
    });
    return codec.decodeSensorLockIdlePkts(resp);
  }

  /** Op 0x84 per-tick diagnostic counters. */
  async getDiag84(priority = "normal") {
    try {
      const req = codec.encodeGetDiag84(this.sensorLockTarget());
      const resp = await this.transact(req, {
        priority,
        label: "getDiag84",
        initialDelayMs: this._slkDelayMs(3),
      });
      return codec.decodeDiag84(resp);
    } catch {
      return { supported: false };
    }
  }

  /** Op 0x85 pipeline health & bus stats; { supported: false } on older firmware. */
  async getNoSkipStats(priority = "normal") {
    try {
      const req = codec.encodeGetNoSkipStats(this.sensorLockTarget());
      const resp = await this.transact(req, {
        priority,
        label: "getNoSkipStats",
        initialDelayMs: this._slkDelayMs(3),
      });
      return codec.decodeNoSkipStats(resp);
    } catch {
      return { supported: false };
    }
  }

  async getSensorLockFwLabel(priority = "normal") {
    const req = codec.encodeGetSensorLockFwLabel(this.sensorLockTarget());
    const resp = await this.transact(req, {
      priority,
      label: "getSensorLockFwLabel",
      initialDelayMs: this._slkDelayMs(3),
    });
    const lbl = codec.decodeSensorLockFwLabel(resp);
    if (lbl) this._cachedSlkFwLabel = lbl;
    return lbl;
  }

  // ---------- 8K Dongle PureSync RX (`Category 0xFE`, `devId = 0` on `0xA856`) ----------

  async getDonglePureSyncFwLabel(priority = "normal") {
    if (this.productId !== 0xa856) return "";
    try {
      const req = codec.encodeGetSensorLockFwLabel(DeviceTarget.Dongle);
      const resp = await this.transact(req, {
        priority,
        label: "getDonglePureSyncFwLabel",
        initialDelayMs: 2,
      });
      return codec.decodeSensorLockFwLabel(resp);
    } catch {
      return "";
    }
  }

  async getDonglePureSyncTelemetry(priority = "normal") {
    if (this.productId !== 0xa856) return { supported: false };
    try {
      const req = codec.encodeGetDonglePureSyncTelemetry();
      const resp = await this.transact(req, {
        priority,
        label: "getDonglePureSyncTelemetry",
        initialDelayMs: 2,
      });
      return codec.decodeDonglePureSyncTelemetry(resp);
    } catch {
      return { supported: false };
    }
  }

  async configureDonglePureSync(opts = {}) {
    if (this.productId !== 0xa856) {
      throw new Error("8K Receiver (36A7:A856) is not the active transport");
    }
    const req = codec.encodeConfigureDonglePureSync(opts);
    const resp = await this.transact(req, {
      priority: "high",
      label: `cfgDonglePureSync(en=${Boolean(opts.enable)})`,
      initialDelayMs: 3,
    });
    if (codec.detectResponseHeaderOffset(resp, 0x02, CmdCategory.SensorLock) === -1) {
      throw new Error("8K Receiver rejected PureSync RX configuration command");
    }
    return this.getDonglePureSyncTelemetry("high");
  }

  async getScrollHp(profileId) {
    const req = codec.encodeGetScrollHp(profileId);
    const resp = await this.transact(req, { priority: "normal", label: "getScrollHp" });
    return codec.decodeScrollHp(resp);
  }

  async setScrollHp(profileId, enabled, value) {
    const req = codec.encodeSetScrollHp(profileId, enabled, value);
    await this.transact(req, { priority: "high", label: "setScrollHp", coalesceKey: "scroll-hp" });
  }

  async getWheelBhop(profileId) {
    const req = codec.encodeGetWheelBhop(profileId);
    const resp = await this.transact(req, { priority: "normal", label: "getWheelBhop" });
    return codec.decodeWheelBhop(resp);
  }

  async setWheelBhop(profileId, dirMode, windowMs) {
    const req = codec.encodeSetWheelBhop(profileId, dirMode, windowMs);
    await this.transact(req, { priority: "high", label: "setWheelBhop", coalesceKey: "wheel-bhop" });
  }

  async getDpiStages(profileId, maxStages = 6) {
    const req = codec.encodeGetDpiStages(profileId, maxStages);
    const resp = await this.transact(req, { priority: "normal", label: "getDpiStages", initialDelayMs: 6 });
    return codec.decodeDpiStages(resp);
  }

  async setDpiStages(profileId, activeCount, stages, coalesceKey = "dpi-stages") {
    const req = codec.encodeSetDpiStages(profileId, activeCount, stages);
    await this.transact(req, { priority: "high", label: `setDpiStages(${activeCount})`, coalesceKey });
  }

  async getActiveDpi(profileId) {
    const req = codec.encodeGetActiveDpi(profileId);
    const resp = await this.transact(req, { priority: "normal", label: "getActiveDpi" });
    return codec.decodeActiveDpi(resp);
  }

  async setActiveDpi(profileId, stage) {
    const req = codec.encodeSetActiveDpi(profileId, stage);
    await this.transact(req, { priority: "high", label: `setActiveDpi(${stage})` });
  }

  async getDpiColors(profileId, maxStages = 6) {
    const req = codec.encodeGetDpiColors(profileId, maxStages);
    const resp = await this.transact(req, { priority: "normal", label: "getDpiColors" });
    return codec.decodeDpiColors(resp, maxStages);
  }

  async setDpiColors(profileId, colors) {
    const req = codec.encodeSetDpiColors(profileId, colors);
    await this.transact(req, { priority: "high", label: "setDpiColors", coalesceKey: "dpi-colors" });
  }

  async getAdaptiveDpiCurve(profileId) {
    const req = codec.encodeGetAdaptiveDpiCurve(profileId);
    const resp = await this.transact(req, { priority: "normal", label: "getAdaptiveCurve" });
    return codec.decodeAdaptiveDpiCurve(resp);
  }

  async setAdaptiveDpiCurve(profileId, enabled, points) {
    const req = codec.encodeSetAdaptiveDpiCurve(profileId, enabled, points);
    await this.transact(req, { priority: "high", label: "setAdaptiveCurve", coalesceKey: "adaptive-curve" });
  }

  async setAdaptivePreviewEnable(enabled) {
    const req = codec.encodeSetAdaptivePreviewEnable(enabled);
    await this.transact(req, { priority: "high", label: `setAdaptivePreview(${enabled})` });
  }

  async getButton(profileId, buttonId, target = DeviceTarget.Mouse) {
    const req = codec.encodeGetButton(profileId, buttonId, target);
    const resp = await this.transact(req, { priority: "normal", label: `getButton(${buttonId})` });
    return codec.decodeButtonBinding(resp);
  }

  async setButton(profileId, buttonId, binding, target = DeviceTarget.Mouse) {
    const req = codec.encodeSetButton(profileId, buttonId, binding, target);
    await this.transact(req, { priority: "high", label: `setButton(${buttonId})` });
  }

  async getLightEffect(target = DeviceTarget.Mouse) {
    const req = codec.encodeGetLightEffect(target);
    const resp = await this.transact(req, { priority: "normal", label: "getLightEffect" });
    return codec.decodeLightEffect(resp);
  }

  async setLightEffect(target, opts) {
    const req = codec.encodeSetLightEffect(target, opts);
    await this.transact(req, { priority: "high", label: `setLight(${opts.effect})`, coalesceKey: `light-${target}` });
  }

  async getLightness(target = DeviceTarget.Mouse, zone = 1) {
    const req = codec.encodeGetLightness(target, zone);
    const resp = await this.transact(req, { priority: "normal", label: "getLightness" });
    return codec.decodeLightness(resp);
  }

  async setLightness(target, zone, percent) {
    const req = codec.encodeSetLightness(target, zone, percent);
    await this.transact(req, { priority: "high", label: `setLightness(${percent})`, coalesceKey: `lightness-${target}` });
  }

  // ---------- Macros ----------

  async getMacroIds(maxCount = 4) {
    const req = codec.buildCommandPacket({
      target: DeviceTarget.Mouse,
      len: 8,
      cat: CmdCategory.Macro,
      cmd: 133,
      args: [(maxCount >> 8) & 0xff, maxCount & 0xff],
    });
    const resp = await this.transact(req, { priority: "normal", label: "getMacroIds" });
    const off = codec.detectResponseHeaderOffset(resp, 133, CmdCategory.Macro);
    if (off === -1) return [];
    const ids = [];
    for (let i = 0; i < maxCount; i++) {
      const id = (resp[off + 10 + i * 2] << 8) + resp[off + 11 + i * 2];
      if (id > 0) ids.push(id);
    }
    return ids;
  }

  async getMacroName(macroId) {
    const req = codec.buildCommandPacket({
      target: DeviceTarget.Mouse,
      len: 58,
      cat: CmdCategory.Macro,
      cmd: 134,
      args: [macroId],
    });
    const resp = await this.transact(req, { priority: "normal", label: `getMacroName(${macroId})` });
    const off = codec.detectResponseHeaderOffset(resp, 134, CmdCategory.Macro);
    if (off === -1) return "";
    const len = Math.min(48, resp[off + 7]);
    return codec.decodeGbkBytes(resp.subarray(off + 8, off + 8 + len));
  }

  async setMacroName(macroId, name) {
    const gbk = codec.encodeGbkString(name, 48);
    const req = codec.buildCommandPacket({
      target: DeviceTarget.Mouse,
      len: gbk.length + 2,
      cat: CmdCategory.Macro,
      cmd: 6,
      args: [macroId, gbk.length, ...gbk],
    });
    await this.transact(req, { priority: "high", label: `setMacroName(${macroId})` });
  }

  async deleteMacro(macroId) {
    const req = codec.buildCommandPacket({
      target: DeviceTarget.Mouse,
      len: 2,
      cat: CmdCategory.Macro,
      cmd: 2,
      args: [(macroId >> 8) & 0xff, macroId & 0xff],
    });
    await this.transact(req, { priority: "high", label: `deleteMacro(${macroId})` });
  }

  async getMacroEvents(macroId) {
    const sizeReq = codec.buildCommandPacket({
      target: DeviceTarget.Mouse,
      len: 6,
      cat: CmdCategory.Macro,
      cmd: 129,
      args: [(macroId >> 8) & 0xff, macroId & 0xff],
    });
    const sizeResp = await this.transact(sizeReq, { priority: "normal", label: `getMacroSize(${macroId})` });
    const off = codec.detectResponseHeaderOffset(sizeResp, 129, CmdCategory.Macro);
    if (off === -1) return [];
    const totalLen =
      ((sizeResp[off + 8] << 24) >>> 0) +
      (sizeResp[off + 9] << 16) +
      (sizeResp[off + 10] << 8) +
      sizeResp[off + 11];
    if (totalLen <= 0 || totalLen > 4096) return [];

    const buf = new Uint8Array(totalLen);
    const chunk = 50;
    for (let offset = 0; offset < totalLen; offset += chunk) {
      const readLen = Math.min(chunk, totalLen - offset);
      const readReq = codec.buildCommandPacket({
        target: DeviceTarget.Mouse,
        len: 7,
        cat: CmdCategory.Macro,
        cmd: 131,
        args: [
          (macroId >> 8) & 0xff,
          macroId & 0xff,
          (offset >> 24) & 0xff,
          (offset >> 16) & 0xff,
          (offset >> 8) & 0xff,
          offset & 0xff,
          readLen,
        ],
      });
      const rResp = await this.transact(readReq, { priority: "normal", label: `getMacroChunk(${macroId}@${offset})` });
      const rOff = codec.detectResponseHeaderOffset(rResp, 131, CmdCategory.Macro);
      if (rOff !== -1) {
        buf.set(rResp.subarray(rOff + 13, rOff + 13 + readLen), offset);
      }
    }
    return codec.decodeMacroEvents(buf);
  }

  async saveMacroEvents(macroId, name, events) {
    const raw = codec.encodeMacroEvents(events);
    if (raw.length === 0) throw new Error("Cannot save empty macro");
    const allocReq = codec.buildCommandPacket({
      target: DeviceTarget.Mouse,
      len: 6,
      cat: CmdCategory.Macro,
      cmd: 1,
      args: [
        (macroId >> 8) & 0xff,
        macroId & 0xff,
        (raw.length >> 24) & 0xff,
        (raw.length >> 16) & 0xff,
        (raw.length >> 8) & 0xff,
        raw.length & 0xff,
      ],
    });
    const allocResp = await this.transact(allocReq, { priority: "high", label: `allocMacro(${macroId},${raw.length})`, initialDelayMs: 6 });
    if (codec.detectResponseHeaderOffset(allocResp, 1, CmdCategory.Macro) === -1) {
      throw new Error("Macro allocation failed on device");
    }

    const chunk = 51;
    for (let offset = 0; offset < raw.length; offset += chunk) {
      const slice = raw.subarray(offset, offset + chunk);
      const writeReq = codec.buildCommandPacket({
        target: DeviceTarget.Mouse,
        len: 7 + slice.length,
        cat: CmdCategory.Macro,
        cmd: 3,
        args: [
          (macroId >> 8) & 0xff,
          macroId & 0xff,
          (offset >> 24) & 0xff,
          (offset >> 16) & 0xff,
          (offset >> 8) & 0xff,
          offset & 0xff,
          slice.length,
          ...slice,
        ],
      });
      await this.transact(writeReq, { priority: "high", label: `writeMacro(${macroId}@${offset})`, initialDelayMs: 4 });
    }

    if (name) {
      await this.setMacroName(macroId, name);
    }
  }

  // ---------- LCD & Dongle ----------

  _lcdReq(cmd, args = [], len = undefined) {
    const is512 = this.hasLcd512();
    const pkt = new Uint8Array(is512 ? REPORT_SIZE_512 : REPORT_SIZE_64);
    pkt[2] = DeviceTarget.Dongle;
    pkt[3] = len ?? args.length;
    pkt[4] = CmdCategory.Lcd;
    pkt[5] = cmd;
    for (let i = 0; i < args.length; i++) pkt[6 + i] = args[i] & 0xff;
    return { pkt, is512 };
  }

  async setDongleLcdState(enabled) {
    const { pkt, is512 } = this._lcdReq(6, [enabled ? 1 : 0], 1);
    await this.transact(pkt, { priority: "high", label: `setLcdState(${enabled})`, use512: is512, expectAck: false, initialDelayMs: 30 });
  }

  async getDongleLcdState() {
    const { pkt, is512 } = this._lcdReq(134, [], 1);
    const resp = await this.transact(pkt, { priority: "normal", label: "getLcdState", use512: is512 });
    const off = codec.detectResponseHeaderOffset(resp, 134, CmdCategory.Lcd);
    return off !== -1 ? resp[off + 5] === 1 : resp[6] === 1;
  }

  async setLcdDisplayCustomSelect(mode) {
    const { pkt, is512 } = this._lcdReq(10, [mode], 1);
    await this.transact(pkt, { priority: "high", label: `setLcdMode(${mode})`, use512: is512, expectAck: false, initialDelayMs: 15 });
  }

  async getLcdDisplayCustomSelect() {
    const { pkt, is512 } = this._lcdReq(138, [], 1);
    const resp = await this.transact(pkt, { priority: "normal", label: "getLcdMode", use512: is512 });
    const off = codec.detectResponseHeaderOffset(resp, 138, CmdCategory.Lcd);
    return off !== -1 ? resp[off + 6] : 0;
  }

  async getTouchDoubleTapLink() {
    const { pkt, is512 } = this._lcdReq(140, [1], 3);
    const resp = await this.transact(pkt, { priority: "normal", label: "getTouchDoubleTap", use512: is512 });
    const off = codec.detectResponseHeaderOffset(resp, 140, CmdCategory.Lcd);
    return off !== -1 ? resp[off + 6] === 1 : false;
  }

  async setTouchDoubleTapLink(enabled) {
    const { pkt, is512 } = this._lcdReq(12, [enabled ? 1 : 0, 1, 2], 3);
    await this.transact(pkt, { priority: "high", label: `setTouchDoubleTap(${enabled})`, use512: is512 });
  }

  async deleteLcdUserImages() {
    const { pkt, is512 } = this._lcdReq(9, [2], 1);
    await this.transact(pkt, { priority: "critical", label: "deleteLcdImages", use512: is512, initialDelayMs: 20 });
  }

  async uploadLcdImages(items, onProgress = null) {
    const is512 = this.hasLcd512();
    // Prepare locate (05 04 02)
    const { pkt: locPkt } = this._lcdReq(4, [2], 1);
    await this.transact(locPkt, { priority: "critical", label: "lcdLocate", use512: is512, expectAck: false, initialDelayMs: 15 });

    let totalFrames = 0;
    const allFrames = items.map((item) => {
      const f = codec.buildLcdImageFrames({
        target: 0,
        width: item.width,
        height: item.height,
        imageType: item.type,
        payload: item.data,
        is512,
      });
      totalFrames += f.length;
      return f;
    });

    let sent = 0;
    for (const frames of allFrames) {
      for (const frame of frames) {
        await this.transact(frame, {
          priority: "critical",
          label: `lcdChunk(${sent + 1}/${totalFrames})`,
          use512: is512,
          initialDelayMs: is512 ? 2 : 6,
          maxAttempts: 40,
        });
        sent++;
        onProgress?.(Math.round((sent / totalFrames) * 100), sent, totalFrames);
      }
      // Query getImageToFw ack between slots
      const { pkt: ackPkt } = this._lcdReq(128, [0, 0, 0, 0, 9], 5);
      await this.transact(ackPkt, { priority: "critical", label: "lcdSlotFinish", use512: is512, initialDelayMs: 10 });
    }

    const { pkt: finPkt } = this._lcdReq(5, [], 1);
    await this.transact(finPkt, { priority: "critical", label: "lcdUpdateFinish", use512: is512, expectAck: false, initialDelayMs: 20 });
  }

  // ---------- Pairing ----------

  async getRfAddr() {
    const req = codec.buildCommandPacket({ target: DeviceTarget.ReceiverAlt, len: 4, cat: CmdCategory.System, cmd: 138 });
    const resp = await this.transact(req, { priority: "critical", label: "getRfAddr", initialDelayMs: 20 });
    return codec.decodeIp4Addr(resp, 138);
  }

  async setRfAddr(target, addr) {
    const req = codec.encodeIp4AddrSet(target, 10, addr);
    await this.transact(req, { priority: "critical", label: `setRfAddr(${addr})`, initialDelayMs: 20 });
  }

  async getDongleRfAddr() {
    const req = codec.buildCommandPacket({ target: DeviceTarget.Dongle, len: 4, cat: CmdCategory.System, cmd: 166 });
    const resp = await this.transact(req, { priority: "critical", label: "getDongleRfAddr", initialDelayMs: 20 });
    return codec.decodeIp4Addr(resp, 166);
  }

  async setDongleRfAddr(target, addr) {
    const req = codec.encodeIp4AddrSet(target, 38, addr);
    await this.transact(req, { priority: "critical", label: `setDongleRfAddr(${addr})`, initialDelayMs: 20 });
  }

  async writeMousePidToDongle(target, vid, pid) {
    const req = codec.encodeWriteMousePidToDongle(target, vid, pid);
    await this.transact(req, { priority: "critical", label: "writeMousePid", initialDelayMs: 20 });
  }
}

/**
 * Low-level Feature Report 0 DFU transaction helper accepting both in-app staging (`0xA1`)
 * and ROM DFU (`0x02`) status headers across `off = 1` or `off = 0`.
 */
async function xferDfuFeature64(dev, pkt64, { initialDelayMs = 2, pollMs = 2, timeoutMs = 3000 } = {}) {
  if (!dev.opened) await dev.open();
  await dev.sendFeatureReport(0, pkt64);
  if (initialDelayMs > 0) await sleep(initialDelayMs);

  const deadline = performance.now() + timeoutMs;
  let lastResp = new Uint8Array(64);
  let polls = 0;
  const checkEchoAddr = pkt64[4] === CmdCategory.Bootloader && (pkt64[5] === 0x02 || pkt64[5] === 0x83);
  while (performance.now() < deadline) {
    try {
      const view = await dev.receiveFeatureReport(0);
      lastResp = new Uint8Array(view.buffer, view.byteOffset, view.byteLength);
      let sawStaleAddr = false;
      for (const off of [1, 0]) {
        const st = lastResp[off];
        if (st === 0xa3 && lastResp[off + 4] === pkt64[4] && lastResp[off + 5] === pkt64[5]) {
          throw new Error("DFU_NOT_ACTIVE");
        }
        if ((st === RESPONSE_MAGIC || st === 0x02) && lastResp[off + 4] === pkt64[4] && lastResp[off + 5] === pkt64[5]) {
          if (
            checkEchoAddr &&
            (lastResp[off + 7] !== pkt64[7] ||
              lastResp[off + 8] !== pkt64[8] ||
              lastResp[off + 9] !== pkt64[9] ||
              lastResp[off + 10] !== pkt64[10])
          ) {
            sawStaleAddr = true;
            continue;
          }
          return { resp: lastResp, off };
        }
      }
      polls++;
      if (polls % 25 === 0 && (lastResp[0] === 0 || sawStaleAddr)) {
        await dev.sendFeatureReport(0, pkt64);
      }
    } catch {
      // transient USB state
    }
    if (pollMs > 0) await sleep(pollMs);
  }
  throw new Error(`DFU Cat=0x${pkt64[4].toString(16)} Op=0x${pkt64[5].toString(16)} timed out`);
}

/**
 * Execute the full guarded Dual-Bank (`Bank B +0x7D000`) Beast X V2 firmware flash:
 * 1. Enforces `VID === 0x36A7` and `PID in {0xA857, 0xB857}` (NEVER wireless `0xA856`!).
 * 2. Enters Dual-Bank staging (`enterBL(0)`) and verifies `B.xx.xx.xx` responder before erasing.
 * 3. Stages all 32-byte XOR-0x55 chunks (`Op 0x02`) and verifies 100% byte-for-byte from RRAM (`Op 0x83`) BEFORE commit.
 * 4. Commits via `exitNormal(0)` (`Op 0x04, arg=1`) — NEVER sends `0xC0` NVS reset!
 */
export async function performBeastXV2DualBankFlash({
  initialDevice,
  reacquireDevice = null,
  dfuImage,
  fastMode = false,
  onProgress = null,
}) {
  const assertSafeWiredDfuTarget = (dev) => {
    if (!dev) throw new Error("Beast X V2 USB-C device handle unavailable");
    if (dev.vendorId !== 0x36a7) {
      throw new Error(`SAFETY BLOCK: refusing non-WLMouse device VID=0x${Number(dev.vendorId).toString(16)}`);
    }
    if (dev.productId !== 0xa857 && dev.productId !== 0xb857) {
      throw new Error(
        `SAFETY BLOCK: refusing PID=0x${Number(dev.productId).toString(16).toUpperCase()} — connect Beast X V2 directly via USB-C cable (36A7:A857) to flash!`
      );
    }
  };

  let dev = (reacquireDevice ? await reacquireDevice().catch(() => null) : null) || initialDevice;
  assertSafeWiredDfuTarget(dev);
  await safeOpenHidDevice(dev);

  onProgress?.({ stage: "enter", pct: 2, text: "Entering Dual-Bank staging mode (Bank B +0x7D000)..." });

  const enterPkt = new Uint8Array(REPORT_SIZE_64);
  enterPkt[2] = 0x00;
  enterPkt[3] = 0x01;
  enterPkt[4] = 0x00;
  enterPkt[5] = 0x00;
  enterPkt[6] = CmdCategory.Bootloader;

  if (dev.productId === 0xa857) {
    try {
      const disarmMousePkt = codec.encodeConfigureSensorLock(DeviceTarget.Mouse, { enable: false });
      await dev.sendFeatureReport(0, disarmMousePkt);
      await sleep(fastMode ? 2 : 35);
    } catch {
      // unpatched stock mouse ignores Category 0xFE safely
    }
    try {
      await dev.sendFeatureReport(0, enterPkt);
    } catch {
      if (reacquireDevice) {
        const fresh = await reacquireDevice().catch(() => null);
        if (fresh) {
          assertSafeWiredDfuTarget(fresh);
          dev = fresh;
          await safeOpenHidDevice(dev);
          if (dev.productId === 0xa857) await dev.sendFeatureReport(0, enterPkt);
        }
      }
    }
    await sleep(fastMode ? 5 : 850);
  }

  let blVer = "";
  const blQuery = new Uint8Array(REPORT_SIZE_64);
  blQuery[2] = 0x00;
  blQuery[3] = 0x06;
  blQuery[4] = CmdCategory.Bootloader;
  blQuery[5] = 0x80;

  for (let attempt = 0; attempt < (fastMode ? 4 : 36); attempt++) {
    try {
      if (!dev || !dev.opened) {
        if (reacquireDevice) dev = await reacquireDevice();
        if (!dev) {
          await sleep(fastMode ? 2 : 150);
          continue;
        }
        assertSafeWiredDfuTarget(dev);
        await safeOpenHidDevice(dev);
      }
      const { resp, off } = await xferDfuFeature64(dev, blQuery, {
        initialDelayMs: fastMode ? 0 : 15,
        pollMs: fastMode ? 0 : 5,
        timeoutMs: fastMode ? 100 : 800,
      });
      blVer = `${resp[off + 8].toString(16)}.${resp[off + 9].toString(16).padStart(2, "0")}.${resp[off + 10]
        .toString(16)
        .padStart(2, "0")}.${resp[off + 11].toString(16).padStart(2, "0")}`;
      if (blVer.toLowerCase().includes("b")) break;
    } catch (err) {
      if (reacquireDevice) {
        const nextDev = await reacquireDevice().catch(() => null);
        if (nextDev) {
          assertSafeWiredDfuTarget(nextDev);
          dev = nextDev;
          await safeOpenHidDevice(dev).catch(() => {});
        }
      }
      if (dev && dev.opened && dev.productId === 0xa857 && (err?.message === "DFU_NOT_ACTIVE" || attempt % 3 === 1)) {
        await dev.sendFeatureReport(0, enterPkt).catch(() => {});
        await sleep(fastMode ? 5 : 650);
        continue;
      }
    }
    await sleep(fastMode ? 2 : 150);
  }

  if (!blVer.toLowerCase().includes("b")) {
    throw new Error(`DFU staging responder did not report 'B' version (got "${blVer || "none"}"); aborted safely before erase.`);
  }

  // Step 1/4: Prepare staging bank (Op 0x01)
  onProgress?.({ stage: "erase", pct: 5, text: `Responder ${blVer} ready — preparing staging bank...` });
  const erasePkt = new Uint8Array(REPORT_SIZE_64);
  erasePkt[2] = 0x00;
  erasePkt[3] = 0x08;
  erasePkt[4] = CmdCategory.Bootloader;
  erasePkt[5] = 0x01;
  await xferDfuFeature64(dev, erasePkt, {
    initialDelayMs: fastMode ? 0 : 50,
    pollMs: fastMode ? 0 : 10,
    timeoutMs: 8000,
  });

  // Step 2/4: Program all 32B XOR-0x55 chunks (Op 0x02)
  const total = dfuImage.chunks.length;
  for (let i = 0; i < total; i++) {
    const ch = dfuImage.chunks[i];
    const isSectorFlush = (ch.addr & 0xfff) === 0 && i > 0;
    await xferDfuFeature64(dev, ch.progPkt, {
      initialDelayMs: fastMode ? 0 : isSectorFlush ? 4 : 1,
      pollMs: fastMode ? 0 : 1,
      timeoutMs: 3000,
    });
    if (i % 180 === 0 || i === total - 1) {
      const pct = 6 + Math.round(((i + 1) / total) * 46);
      onProgress?.({
        stage: "program",
        pct,
        text: `Programming Bank B: ${i + 1} / ${total} chunks (0x${ch.addr.toString(16).toUpperCase()})`,
      });
    }
  }

  // Step 3/4: Byte-for-byte RRAM readback verification (Op 0x83) BEFORE commit!
  for (let i = 0; i < total; i++) {
    const ch = dfuImage.chunks[i];
    const { resp, off } = await xferDfuFeature64(dev, ch.verifyPkt, {
      initialDelayMs: fastMode ? 0 : i === 0 ? 15 : 1,
      pollMs: fastMode ? 0 : 1,
      timeoutMs: 3000,
    });
    for (let b = 0; b < ch.len; b++) {
      if (resp[off + 11 + b] !== ch.expectedXor[b]) {
        throw new Error(
          `RRAM verify mismatch at 0x${(ch.addr + b).toString(16).toUpperCase()}! Aborted BEFORE commit (active Bank A untouched).`
        );
      }
    }
    if (i % 220 === 0 || i === total - 1) {
      const pct = 52 + Math.round(((i + 1) / total) * 42);
      onProgress?.({
        stage: "verify",
        pct,
        text: `Verifying RRAM readback: ${i + 1} / ${total} chunks (100% match)`,
      });
    }
  }

  // Step 4/4: Commit & Reboot via exitNormal(0) [NEVER 0xC0 NVS reset!]
  onProgress?.({ stage: "commit", pct: 96, text: "100% RRAM verified! Committing Bank B -> Bank A & rebooting..." });
  const exitPkt = new Uint8Array(REPORT_SIZE_64);
  exitPkt[2] = 0x00;
  exitPkt[3] = 0x01;
  exitPkt[4] = CmdCategory.Bootloader;
  exitPkt[5] = 0x04;
  exitPkt[6] = 0x01;
  await dev.sendFeatureReport(0, exitPkt);

  if (!fastMode) {
    await sleep(4300);
  }
  onProgress?.({
    stage: "done",
    pct: 100,
    text: `Flash complete! ${total} chunks verified & committed${dfuImage.embeddedLabel ? ` ("${dfuImage.embeddedLabel}")` : ""}.`,
  });
  return { blVer, chunksVerified: total, embeddedLabel: dfuImage.embeddedLabel };
}

/**
 * Execute the full guarded Dual-Bank (`Bank B +0x7D000`) Beast X V2 8K Receiver (`36A7:A856`) firmware flash:
 * 1. Enforces `VID === 0x36A7`, `PID in {0xA856, 0xB856}` (NEVER Mouse `0xA857`!), and `dfuImage.targetKind === "dongle"`.
 * 2. Cleanly disarms any active PureSync RX hooks back to stock before entering Dual-Bank staging (`enterBL(0)`).
 * 3. Stages all 32-byte XOR-0x55 chunks (`Op 0x02`) and verifies 100% byte-for-byte from Bank B RRAM (`Op 0x83`) BEFORE commit.
 * 4. Commits via `exitNormal(0)` (`Op 0x04, arg=1`) — preserving 100% of NVS wireless pairing & settings!
 */
export async function performBeastXV2DongleDualBankFlash({
  initialDevice,
  reacquireDevice = null,
  dfuImage,
  fastMode = false,
  onProgress = null,
}) {
  if (!dfuImage || dfuImage.targetKind !== "dongle") {
    throw new Error("SAFETY BLOCK: refusing non-Dongle firmware image on 8K Receiver DFU path");
  }

  const assertSafeDongleDfuTarget = (dev) => {
    if (!dev) throw new Error("Beast X V2 8K Receiver handle unavailable");
    if (dev.vendorId !== 0x36a7) {
      throw new Error(`SAFETY BLOCK: refusing non-WLMouse device VID=0x${Number(dev.vendorId).toString(16)}`);
    }
    if (dev.productId !== 0xa856 && dev.productId !== 0xb856) {
      throw new Error(
        `SAFETY BLOCK: refusing PID=0x${Number(dev.productId).toString(16).toUpperCase()} — connect Beast X V2 8K Receiver (36A7:A856) to flash RX!`
      );
    }
  };

  let dev = (reacquireDevice ? await reacquireDevice().catch(() => null) : null) || initialDevice;
  assertSafeDongleDfuTarget(dev);
  await safeOpenHidDevice(dev);

  onProgress?.({ stage: "enter", pct: 2, text: "Entering Receiver Dual-Bank staging (Bank B +0x7D000)..." });

  const enterPkt = new Uint8Array(REPORT_SIZE_64);
  enterPkt[2] = 0x00;
  enterPkt[3] = 0x01;
  enterPkt[4] = 0x00;
  enterPkt[5] = 0x00;
  enterPkt[6] = CmdCategory.Bootloader;

  if (dev.productId === 0xa856) {
    try {
      const disarmPkt = codec.encodeConfigureDonglePureSync({ enable: false });
      await dev.sendFeatureReport(0, disarmPkt);
      await sleep(fastMode ? 2 : 35);
    } catch {
      // unpatched stock receiver ignores Category 0xFE safely
    }
    await dev.sendFeatureReport(0, enterPkt).catch(() => {});
    await sleep(fastMode ? 5 : 850);
  }

  let blVer = "";
  const blQuery = new Uint8Array(REPORT_SIZE_64);
  blQuery[2] = 0x00;
  blQuery[3] = 0x06;
  blQuery[4] = CmdCategory.Bootloader;
  blQuery[5] = 0x80;

  for (let attempt = 0; attempt < (fastMode ? 4 : 36); attempt++) {
    try {
      if (!dev || !dev.opened) {
        if (reacquireDevice) dev = await reacquireDevice();
        if (!dev) {
          await sleep(fastMode ? 2 : 150);
          continue;
        }
        assertSafeDongleDfuTarget(dev);
        await safeOpenHidDevice(dev);
      }
      const { resp, off } = await xferDfuFeature64(dev, blQuery, {
        initialDelayMs: fastMode ? 0 : 15,
        pollMs: fastMode ? 0 : 5,
        timeoutMs: fastMode ? 100 : 800,
      });
      blVer = `${resp[off + 8].toString(16)}.${resp[off + 9].toString(16).padStart(2, "0")}.${resp[off + 10]
        .toString(16)
        .padStart(2, "0")}.${resp[off + 11].toString(16).padStart(2, "0")}`;
      if (blVer.toLowerCase().includes("b")) break;
    } catch (err) {
      if (reacquireDevice) {
        const nextDev = await reacquireDevice().catch(() => null);
        if (nextDev) {
          assertSafeDongleDfuTarget(nextDev);
          dev = nextDev;
          await safeOpenHidDevice(dev).catch(() => {});
        }
      }
      if (dev && dev.opened && dev.productId === 0xa856 && (err?.message === "DFU_NOT_ACTIVE" || attempt % 3 === 1)) {
        await dev.sendFeatureReport(0, enterPkt).catch(() => {});
        await sleep(fastMode ? 5 : 650);
        continue;
      }
    }
    await sleep(fastMode ? 2 : 150);
  }

  if (!blVer.toLowerCase().includes("b")) {
    throw new Error(
      `Receiver DFU staging responder did not report 'B' version (got "${blVer || "none"}"); aborted safely before erase.`
    );
  }

  // Step 1/4: Prepare Bank B staging cache (Op 0x01)
  onProgress?.({ stage: "erase", pct: 5, text: `RX Responder ${blVer} ready — preparing Bank B...` });
  const erasePkt = new Uint8Array(REPORT_SIZE_64);
  erasePkt[2] = 0x00;
  erasePkt[3] = 0x08;
  erasePkt[4] = CmdCategory.Bootloader;
  erasePkt[5] = 0x01;
  await xferDfuFeature64(dev, erasePkt, {
    initialDelayMs: fastMode ? 0 : 50,
    pollMs: fastMode ? 0 : 10,
    timeoutMs: 8000,
  });

  // Step 2/4: Program all 32B XOR-0x55 chunks into Bank B (Op 0x02)
  const total = dfuImage.chunks.length;
  for (let i = 0; i < total; i++) {
    const ch = dfuImage.chunks[i];
    const isSectorFlush = (ch.addr & 0xfff) === 0 && i > 0;
    await xferDfuFeature64(dev, ch.progPkt, {
      initialDelayMs: fastMode ? 0 : isSectorFlush ? 4 : 1,
      pollMs: fastMode ? 0 : 1,
      timeoutMs: 3000,
    });
    if (i % 160 === 0 || i === total - 1) {
      const pct = 6 + Math.round(((i + 1) / total) * 46);
      onProgress?.({
        stage: "program",
        pct,
        text: `Programming RX Bank B: ${i + 1} / ${total} chunks (0x${ch.addr.toString(16).toUpperCase()})`,
      });
    }
  }

  // Step 3/4: 100% byte-for-byte Bank B RRAM readback verification (Op 0x83) BEFORE commit!
  for (let i = 0; i < total; i++) {
    const ch = dfuImage.chunks[i];
    const { resp, off } = await xferDfuFeature64(dev, ch.verifyPkt, {
      initialDelayMs: fastMode ? 0 : i === 0 ? 15 : 1,
      pollMs: fastMode ? 0 : 1,
      timeoutMs: 3000,
    });
    for (let b = 0; b < ch.len; b++) {
      if (resp[off + 11 + b] !== ch.expectedXor[b]) {
        throw new Error(
          `RX RRAM verify mismatch at 0x${(ch.addr + b).toString(16).toUpperCase()}! Aborted BEFORE commit (active Bank A untouched).`
        );
      }
    }
    if (i % 200 === 0 || i === total - 1) {
      const pct = 52 + Math.round(((i + 1) / total) * 42);
      onProgress?.({
        stage: "verify",
        pct,
        text: `Verifying RX RRAM readback: ${i + 1} / ${total} chunks (100% match)`,
      });
    }
  }

  // Step 4/4: Commit & Reboot via exitNormal(0) [preserving NVS pairing!]
  onProgress?.({ stage: "commit", pct: 96, text: "100% RX RRAM verified! Committing Bank B -> Bank A & rebooting..." });
  const exitPkt = new Uint8Array(REPORT_SIZE_64);
  exitPkt[2] = 0x00;
  exitPkt[3] = 0x01;
  exitPkt[4] = CmdCategory.Bootloader;
  exitPkt[5] = 0x04;
  exitPkt[6] = 0x01;
  await dev.sendFeatureReport(0, exitPkt);

  if (!fastMode) {
    await sleep(4000);
  }
  onProgress?.({
    stage: "done",
    pct: 100,
    text: `8K Receiver flash complete! ${total} chunks verified & committed${dfuImage.embeddedLabel ? ` ("${dfuImage.embeddedLabel}")` : ""}.`,
  });
  return { blVer, chunksVerified: total, embeddedLabel: dfuImage.embeddedLabel };
}
