/**
 * PureSync — Luxury Minimalist Hardware Controller & Dual-Bank Firmware Studio
 * Strictly targets WLMouse Beast X V2 (VID 0x36A7: 0xA856 8K RF / 0xA857 USB-C).
  */

import * as codec from "./protocol/hidCodec.js";
import {
  WLMouseHidTransport,
  performBeastXV2DongleDualBankFlash,
  performBeastXV2DualBankFlash,
  selectCompositeInterfaces,
} from "./protocol/hidTransport.js";
import { DeviceTarget } from "./protocol/constants.js";

const ALLOWED_VID = 0x36a7;
const PID_WIRELESS_8K = 0xa856;
const PID_WIRELESS_BL = 0xb856;
const PID_WIRED_USBC = 0xa857;
const PID_WIRED_BL = 0xb857;
const MAX_NATIVE_DPI = 42000;
const MAX_STORED_DPI = 50000;
const clampStageDpi = (v, max = MAX_NATIVE_DPI) =>
  Math.max(50, Math.min(max, Math.round(Number(v) || 800)));
// Beast X V2 v0.0.15.0 supports 11 fine LOD gears (0.7..1.7 mm via multiGear=11) + 2.0 mm (via multiGear=3).
const LOD_STEPS = [0.7, 0.8, 0.9, 1.0, 1.1, 1.2, 1.3, 1.4, 1.5, 1.6, 1.7, 2.0];
function lodMmToIndex(mm) {
  const n = Number(mm);
  if (!Number.isFinite(n)) return 5;
  let bestIdx = 0;
  let bestDist = Infinity;
  for (let i = 0; i < LOD_STEPS.length; i++) {
    const d = Math.abs(LOD_STEPS[i] - n);
    if (d < bestDist) {
      bestDist = d;
      bestIdx = i;
    }
  }
  return bestIdx;
}
const lodIndexToMm = (idx) => LOD_STEPS[Math.max(0, Math.min(LOD_STEPS.length - 1, Math.round(Number(idx) || 0)))];
const lodMultiGearForMm = (mm) => (Number(mm) >= 1.95 ? 3 : 11);

const STORAGE_KEY = "puresync.prefs.v3";
const REQUIRED_RECEIVER_FW = "0.0.15.0";
const RECEIVER_GRACE_MS = 30 * 60 * 1000; // 30 minutes after dongle disconnect while app stays open
const MODAL_SAFE_DESC =
  "Close any open WLMouse Hub or Web Hub tabs first, keep your Beast X V2 connected directly via USB-C, and do not unplug until verification and reboot complete.";
const MODAL_SAFE_DONGLE_DESC =
  "Close any open WLMouse Hub or Web Hub tabs first, keep your Beast X V2 8K Receiver plugged into USB, and do not unplug until 100% Bank B verification and reboot complete.";

const VALID_MODES = new Set([
  "puresync-raw",
  "sensorlock-20k",
  "puresync-msync",
  "native-8k",
  "native-8k-msync",
  "shutter-lock",
]);

function pawDivToTiming(div = 2) {
  const d = Math.max(1, Math.min(255, Math.round(Number(div) || 2)));
  const periodUs = d === 6 ? 250.0 : 5.0 + 45.0 * d;
  const fps = Math.round(1000000 / periodUs);
  return { div: d, periodUs, fps, hex: `0x${d.toString(16).toUpperCase().padStart(2, "0")}` };
}

function fpsToNearestPawDiv(targetFps) {
  const want = Math.max(87, Math.min(20000, Number(targetFps) || 10526));
  let bestDiv = 2;
  let bestDiff = Infinity;
  for (let d = 1; d <= 255; d++) {
    const { fps } = pawDivToTiming(d);
    const diff = Math.abs(fps - want);
    if (diff < bestDiff) {
      bestDiff = diff;
      bestDiv = d;
    }
  }
  return bestDiv;
}

function pawFloorToTiming(regVal = 14) {
  const v = Math.max(1, Math.min(20, Math.round(Number(regVal) || 14)));
  const fps = v * 1000;
  const periodUs = Math.round(1000000 / fps);
  const hex = `0x${v.toString(16).toUpperCase().padStart(2, "0")}`;
  return { val: v, fps, periodUs, hex };
}

function computeEffectivePaw06(syncMode = "shutter-lock", backupDiv = 2, paw0654Floor = 0x0e) {
  const isCustomFreeFps = syncMode === "native-8k" || syncMode === "native-8k-msync";
  const is20k = syncMode === "puresync-raw" || syncMode === "sensorlock-20k" || syncMode === "puresync-msync";
  const r53 = is20k ? 1 : isCustomFreeFps || syncMode === "shutter-lock" ? Math.max(1, Math.min(255, Math.round(backupDiv || 2))) : 2;
  const r54 = paw0654Floor >= 0 && paw0654Floor <= 255 ? paw0654Floor & 0xff : 0x0e;
  const t = pawDivToTiming(r53);
  return { r53, r54, periodUs: t.periodUs, fps: t.fps, hex53: t.hex };
}

const TIMING_PRESETS = {
  safe: { label: "Safe", targetUs: 32, cc0Us: 65, leadUs: 60 },
  optimal: { label: "Optimal", targetUs: 36, cc0Us: 68, leadUs: 57 },
  turbo: { label: "Turbo", targetUs: 42, cc0Us: 74, leadUs: 52 },
};

const TIN_MARGIN_US = { 0: 16, 1: 12, 2: 22, 3: 10 };
const TIN_MARGIN_LABELS = { 0: "Opt (16 µs)", 1: "Turbo (12 µs)", 2: "Safe (22 µs)", 3: "Ultra (10 µs)" };
function tinMarginUsToMode(us) {
  if (us === 12) return 1;
  if (us === 22) return 2;
  if (us === 10) return 3;
  return 0;
}

function detectTimingPreset() {
  if (state.dglAutoTin) return "auto-tin";
  const effLead = state.leadAuto ? (state.syncMode === "shutter-lock" ? 60 : 62) : state.leadUs;
  for (const [key, p] of Object.entries(TIMING_PRESETS)) {
    if (state.dglTargetUs === p.targetUs && state.dglCc0Us === p.cc0Us && effLead === p.leadUs) {
      return key;
    }
  }
  return "custom";
}

const FW_FILES = {
  mousePuresync: {
    url: "/fw/WL_BEAST_X_V2_8K_Mouse_54LM20_PureSync.hex",
    title: "PureSync Mouse Firmware (0.0.15.0-PureSync)",
    targetKind: "mouse",
    requiresReceiverFw: true,
  },
  stock: {
    url: "/fw/WL_BEAST_X_V2_8K_Mouse_54LM20_App_v0.0.15.0_20260927.hex",
    title: "Official Stock Firmware (v0.0.15.0)",
    targetKind: "mouse",
    requiresReceiverFw: false,
  },
  donglePuresync: {
    url: "/fw/WL_BEAST_X_V2_8K_Dongle_54LM20_PureSync.hex",
    title: "PureSync 8K Receiver FW (0.0.15.0-PureSync RX)",
    targetKind: "dongle",
    requiresReceiverFw: false,
  },
  dongleStock: {
    url: "/fw/WL_BEAST_X_V2_8K_Dongle_54LM20_App_v0.0.15.0_20260927.hex",
    title: "Official Stock 8K Receiver FW (v0.0.15.0)",
    targetKind: "dongle",
    requiresReceiverFw: false,
  },
};

const state = {
  hostWindowVisible: true,
  visible: true,
  flashing: false,
  bgTimer: null,

  transport: null,
  rawCmdDevice: null,
  isWired: false,
  connected: false,
  slkSupported: false,
  fwVersion: "",
  fwLabel: "",
  battery: { percent: 0, charging: false },

  profileId: 1,
  profileNames: ["", "", ""],
  profileNamesLoaded: false,
  renamingProfileId: 0,
  pollingHz: 8000,
  dpiCount: 6,
  activeStage: 4,
  stages: [
    { x: 400, y: 400 },
    { x: 800, y: 800 },
    { x: 1600, y: 1600 },
    { x: 3200, y: 3200 },
    { x: 8000, y: 8000 },
    { x: 30000, y: 30000 },
  ],

  // PureSync Pipeline State (OFF by default; balanced defaults preloaded)
  masterOn: false,
  desiredMasterOn: false,
  syncMode: "shutter-lock", // Mode 3 = 1:1 Gate
  idleStream: true,
  landingMode: 1, // 0=12.5ms, 1=6.25ms Raw (default), 2=450ms
  noSmooth5050: true,
  noDownshift: true,

  // Timing Overrides (matching screenshot: Manual ON, 24 us phase, 57 us lead, 95 us gate, ns_flag OFF, Auto-Restore OFF)
  manualTiming: true,
  usofPhaseUs: 24,
  leadAuto: false,
  leadUs: 57,
  backupDiv: 2, // PAW3955HS 0x06:0x53 divider (1..255: 1=20K FPS, 2=10,526 FPS, 3=7,143 FPS, 6=4,000 FPS, ..., 255=87 FPS)
  fixedFpsLock: false, // 0x00:0x40 = 0x03 (Fixed FPS Lock) vs 0x83 (Dynamic variable FPS)
  paw0654Override: 0x0e, // PAW3955HS 0x06:0x54 dynamic min-FPS floor (0x0E=8K stock, 0x08=4K, 0x04=1K)
  usofSync: true,
  idleSyncLocked: true,
  noSkip: false,
  autoConnect: true,
  hasSavedPrefs: false,
  mouseAsleep: false,
  autoCheckUpdates: true,
  appVersion: "1.1.0",
  repoUrl: "https://github.com/shaiuxx/WLMouse-Beast-X-V2-PureSync",
  releasesUrl: "https://github.com/shaiuxx/WLMouse-Beast-X-V2-PureSync/releases",
  updateChecking: false,
  updateStatus: "idle", // "idle" | "checking" | "up-to-date" | "update-available" | "offline" | "rate-limited"
  updateLatestVersion: "",
  updateReleaseUrl: "",
  isSmokeTest: false,

  // Sensor & Hardware State
  deadzoneByte: 0x20,
  reg0d4f: 0x00,
  reg0d48: 0xfc,
  rawDpiX: 3200,
  rawDpiY: 3200,
  lodMm: 1.2,
  debounceMs: 0,
  angleTuneDeg: 0,
  cogX: 0,
  cogY: 0,
  sleepSec: 60,
  angleSnap: false,
  buttonCombine: false,
  hyperMode: false,
  nvsMsync: false,
  nvsRipple: false,

  pendingFlashJob: null,
  flashCountdownTimer: null,
  flashSecondsLeft: 0,

  // Session-only 8K Receiver Firmware Verification (valid while connected + 30 min after disconnect)
  receiverLiveConnected: false,
  receiverLiveFw: "",
  receiverLastValidSeenMs: 0,
  receiverLastMismatchFw: "",

  // 8K Receiver (0xA856) & 8K Receiver Sync State (matching screenshot: Synchronized, 2 Slots, 36/68 us, 1:8 Balanced)
  dglSupported: false,
  dglFwLabel: "",
  dglMonitor: true,
  dglFeatPrio: true,
  dglFeatDirectEp1: true,
  dglFeatAckSync: true,
  dglTargetUs: 36,
  dglCc0Us: 68,
  dglMaxMotDepth: 2, // 2 = Balanced (250 us), 1 = Instant (Zero-Queue), 3 = Steady (375 us)
  dglCleanAck: true,
  dglAutoTin: false, // Hardware Auto-T_IN host USB phase lock
  dglTinMarginMode: 0, // 0 = 16 us Opt, 1 = 12 us Turbo, 2 = 22 us Safe, 3 = 10 us Ultra
  rxAckPll: true,
  ackFirstTryOnly: true,
  ackGainMode: 0, // 0 = Balanced (1:8), 1 = Fast (1:4), 2 = Smooth (1:16), 3 = Turbo (1:2)
  lowLatRf: false, // Runtime-toggleable Low-Latency RF wireless alignment (1K-8K wireless)
  mouseLowLatRfActive: false,
  fastClick: false, // Runtime-toggleable phase-locked 8K Omron D2FP optical click scan
  mouseFastClickActive: false,
  marginChecking: false,
  marginCheckSec: 0,
  marginCheckResult: "",
  marginCheckLevel: "idle",
  marginBase: null,
  q16RatioMode: 0,
  mouseClSupported: false,
  mouseRxAckLocked: false,
  mouseAckRetrySkips: 0,
  lastDglTel: null,
};

function applyPrefsObject(saved) {
  if (!saved || typeof saved !== "object" || Object.keys(saved).length === 0) return false;
  state.hasSavedPrefs = true;
  state.autoConnect = true;
  if (typeof saved.autoCheckUpdates === "boolean") state.autoCheckUpdates = saved.autoCheckUpdates;
  if (typeof saved.desiredMasterOn === "boolean") {
    state.desiredMasterOn = saved.desiredMasterOn;
  }
  if (typeof saved.syncMode === "string" && VALID_MODES.has(saved.syncMode)) state.syncMode = saved.syncMode;
  if (typeof saved.idleStream === "boolean") state.idleStream = saved.idleStream;
  if ([0, 1, 2].includes(saved.landingMode)) state.landingMode = saved.landingMode;
  if (typeof saved.noSmooth5050 === "boolean") state.noSmooth5050 = saved.noSmooth5050;
  if (typeof saved.noDownshift === "boolean") state.noDownshift = saved.noDownshift;
  if (typeof saved.manualTiming === "boolean") state.manualTiming = saved.manualTiming;
  if (typeof saved.usofPhaseUs === "number") state.usofPhaseUs = Math.max(20, Math.min(36, saved.usofPhaseUs));
  if (typeof saved.leadAuto === "boolean") state.leadAuto = saved.leadAuto;
  if (state.leadAuto) {
    state.leadUs = 60;
  } else if (typeof saved.leadUs === "number") {
    state.leadUs = Math.max(30, Math.min(80, saved.leadUs));
  }
  state.backupDiv =
    saved.bdivRev === 4 && typeof saved.backupDiv === "number" && saved.backupDiv >= 1 && saved.backupDiv <= 255
      ? Math.round(saved.backupDiv)
      : saved.bdivRev === 3 && [1, 2, 3, 4, 6].includes(saved.backupDiv)
        ? saved.backupDiv
        : 2;
  if (typeof saved.fixedFpsLock === "boolean") state.fixedFpsLock = saved.fixedFpsLock;
  if (typeof saved.paw0654Floor === "number" && saved.paw0654Floor >= 0 && saved.paw0654Floor <= 255) {
    state.paw0654Override = Math.round(saved.paw0654Floor);
  }
  if (typeof saved.usofSync === "boolean") state.usofSync = saved.usofSync;
  if (typeof saved.idleSyncLocked === "boolean") state.idleSyncLocked = saved.idleSyncLocked;
  state.noSkip = false;
  if (saved.reg0d48 === 0xfc || saved.reg0d48 === 0xfd) state.reg0d48 = saved.reg0d48;
  if ([0x00, 0x80, 0x81, 0x82].includes(saved.reg0d4f)) {
    state.reg0d4f = saved.reg0d4f;
    state.noSmooth5050 = saved.reg0d4f === 0x00;
  } else {
    state.reg0d4f = state.noSmooth5050 ? 0x00 : 0x80;
  }
  if ([0x00, 0x20, 0x3f].includes(saved.deadzoneByte)) state.deadzoneByte = saved.deadzoneByte;
  if (state.syncMode === "puresync-msync") {
    state.syncMode = "sensorlock-20k";
    state.reg0d48 = 0xfd;
  } else if (state.syncMode === "native-8k-msync") {
    state.syncMode = "native-8k";
    state.reg0d48 = 0xfd;
  }
  if (state.syncMode === "shutter-lock") {
    state.backupDiv = 2;
    state.fixedFpsLock = false;
    state.paw0654Override = 0x0e;
  } else if (state.syncMode === "sensorlock-20k" || state.syncMode === "puresync-raw") {
    state.backupDiv = 1;
    state.fixedFpsLock = true;
    state.paw0654Override = 0x14;
  } else if (state.syncMode === "native-8k") {
    state.fixedFpsLock = true;
    state.paw0654Override = Math.max(1, Math.min(20, Math.floor(pawDivToTiming(state.backupDiv).fps / 1000)));
  }
  if (typeof saved.dglMonitor === "boolean") state.dglMonitor = saved.dglMonitor;
  if (typeof saved.dglFeatPrio === "boolean") state.dglFeatPrio = saved.dglFeatPrio;
  if (typeof saved.dglFeatDirectEp1 === "boolean") state.dglFeatDirectEp1 = saved.dglFeatDirectEp1;
  if (typeof saved.dglFeatAckSync === "boolean") state.dglFeatAckSync = saved.dglFeatAckSync;
  if (typeof saved.dglTargetUs === "number") {
    const t = Math.round(saved.dglTargetUs);
    state.dglTargetUs = t >= 1 && t <= 124 ? t : 36;
  }
  if (typeof saved.dglCc0Us === "number") {
    const c = Math.round(saved.dglCc0Us);
    state.dglCc0Us = c >= 40 && c <= 82 ? c : 68;
  }
  if (typeof saved.rxAckPll === "boolean") state.rxAckPll = saved.rxAckPll;
  if ([1, 2, 3].includes(saved.dglMaxMotDepth)) state.dglMaxMotDepth = saved.dglMaxMotDepth;
  if (typeof saved.dglCleanAck === "boolean") state.dglCleanAck = saved.dglCleanAck;
  if (typeof saved.dglAutoTin === "boolean") state.dglAutoTin = saved.dglAutoTin;
  if ([0, 1, 2, 3].includes(saved.dglTinMarginMode)) state.dglTinMarginMode = saved.dglTinMarginMode;
  if (typeof saved.lowLatRf === "boolean") state.lowLatRf = saved.lowLatRf;
  if (typeof saved.fastClick === "boolean") state.fastClick = saved.fastClick;
  if (saved.r5bAckRev === 1 && typeof saved.ackFirstTryOnly === "boolean") {
    state.ackFirstTryOnly = saved.ackFirstTryOnly;
  } else {
    state.ackFirstTryOnly = true;
  }
  if ([0, 1, 2, 3].includes(saved.ackGainMode)) state.ackGainMode = saved.ackGainMode;
  if ([0, 1, 2].includes(saved.q16RatioMode)) state.q16RatioMode = saved.q16RatioMode;
  return true;
}

function loadPrefs() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return false;
    return applyPrefsObject(JSON.parse(raw));
  } catch {
    return false;
  }
}

async function loadPrefsFromDisk() {
  let loadedDisk = false;
  try {
    const disk = await window.pureSyncNative?.loadPrefs?.();
    if (disk && typeof disk === "object" && Object.keys(disk).length > 0) {
      loadedDisk = applyPrefsObject(disk);
      try {
        localStorage.setItem(STORAGE_KEY, JSON.stringify(disk));
      } catch {
        // ignore
      }
    }
  } catch {
    // ignore
  }
  if (!loadedDisk) {
    const loadedLocal = loadPrefs();
    if (loadedLocal) savePrefs();
  }
}

function buildPrefsPayload() {
  return {
    desiredMasterOn: state.desiredMasterOn,
    syncMode: state.syncMode,
    idleStream: state.idleStream,
    landingMode: state.landingMode,
    noSmooth5050: state.noSmooth5050,
    noDownshift: state.noDownshift,
    autoConnect: state.autoConnect,
    autoCheckUpdates: state.autoCheckUpdates,
    manualTiming: state.manualTiming,
    usofPhaseUs: state.usofPhaseUs,
    leadAuto: state.leadAuto,
    leadUs: state.leadUs,
    backupDiv: state.backupDiv,
    fixedFpsLock: state.fixedFpsLock,
    paw0654Floor: state.paw0654Override,
    usofSync: state.usofSync,
    idleSyncLocked: state.idleSyncLocked,
    noSkip: false,
    reg0d48: state.reg0d48,
    reg0d4f: state.reg0d4f,
    deadzoneByte: state.deadzoneByte,
    bdivRev: 4,
    r5bAckRev: 1,
    dglMonitor: state.dglMonitor,
    dglFeatPrio: state.dglFeatPrio,
    dglFeatDirectEp1: state.dglFeatDirectEp1,
    dglFeatAckSync: state.dglFeatAckSync,
    dglTargetUs: state.dglTargetUs,
    dglCc0Us: state.dglCc0Us,
    dglMaxMotDepth: state.dglMaxMotDepth,
    dglCleanAck: state.dglCleanAck,
    dglAutoTin: state.dglAutoTin,
    dglTinMarginMode: state.dglTinMarginMode,
    rxAckPll: state.rxAckPll,
    ackFirstTryOnly: state.ackFirstTryOnly,
    ackGainMode: state.ackGainMode,
    lowLatRf: state.lowLatRf,
    fastClick: state.fastClick,
    q16RatioMode: state.q16RatioMode,
  };
}

function savePrefs() {
  const payload = buildPrefsPayload();
  state.hasSavedPrefs = true;
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(payload));
  } catch {
    // ignore
  }
  try {
    window.pureSyncNative?.savePrefs?.(payload)?.catch?.(() => {});
  } catch {
    // ignore
  }
}

const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => Array.from(document.querySelectorAll(sel));

function setStatus(msg) {
  const el = $("#status-line");
  if (el) el.textContent = msg;
}

function setSwitch(el, on) {
  if (!el) return;
  el.classList.toggle("is-on", Boolean(on));
  el.setAttribute("aria-checked", on ? "true" : "false");
}

function formatSleepLabel(sec) {
  const n = Math.max(0, Math.round(Number(sec) || 0));
  if (n === 0) return "Never";
  if (n < 60 || n % 60 !== 0) return `${n} sec`;
  return `${n / 60} min`;
}

function syncSleepSelect(sel, sec) {
  if (!sel) return;
  const targetVal = String(Math.max(0, Math.round(Number(sec) || 0)));
  for (const opt of Array.from(sel.querySelectorAll('option[data-custom-sleep="1"]'))) {
    if (opt.value !== targetVal) opt.remove();
  }
  const hasOpt = Array.from(sel.options).some((o) => o.value === targetVal);
  if (!hasOpt) {
    const customOpt = document.createElement("option");
    customOpt.value = targetVal;
    customOpt.dataset.customSleep = "1";
    customOpt.textContent = formatSleepLabel(targetVal);
    sel.appendChild(customOpt);
  }
  sel.value = targetVal;
}

function formatProfileBtnLabel(idx, rawName) {
  const clean = String(rawName || "").trim();
  if (!clean || /^p(rofile)?\s*\d+$/i.test(clean)) return `Profile ${idx}`;
  return `${idx} · ${clean}`;
}

function effectiveTiming() {
  if (!state.manualTiming) {
    return {
      usofPhaseUs: 24,
      leadUs: state.syncMode === "shutter-lock" ? 57 : null,
      backupDiv: state.backupDiv,
      usofSync: true,
      idleSyncLocked: true,
      noSkip: state.noSkip,
    };
  }
  return {
    usofPhaseUs: state.usofPhaseUs,
    leadUs: state.leadAuto ? null : state.leadUs,
    backupDiv: state.backupDiv,
    usofSync: state.usofSync,
    idleSyncLocked: state.idleSyncLocked,
    noSkip: state.noSkip,
  };
}

// ---------- Guarded WebHID Enumeration (VID 0x36A7 ONLY) ----------

function filterSafeWlDevices(list) {
  return (list || []).filter(
    (d) =>
      d &&
      d.vendorId === ALLOWED_VID &&
      [PID_WIRELESS_8K, PID_WIRELESS_BL, PID_WIRED_USBC, PID_WIRED_BL].includes(d.productId)
  );
}

function wantDongleEnable() {
  return Boolean(state.dglMonitor || state.dglFeatPrio || state.dglFeatDirectEp1 || state.dglFeatAckSync);
}

async function acquireDongleCmdDevice({ authorize = false } = {}) {
  if (!navigator.hid) return null;
  if (state.rawCmdDevice && (state.rawCmdDevice.productId === PID_WIRELESS_8K || state.rawCmdDevice.productId === PID_WIRELESS_BL)) {
    return state.rawCmdDevice;
  }
  let devs = filterSafeWlDevices(await navigator.hid.getDevices());
  let rxDevs = devs.filter((d) => d.productId === PID_WIRELESS_8K || d.productId === PID_WIRELESS_BL);
  if (rxDevs.length === 0 && authorize) {
    await window.pureSyncNative?.authorizeWlHid?.();
    devs = filterSafeWlDevices(await navigator.hid.getDevices());
    rxDevs = devs.filter((d) => d.productId === PID_WIRELESS_8K || d.productId === PID_WIRELESS_BL);
  }
  if (rxDevs.length === 0) return null;
  return selectCompositeInterfaces(rxDevs).cmdDevice || null;
}

let dongleTempChain = Promise.resolve();

function runExclusiveTempDongle(rxCmd, fn) {
  const next = dongleTempChain.then(async () => {
    const tempTr = new WLMouseHidTransport({ cmdDevice: rxCmd, isNewProtocol: true });
    try {
      await tempTr.ensureOpen();
      return await fn(tempTr);
    } finally {
      await tempTr.close().catch(() => {});
    }
  });
  dongleTempChain = next.catch(() => {});
  return next;
}

async function withDongleTransport(fn) {
  if (state.transport && !state.isWired && state.transport.productId === PID_WIRELESS_8K) {
    return fn(state.transport);
  }
  const rxCmd = await acquireDongleCmdDevice({ authorize: false });
  if (!rxCmd || rxCmd.productId !== PID_WIRELESS_8K) return null;
  return runExclusiveTempDongle(rxCmd, fn);
}

// ---------- 8K Receiver Firmware Check & 30-Minute Single-Cable Grace Window ----------

function recordReceiverConnected(version) {
  const clean = String(version || "").trim();
  if (!clean || clean === "0.0.0.0") return;
  state.receiverLiveConnected = true;
  state.receiverLiveFw = clean;
  if (clean === REQUIRED_RECEIVER_FW) {
    state.receiverLastValidSeenMs = Date.now();
    state.receiverLastMismatchFw = "";
  } else {
    state.receiverLastValidSeenMs = 0;
    state.receiverLastMismatchFw = clean;
  }
}

function markReceiverDisconnected() {
  if (state.receiverLiveConnected) {
    if (state.receiverLiveFw === REQUIRED_RECEIVER_FW) {
      // Refresh timestamp on unplug so user gets a full 30-minute window to swap their USB-C cable to the mouse
      state.receiverLastValidSeenMs = Date.now();
    }
    state.receiverLiveConnected = false;
    state.receiverLiveFw = "";
  }
  state.dglSupported = false;
  state.dglFwLabel = "";
  state.lastDglTel = null;
}

function getReceiverGateStatus(now = Date.now()) {
  if (state.receiverLiveConnected && state.receiverLiveFw) {
    if (state.receiverLiveFw === REQUIRED_RECEIVER_FW) {
      return {
        ok: true,
        mode: "live",
        fw: state.receiverLiveFw,
        minutesLeft: 30,
        pillText: `RX v${state.receiverLiveFw}`,
        pillClass: "is-ready",
        pillTitle: `8K Receiver connected on v${state.receiverLiveFw}`,
        modalBanner: `8K Receiver verified · v${state.receiverLiveFw} (connected)`,
        modalClass: "is-ok",
        blockReason: "",
      };
    }
    return {
      ok: false,
      mode: "mismatch",
      fw: state.receiverLiveFw,
      minutesLeft: 0,
      pillText: `RX v${state.receiverLiveFw} !`,
      pillClass: "is-error",
      pillTitle: `8K Receiver is on v${state.receiverLiveFw} — update to v${REQUIRED_RECEIVER_FW}`,
      modalBanner: `8K Receiver is on v${state.receiverLiveFw} — v${REQUIRED_RECEIVER_FW} required`,
      modalClass: "is-error",
      blockReason: `Flash blocked: update your 8K Receiver to firmware v${REQUIRED_RECEIVER_FW} in WLMouse Hub first so your mouse and receiver stay compatible.`,
    };
  }

  if (state.receiverLastValidSeenMs > 0) {
    const elapsedMs = Math.max(0, now - state.receiverLastValidSeenMs);
    if (elapsedMs <= RECEIVER_GRACE_MS) {
      const minsLeft = Math.max(1, Math.ceil((RECEIVER_GRACE_MS - elapsedMs) / 60000));
      return {
        ok: true,
        mode: "grace",
        fw: REQUIRED_RECEIVER_FW,
        minutesLeft: minsLeft,
        pillText: `RX v${REQUIRED_RECEIVER_FW} (${minsLeft}m)`,
        pillClass: "is-ready",
        pillTitle: `8K Receiver v${REQUIRED_RECEIVER_FW} verified · ${minsLeft} min remaining before re-check`,
        modalBanner: `8K Receiver v${REQUIRED_RECEIVER_FW} verified (${minsLeft} min window remaining)`,
        modalClass: "is-ok",
        blockReason: "",
      };
    }
    return {
      ok: false,
      mode: "expired",
      fw: "",
      minutesLeft: 0,
      pillText: "Re-check 8K RX",
      pillClass: "is-warn",
      pillTitle: "8K Receiver disconnected for over 30 minutes — reconnect to verify",
      modalBanner: "8K Receiver verification expired (>30 min disconnected)",
      modalClass: "is-warn",
      blockReason: `Your 8K Receiver has been disconnected for over 30 minutes. Plug in your 8K Receiver briefly so PureSync can re-verify firmware v${REQUIRED_RECEIVER_FW}, then reconnect your mouse via USB-C.`,
    };
  }

  if (state.receiverLastMismatchFw) {
    return {
      ok: false,
      mode: "mismatch",
      fw: state.receiverLastMismatchFw,
      minutesLeft: 0,
      pillText: `RX v${state.receiverLastMismatchFw} !`,
      pillClass: "is-error",
      pillTitle: `8K Receiver was seen on v${state.receiverLastMismatchFw} — v${REQUIRED_RECEIVER_FW} required`,
      modalBanner: `8K Receiver detected on v${state.receiverLastMismatchFw} — v${REQUIRED_RECEIVER_FW} required`,
      modalClass: "is-error",
      blockReason: `Update your 8K Receiver to firmware v${REQUIRED_RECEIVER_FW} in WLMouse Hub and connect it to verify before flashing PureSync.`,
    };
  }

  return {
    ok: false,
    mode: "unverified",
    fw: "",
    minutesLeft: 0,
    pillText: "Connect 8K RX",
    pillClass: "is-warn",
    pillTitle: `Plug in your 8K Receiver once to verify firmware v${REQUIRED_RECEIVER_FW}`,
    modalBanner: `8K Receiver not verified yet (v${REQUIRED_RECEIVER_FW} required)`,
    modalClass: "is-warn",
    blockReason: `Plug in your Beast X V2 8K Receiver first so PureSync can confirm it is on v${REQUIRED_RECEIVER_FW}. Once verified, it stays valid for 30 minutes after unplugging so you can use a single cable to flash your mouse.`,
  };
}

let rxProbeInFlight = null;

async function syncDonglePureSyncFromTransport(dglTr, { applyAuto = false, syncUiFromHw = false } = {}) {
  if (!dglTr || dglTr.productId !== PID_WIRELESS_8K) return;
  const dglTel = await dglTr.getDonglePureSyncTelemetry("high").catch(() => ({ supported: false }));
  if (!dglTel?.supported) {
    state.dglSupported = false;
    state.dglFwLabel = state.receiverLiveFw ? `Stock v${state.receiverLiveFw}` : "";
    state.lastDglTel = null;
    return;
  }
  const lbl = await dglTr.getDonglePureSyncFwLabel("normal").catch(() => "");
  state.dglSupported = true;
  state.dglFwLabel = lbl || "0.0.15.0-PureSync RX";

  const wantMarginUs = TIN_MARGIN_US[state.dglTinMarginMode] ?? 16;
  const expectedTargetUs =
    state.dglAutoTin && dglTel.hasTinExt && dglTel.tinLocked
      ? (dglTel.hostTinUs - wantMarginUs + 125) % 125
      : state.dglTargetUs;
  const dglDrifted =
    dglTel.enabled &&
    state.hasSavedPrefs &&
    (dglTel.maxMotDepth !== state.dglMaxMotDepth ||
      (!state.dglAutoTin && dglTel.targetUs !== expectedTargetUs) ||
      (dglTel.hasTinExt &&
        (Boolean(dglTel.autoTinEn) !== Boolean(state.dglAutoTin) ||
          (state.dglAutoTin && dglTel.tinMarginUs !== wantMarginUs))) ||
      (dglTel.featUsofPrio && dglTel.cc0Us !== state.dglCc0Us) ||
      Boolean(dglTel.featUsofPrio) !== Boolean(state.dglFeatPrio) ||
      Boolean(dglTel.featDirectEp1) !== Boolean(state.dglFeatDirectEp1) ||
      Boolean(dglTel.featAckSync) !== Boolean(state.dglFeatAckSync));

  if (
    applyAuto &&
    state.autoConnect &&
    state.desiredMasterOn &&
    wantDongleEnable() &&
    (!dglTel.enabled || dglDrifted)
  ) {
    const en = wantDongleEnable();
    const restored = await dglTr
      .configureDonglePureSync({
        enable: en,
        featUsofPrio: state.dglFeatPrio,
        featDirectEp1: state.dglFeatDirectEp1,
        featAckSync: state.dglFeatAckSync,
        targetUs: state.dglTargetUs,
        cc0Us: state.dglCc0Us,
        maxMotDepth: state.dglMaxMotDepth,
        cleanAckFilter: state.dglCleanAck,
        autoTin: state.dglAutoTin,
        tinMarginMode: state.dglTinMarginMode,
      })
      .catch(() => dglTel);
    state.lastDglTel = restored?.supported ? restored : dglTel;
    return;
  }

  state.lastDglTel = dglTel;
  // Sync live RX layer settings when active on receiver (manual Sync, or first launch with no saved prefs yet);
  // never overwrite saved user preferences when receiver is cold-booted (!enabled).
  if ((syncUiFromHw || !state.hasSavedPrefs) && dglTel.enabled) {
    state.dglMonitor = Boolean(dglTel.enabled);
    state.dglFeatPrio = Boolean(dglTel.featUsofPrio);
    state.dglFeatDirectEp1 = Boolean(dglTel.featDirectEp1);
    state.dglFeatAckSync = Boolean(dglTel.featAckSync);
    if (dglTel.hasTinExt) {
      state.dglAutoTin = Boolean(dglTel.autoTinEn);
      state.dglTinMarginMode = tinMarginUsToMode(dglTel.tinMarginUs);
    }
    if (!state.dglAutoTin && dglTel.targetUs >= 1 && dglTel.targetUs <= 124) state.dglTargetUs = dglTel.targetUs;
    if (dglTel.featUsofPrio && dglTel.cc0Us >= 35 && dglTel.cc0Us <= 105) state.dglCc0Us = dglTel.cc0Us;
    if ([1, 2, 3].includes(dglTel.maxMotDepth)) state.dglMaxMotDepth = dglTel.maxMotDepth;
    if (typeof dglTel.cleanAckOn === "boolean") state.dglCleanAck = dglTel.cleanAckOn;
  }
}

async function probeReceiverFirmware({ authorize = false, applyAuto = false, syncUiFromHw = false } = {}) {
  if (state.flashing || !navigator.hid) return getReceiverGateStatus();
  if (rxProbeInFlight) return rxProbeInFlight;

  rxProbeInFlight = (async () => {
    try {
      if (state.transport && !state.isWired && state.transport.productId === PID_WIRELESS_8K) {
        const info = await state.transport.getFirmwareInfo(DeviceTarget.Dongle, "high").catch(() => null);
        if (info?.valid && info.reportedPid !== PID_WIRED_USBC) {
          recordReceiverConnected(info.version);
          await syncDonglePureSyncFromTransport(state.transport, { applyAuto, syncUiFromHw });
          return getReceiverGateStatus();
        }
      }

      let devs = filterSafeWlDevices(await navigator.hid.getDevices());
      let rxDevs = devs.filter((d) => d.productId === PID_WIRELESS_8K);
      if (rxDevs.length === 0 && authorize) {
        await window.pureSyncNative?.authorizeWlHid?.();
        devs = filterSafeWlDevices(await navigator.hid.getDevices());
        rxDevs = devs.filter((d) => d.productId === PID_WIRELESS_8K);
      }

      if (rxDevs.length === 0) {
        markReceiverDisconnected();
        return getReceiverGateStatus();
      }

      const picked = selectCompositeInterfaces(rxDevs);
      if (!picked.cmdDevice) {
        markReceiverDisconnected();
        return getReceiverGateStatus();
      }

      await runExclusiveTempDongle(picked.cmdDevice, async (tempTr) => {
        const info = await tempTr.getFirmwareInfo(DeviceTarget.Dongle, "high");
        if (info?.valid && info.reportedPid !== PID_WIRED_USBC) {
          recordReceiverConnected(info.version);
          await syncDonglePureSyncFromTransport(tempTr, { applyAuto, syncUiFromHw });
        } else {
          markReceiverDisconnected();
        }
      });
    } catch {
      markReceiverDisconnected();
    }
    return getReceiverGateStatus();
  })();

  try {
    const status = await rxProbeInFlight;
    renderHeader();
    if (state.pendingFlashJob && !$("#flash-modal")?.classList.contains("hidden")) {
      syncFlashModalGate();
    }
    return status;
  } finally {
    rxProbeInFlight = null;
  }
}

async function acquireBestDevice({ promptIfEmpty = true } = {}) {
  if (!navigator.hid) return null;
  let devs = filterSafeWlDevices(await navigator.hid.getDevices());
  if (devs.length === 0 || promptIfEmpty) {
    await window.pureSyncNative?.authorizeWlHid?.();
    devs = filterSafeWlDevices(await navigator.hid.getDevices());
  }
  if (devs.length === 0 && promptIfEmpty) {
    try {
      const req = await navigator.hid.requestDevice({
        filters: [
          { vendorId: ALLOWED_VID, productId: PID_WIRED_USBC },
          { vendorId: ALLOWED_VID, productId: PID_WIRELESS_8K },
          { vendorId: ALLOWED_VID, productId: PID_WIRED_BL },
        ],
      });
      devs = filterSafeWlDevices(req.length ? req : await navigator.hid.getDevices());
    } catch {
      // user cancelled or none connected
    }
  }
  if (devs.length === 0) return null;

  // Prefer Wired USB-C (0xA857 / 0xB857) when plugged in so USB-C flashing & wired sync work immediately
  const wired = devs.filter((d) => d.productId === PID_WIRED_USBC || d.productId === PID_WIRED_BL);
  const wireless = devs.filter((d) => d.productId === PID_WIRELESS_8K || d.productId === PID_WIRELESS_BL);

  for (const group of [wired, wireless]) {
    if (group.length === 0) continue;
    const picked = selectCompositeInterfaces(group);
    if (picked.cmdDevice) {
      return { picked, isWired: group === wired };
    }
  }

  // If Electron only authorized one sub-collection on first requestDevice, request once more to grab 0xFFFF vendor collection
  if (promptIfEmpty) {
    for (let i = 0; i < 3; i++) {
      try {
        await navigator.hid.requestDevice({ filters: [{ vendorId: ALLOWED_VID }] });
      } catch {
        break;
      }
      const retryDevs = filterSafeWlDevices(await navigator.hid.getDevices());
      const w2 = retryDevs.filter((d) => d.productId === PID_WIRED_USBC || d.productId === PID_WIRED_BL);
      const r2 = retryDevs.filter((d) => d.productId === PID_WIRELESS_8K);
      for (const group of [w2, r2]) {
        if (group.length === 0) continue;
        const picked = selectCompositeInterfaces(group);
        if (picked.cmdDevice) return { picked, isWired: group === w2 };
      }
    }
  }
  return null;
}

let connectInFlight = null;
let wakeTimer1 = null;
let wakeTimer2 = null;

async function connectAndSync(opts = {}) {
  if (state.flashing) return;
  if (connectInFlight) return connectInFlight;
  connectInFlight = _doConnectAndSync(opts).finally(() => {
    connectInFlight = null;
  });
  return connectInFlight;
}

async function _doConnectAndSync({ promptIfEmpty = true, applyAuto = false } = {}) {
  if (state.flashing) return;
  try {
    if (state.transport) {
      await state.transport.close().catch(() => {});
      state.transport = null;
    }

    const found = await acquireBestDevice({ promptIfEmpty });
    if (!found) {
      state.connected = false;
      state.rawCmdDevice = null;
      markReceiverDisconnected();
      renderAll();
      const rxGate = getReceiverGateStatus();
      setStatus(
        rxGate.ok && rxGate.mode === "grace"
          ? `8K Receiver v${REQUIRED_RECEIVER_FW} verified (${rxGate.minutesLeft}m window) · connect mouse via USB-C`
          : "No Beast X V2 detected · click Connect"
      );
      return;
    }

    const { picked, isWired } = found;
    state.rawCmdDevice = picked.cmdDevice;
    state.isWired = isWired;

    // If device is sitting in ROM/staging bootloader (0xB857 Mouse or 0xB856 8K Receiver)
    if (picked.cmdDevice.productId === PID_WIRED_BL || picked.cmdDevice.productId === PID_WIRELESS_BL) {
      state.connected = true;
      state.slkSupported = false;
      const isRxBl = picked.cmdDevice.productId === PID_WIRELESS_BL;
      state.fwLabel = isRxBl ? "RX Staging (0xB856)" : "Bootloader Staging (0xB857)";
      if (!isRxBl) await probeReceiverFirmware({ authorize: true });
      renderAll();
      setStatus(isRxBl ? "8K Receiver Staging Mode ready for Stock Restore" : "USB-C Staging Mode ready for Firmware Flash");
      return;
    }

    const tr = new WLMouseHidTransport({
      cmdDevice: picked.cmdDevice,
      lcdDevice: picked.lcdDevice,
      inputDevice: picked.inputDevice,
      isNewProtocol: true,
    });
    await tr.ensureOpen();
    state.transport = tr;
    state.connected = true;
    state.profileNamesLoaded = false;

    tr.onNotification((ev) => {
      if (!ev) return;
      if (ev.type === "battery") {
        state.battery = { percent: ev.percent, charging: ev.charging };
        renderHeader();
      } else if (ev.type === "profile" && ev.profileId >= 1 && ev.profileId <= 3 && !state.flashing) {
        state.profileId = ev.profileId;
        renderPerfCard();
        setTimeout(() => refreshHardwareSnapshot({ applyAuto: false, keepDesiredPipeline: true }), 120);
      } else if (ev.type === "dpi") {
        if (ev.stage >= 1 && ev.stage <= 6) state.activeStage = ev.stage;
        if (ev.x > 0 && state.stages[state.activeStage - 1]) {
          state.stages[state.activeStage - 1] = { x: ev.x, y: ev.y || ev.x };
        }
        renderPerfCard();
      } else if (ev.type === "pollingRate" && ev.hz) {
        state.pollingHz = ev.hz;
        renderAll();
      } else if (ev.type === "lod" && ev.mm) {
        state.lodMm = lodIndexToMm(lodMmToIndex(ev.mm));
        renderPerfCard();
      } else if (ev.type === "debounce" && typeof ev.ms === "number") {
        state.debounceMs = ev.ms;
        renderPerfCard();
      } else if (ev.type === "angleSnap" && typeof ev.enabled === "boolean") {
        state.angleSnap = ev.enabled;
        renderPerfCard();
      } else if (ev.type === "angleTune" && typeof ev.degrees === "number") {
        state.angleTuneDeg = ev.degrees;
        renderPerfCard();
      } else if (ev.type === "sleepTime" && typeof ev.seconds === "number") {
        state.sleepSec = ev.seconds <= 0 ? 0 : ev.seconds;
        renderPerfCard();
      } else if (ev.type === "link" && !state.flashing) {
        if (wakeTimer1) {
          clearTimeout(wakeTimer1);
          wakeTimer1 = null;
        }
        if (wakeTimer2) {
          clearTimeout(wakeTimer2);
          wakeTimer2 = null;
        }
        if (!ev.connected) {
          state.mouseAsleep = true;
        } else {
          // Mouse woke from wireless sleep / re-linked to 8K receiver -> auto-restore PureSync & sensor regs!
          state.mouseAsleep = false;
          wakeTimer1 = setTimeout(() => {
            wakeTimer1 = null;
            refreshHardwareSnapshot({ applyAuto: true });
          }, 350);
          wakeTimer2 = setTimeout(() => {
            wakeTimer2 = null;
            if (
              !state.flashing &&
              state.connected &&
              !state.isWired &&
              (state.mouseAsleep || (state.desiredMasterOn && !state.masterOn) || state.hasSavedPrefs)
            ) {
              refreshHardwareSnapshot({ applyAuto: true });
            }
          }, 1500);
        }
      }
    });

    await refreshHardwareSnapshot({ applyAuto });
  } catch (err) {
    state.connected = false;
    renderAll();
    setStatus(`Connection idle: ${err?.message || "wake mouse"}`);
  }
}

let snapshotInFlight = null;
let queuedSnapshotOpts = null;

async function refreshHardwareSnapshot(opts = {}) {
  if (snapshotInFlight) {
    queuedSnapshotOpts = {
      applyAuto: Boolean(queuedSnapshotOpts?.applyAuto || opts.applyAuto),
      keepDesiredPipeline: Boolean(queuedSnapshotOpts?.keepDesiredPipeline || opts.keepDesiredPipeline),
    };
    return snapshotInFlight;
  }
  snapshotInFlight = (async () => {
    await refreshHardwareSnapshotBody(opts);
    while (queuedSnapshotOpts) {
      const next = queuedSnapshotOpts;
      queuedSnapshotOpts = null;
      await refreshHardwareSnapshotBody(next);
    }
  })();
  try {
    return await snapshotInFlight;
  } finally {
    snapshotInFlight = null;
  }
}

async function refreshHardwareSnapshotBody({ applyAuto = false, keepDesiredPipeline = false } = {}) {
  const tr = state.transport;
  if (!tr || state.flashing) return;

  if (!state.isWired && tr.productId === PID_WIRELESS_8K) {
    const rxInfo = await tr.getFirmwareInfo(DeviceTarget.Dongle, "high").catch(() => null);
    if (rxInfo?.valid && rxInfo.reportedPid !== PID_WIRED_USBC) {
      recordReceiverConnected(rxInfo.version);
    }
    await syncDonglePureSyncFromTransport(tr, { applyAuto, syncUiFromHw: !applyAuto && !keepDesiredPipeline });
  } else {
    await probeReceiverFirmware({ authorize: true, applyAuto, syncUiFromHw: !applyAuto && !keepDesiredPipeline });
  }

  const fwVer = await tr.getFirmwareVersion(DeviceTarget.Mouse).catch(() => "");
  if (!state.isWired && (!fwVer || fwVer === "0.0.0.0")) {
    state.mouseAsleep = true;
    state.slkSupported = false;
    state.mouseClSupported = false;
    state.mouseRxAckLocked = false;
    state.masterOn = false;
    state.fwLabel = state.dglFwLabel || (state.receiverLiveFw ? `RX v${state.receiverLiveFw}` : "Mouse Asleep");
    renderAll();
    const rxGate = getReceiverGateStatus();
    setStatus(
      state.dglSupported
        ? `${state.dglFwLabel} ready · wake mouse for wireless sync or test RX toggles`
        : rxGate.ok
          ? `8K Receiver v${REQUIRED_RECEIVER_FW} verified · wake mouse or swap cable to USB-C`
          : rxGate.mode === "mismatch"
            ? `8K Receiver on v${rxGate.fw} — update receiver to v${REQUIRED_RECEIVER_FW} in WLMouse Hub`
            : "8K Receiver connected · wake mouse"
    );
    return;
  }
  state.mouseAsleep = false;
  state.fwVersion = fwVer || "0.0.15.0";
  const bat = await tr.getBattery("normal").catch(() => null);
  if (bat && bat.percent > 0) state.battery = bat;

  const profId = await tr.getProfileId().catch(() => 1);
  state.profileId = Math.max(1, Math.min(3, profId || 1));

  if (!state.profileNamesLoaded) {
    const names = ["", "", ""];
    for (let p = 1; p <= 3; p++) {
      names[p - 1] = (await tr.getProfileName(p).catch(() => "")) || "";
    }
    state.profileNames = names;
    state.profileNamesLoaded = true;
  }

  const hz = await tr.getPollingRate(state.profileId).catch(() => 8000);
  if (hz) state.pollingHz = hz;

  const dpiInfo = await tr.getDpiStages(state.profileId, 6).catch(() => null);
  if (dpiInfo && dpiInfo.count > 0) {
    state.dpiCount = dpiInfo.count;
    const src = dpiInfo.allStages?.length === 6 ? dpiInfo.allStages : dpiInfo.stages;
    for (let i = 0; i < src.length && i < 6; i++) {
      state.stages[i] = src[i];
    }
  }
  const actStage = await tr.getActiveDpi(state.profileId).catch(() => 1);
  if (actStage >= 1 && actStage <= 6) {
    state.activeStage = Math.min(actStage, state.dpiCount);
  }

  // Read normal-mode calibration controls (LOD slider, Click Debounce, Angle Tune, Angle Snap, Sleep Time)
  const lod = await tr.getLod(state.profileId).catch(() => null);
  if (lod?.mm) state.lodMm = lodIndexToMm(lodMmToIndex(lod.mm));
  const deb = await tr.getDebounce(state.profileId).catch(() => null);
  if (typeof deb === "number") state.debounceMs = deb;
  const ang = await tr.getAngleTune(state.profileId).catch(() => null);
  if (typeof ang === "number") state.angleTuneDeg = ang;
  const asnap = await tr.getSensorFlag("AngleSnap", state.profileId).catch(() => null);
  if (typeof asnap === "boolean") state.angleSnap = asnap;
  const slp = await tr.getSleepTime(state.profileId).catch(() => null);
  if (typeof slp === "number" && slp >= 0) state.sleepSec = slp;

  const slk = await tr.getSensorLockTelemetry("high").catch(() => ({ supported: false }));
  state.slkSupported = Boolean(slk?.supported);

  if (state.slkSupported) {
    const lbl = await tr.getSensorLockFwLabel("normal").catch(() => "");
    state.fwLabel = lbl || `${state.fwVersion}-PureSync`;
    const st85Probe = await tr.getNoSkipStats("normal").catch(() => ({ supported: false }));
    state.mouseClSupported = Boolean(st85Probe?.hasR5Stats || /\bCL\b|PureSync/i.test(state.fwLabel));

    // When switching onboard profiles while PureSync is open, preserve user's active PureSync pipeline on the new profile
    if (keepDesiredPipeline && state.desiredMasterOn) {
      state.masterOn = true;
      const pName = state.profileNames[state.profileId - 1];
      await applyPipelineConfig(
        `Profile ${state.profileId}${pName ? ` (${pName})` : ""} · PureSync Active`
      );
      return;
    }

    // If mouse woke from deep sleep / cold boot (!slk.active) and user left PureSync ON,
    // immediately restore all saved Mouse & 8K Receiver settings before reading cold-boot defaults!
    if (applyAuto && state.autoConnect && state.desiredMasterOn && !slk.active) {
      state.masterOn = true;
      await applyPipelineConfig(
        `Connected · ${state.isWired ? "USB-C Wired" : "8K Wireless"} · PureSync Active`
      );
      return;
    }

    const st85 = await tr.getNoSkipStats("normal").catch(() => ({ supported: false }));
    state.masterOn = Boolean(slk.active);
    if (slk.active) {
      state.desiredMasterOn = true;
      // If mouse stayed warm (light sleep) while 8K Receiver cold-booted (PC reboot), re-sync receiver!
      if (applyAuto && state.dglSupported && wantDongleEnable() && !state.lastDglTel?.enabled) {
        await applyDongleConfig("Receiver synced", { silent: true });
      }

      const preferSavedOnAuto = applyAuto && state.hasSavedPrefs;
      if (!preferSavedOnAuto) {
        if (slk.syncMode && VALID_MODES.has(slk.syncMode)) {
          state.syncMode = slk.syncMode;
        }
        state.idleStream = Boolean(slk.idleStream);
        if (slk.leadUs >= 30 && slk.leadUs <= 80) {
          state.leadUs = slk.leadUs;
          state.leadAuto = false;
        }
        if (slk.usofPhaseUs >= 20 && slk.usofPhaseUs <= 36) {
          state.usofPhaseUs = slk.usofPhaseUs;
        }
        if (st85?.supported) {
          if (st85.hasFinePaw && st85.paw0653 >= 1 && st85.paw0653 <= 255) {
            state.paw0654Override = st85.paw0654 & 0xff;
            if (slk.trigMode === 3 && st85.paw0653 !== 1) {
              state.syncMode = "native-8k";
              state.backupDiv = st85.paw0653;
            } else if (slk.trigMode === 4 && st85.paw0653 !== 1) {
              state.syncMode = "native-8k-msync";
              state.backupDiv = st85.paw0653;
            } else if (slk.trigMode === 2) {
              state.backupDiv = st85.paw0653;
            }
          }
          state.landingMode = st85.landingMode ?? 1;
          state.lowLatRf = Boolean(st85.lowLatRfEn);
          state.mouseLowLatRfActive = Boolean(st85.lowLatRfActive);
          state.fastClick = Boolean(st85.fastClickEn);
          state.mouseFastClickActive = Boolean(st85.fastClickActive);
          if (st85.hasRawFlags) {
            state.noSmooth5050 = Boolean(st85.noSmooth5050);
            state.noDownshift = Boolean(st85.noDownshift);
            state.fixedFpsLock = Boolean(st85.fixedFpsLock);
            state.mouseRxAckLocked = Boolean(st85.rxAckLocked);
            if (state.mouseClSupported) {
              state.rxAckPll = Boolean(st85.rxAckPll);
              state.ackFirstTryOnly = Boolean(st85.ackFirstTryOnly);
              if ([0, 1, 2, 3].includes(st85.ackGainMode)) state.ackGainMode = st85.ackGainMode;
            }
          }
          if (st85.hasR5Stats) state.mouseAckRetrySkips = st85.ackRetrySkips || 0;
        } else {
          state.mouseRxAckLocked = false;
          state.mouseLowLatRfActive = false;
          state.mouseFastClickActive = false;
        }
      } else {
        if (st85?.supported) {
          state.mouseLowLatRfActive = Boolean(st85.lowLatRfActive);
          state.mouseFastClickActive = Boolean(st85.fastClickActive);
        }
        if (st85?.hasRawFlags) state.mouseRxAckLocked = Boolean(st85.rxAckLocked);
        if (st85?.hasR5Stats) state.mouseAckRetrySkips = st85.ackRetrySkips || 0;
        // If mouse stayed active across wake/restart but drifted from saved gain/timing/flags, re-apply saved pipeline
        const effLead = state.leadAuto ? (state.syncMode === "shutter-lock" ? 60 : 62) : state.leadUs;
        const mouseDrifted =
          (slk.leadUs >= 30 && slk.leadUs <= 80 && slk.leadUs !== effLead) ||
          Boolean(slk.idleStream) !== Boolean(state.idleStream) ||
          (st85?.supported &&
            (st85.landingMode !== state.landingMode ||
              Boolean(st85.lowLatRfEn) !== Boolean(state.lowLatRf) ||
              Boolean(st85.fastClickEn) !== Boolean(state.fastClick))) ||
          (st85?.hasRawFlags &&
            (Boolean(st85.noSmooth5050) !== Boolean(state.noSmooth5050) ||
              Boolean(st85.noDownshift) !== Boolean(state.noDownshift) ||
              (state.mouseClSupported && st85.ackGainMode !== state.ackGainMode)));
        if (mouseDrifted) {
          await applyPipelineConfig(
            `Connected · ${state.isWired ? "USB-C Wired" : "8K Wireless"} · PureSync Active`
          );
          return;
        }
      }
    } else {
      // Mouse is on Stock Path (PureSync OFF): keep user's saved preferences intact!
      state.desiredMasterOn = false;
      state.mouseRxAckLocked = false;
      state.mouseLowLatRfActive = false;
      state.mouseFastClickActive = false;
      if (st85?.hasR5Stats) state.mouseAckRetrySkips = st85.ackRetrySkips || 0;
    }

    // Read live PAW3955HS registers when sensor is awake.
    // On wake/auto-connect, PAW3955HS power-cycles 0x06:0x6B (Rest Deadzone) back to 0x20 (Clean)
    // and 0x0D:0x4F (Medium/Heavy smoothing) back to 0x80 (Light) — restore user's saved values
    // instead of letting the sensor's wake default overwrite saved preferences!
    if (slk.sensorOk) {
      const r0d4f = await tr.readPawReg(0x0d, 0x4f, 1).catch(() => null);
      const r0d48 = await tr.readPawReg(0x0d, 0x48, 1).catch(() => null);
      const r0544 = await tr.readPawReg(0x05, 0x44, 1).catch(() => null);
      const r066b = await tr.readPawReg(0x06, 0x6b, 1).catch(() => null);
      const dpi4 = await tr.readPawReg(0x00, 0x48, 4).catch(() => null);
      const preserveSavedRegs = (applyAuto && state.hasSavedPrefs) || !slk.active;

      if (preserveSavedRegs) {
        if (
          applyAuto &&
          state.hasSavedPrefs &&
          [0x00, 0x20, 0x3f].includes(state.deadzoneByte) &&
          r066b &&
          r066b[0] !== state.deadzoneByte &&
          (slk.active || state.deadzoneByte !== 0x20)
        ) {
          await tr.writePawReg(0x06, 0x6b, state.deadzoneByte).catch(() => {});
        }
        if (
          applyAuto &&
          slk.active &&
          state.hasSavedPrefs &&
          (state.reg0d4f === 0x81 || state.reg0d4f === 0x82) &&
          r0d4f &&
          r0d4f[0] !== state.reg0d4f
        ) {
          await tr.writePawReg(0x0d, 0x4f, state.reg0d4f).catch(() => {});
          await tr.writePawReg(0x00, 0x47, 0x01).catch(() => {});
        }
      } else {
        if (r0d4f) {
          state.reg0d4f = r0d4f[0];
          if (slk.active && !st85?.hasRawFlags) state.noSmooth5050 = r0d4f[0] === 0x00;
        }
        if (r0d48) state.reg0d48 = r0d48[0];
        if (r0544 && slk.active && !st85?.hasRawFlags) {
          state.noDownshift = (r0544[0] & 0x40) !== 0;
        }
        if (r066b && [0x00, 0x20, 0x3f].includes(r066b[0])) state.deadzoneByte = r066b[0];
      }
      if (dpi4 && dpi4.length >= 4) {
        state.rawDpiX = (dpi4[0] | (dpi4[1] << 8)) + 1;
        state.rawDpiY = (dpi4[2] | (dpi4[3] << 8)) + 1;
      }
    }
    if (slk.active || !state.hasSavedPrefs) {
      savePrefs();
    }
  } else {
    state.fwLabel = `Stock v${state.fwVersion}`;
    state.mouseClSupported = false;
    state.mouseRxAckLocked = false;
    state.masterOn = false;
  }

  renderAll();
  setStatus(
    state.slkSupported
      ? `Connected · ${state.isWired ? "USB-C Wired" : "8K Wireless"} · ${
          state.masterOn ? "PureSync Active" : "Stock Path"
        }`
      : `Connected · Official Stock v${state.fwVersion}`
  );
}

// ---------- Core PureSync Pipeline & 8K Receiver A/B Apply ----------

let dongleApplyInFlight = null;
let pendingDongleApply = null;

async function applyDongleConfig(
  reason = "Applied 8K Receiver configuration",
  { resetMinMax = false, resetCounters = false, recalTin = false, silent = false } = {}
) {
  if (state.flashing) return;
  savePrefs();
  renderAll();
  if (!state.dglSupported) {
    if (!silent) setStatus(reason);
    return;
  }

  if (dongleApplyInFlight) {
    pendingDongleApply = {
      reason,
      resetMinMax: Boolean(pendingDongleApply?.resetMinMax || resetMinMax),
      resetCounters: Boolean(pendingDongleApply?.resetCounters || resetCounters),
      recalTin: Boolean(pendingDongleApply?.recalTin || recalTin),
      silent: Boolean(pendingDongleApply ? pendingDongleApply.silent && silent : silent),
    };
    return dongleApplyInFlight;
  }

  dongleApplyInFlight = (async () => {
    let req = { reason, resetMinMax, resetCounters, recalTin, silent };
    while (req) {
      pendingDongleApply = null;
      try {
        const enable = wantDongleEnable();
        let tel = await withDongleTransport((dglTr) =>
          dglTr.configureDonglePureSync({
            enable,
            featUsofPrio: state.dglFeatPrio,
            featDirectEp1: state.dglFeatDirectEp1,
            featAckSync: state.dglFeatAckSync,
            targetUs: state.dglTargetUs,
            cc0Us: state.dglCc0Us,
            maxMotDepth: state.dglMaxMotDepth,
            cleanAckFilter: state.dglCleanAck,
            autoTin: state.dglAutoTin,
            tinMarginMode: state.dglTinMarginMode,
            recalTin: Boolean(req.recalTin),
            resetMinMax: req.resetMinMax,
            resetCounters: req.resetCounters,
          })
        );
        if (tel?.supported && enable && state.dglFeatDirectEp1 && tel.hasTinExt && (req.recalTin || !tel.tinLocked)) {
          await new Promise((r) => setTimeout(r, 35));
          const settled = await withDongleTransport((dglTr) => dglTr.getDonglePureSyncTelemetry("high")).catch(() => null);
          if (settled?.supported) tel = settled;
        }
        if (tel?.supported) {
          state.lastDglTel = tel;
          if (req.resetCounters) {
            state.marginBase = { tx: 0, defers: 0, coal: 0 };
            if (!state.marginChecking) {
              state.marginCheckResult = "";
              state.marginCheckLevel = "idle";
            }
          } else if (req.recalTin || req.resetMinMax) {
            state.marginBase = {
              tx: tel.ep1TxCount || 0,
              defers: tel.epBusyDefers || 0,
              coal: tel.ep1Coalesced || 0,
            };
            if (!state.marginChecking) {
              state.marginCheckResult = "";
              state.marginCheckLevel = "idle";
            }
          }
        }
        renderAll();
        if (!req.silent) {
          if (req.recalTin && tel?.tinLocked) {
            setStatus(`Port calibrated: Host T_IN = ${tel.hostTinUs} µs · Target = ${tel.targetUs} µs`);
          } else {
            setStatus(req.reason);
          }
        }
      } catch (err) {
        if (!req.silent) setStatus(`Receiver update failed: ${err?.message || "check 8K RX connection"}`);
      }
      req = pendingDongleApply;
    }
  })().finally(() => {
    dongleApplyInFlight = null;
  });
  return dongleApplyInFlight;
}

let pipelineApplyInFlight = null;
let pendingPipelineReason = null;

async function applyPipelineConfig(reason = "Applied PureSync configuration") {
  savePrefs();
  renderAll();
  const tr = state.transport;
  if (!tr || !state.slkSupported || state.flashing) {
    if (!state.flashing && reason) setStatus(reason);
    return;
  }
  setStatus("Applying hardware pipeline...");

  if (pipelineApplyInFlight) {
    pendingPipelineReason = reason;
    return pipelineApplyInFlight;
  }

  pipelineApplyInFlight = (async () => {
    let curReason = reason;
    while (curReason !== null) {
      pendingPipelineReason = null;
      const liveTr = state.transport;
      if (!liveTr || !state.slkSupported || state.flashing) break;
      try {
        if (!state.masterOn) {
          // 100% Stock Path on upgraded firmware
          await liveTr.disableSensorLock({ idleStream: false });
          state.mouseRxAckLocked = false;
          state.mouseLowLatRfActive = false;
          state.mouseFastClickActive = false;
          if (state.dglSupported) {
            await withDongleTransport((dglTr) =>
              dglTr.configureDonglePureSync({
                enable: false,
                featUsofPrio: false,
                featDirectEp1: false,
                featAckSync: false,
                targetUs: state.dglTargetUs,
                cc0Us: state.dglCc0Us,
                maxMotDepth: state.dglMaxMotDepth,
                cleanAckFilter: state.dglCleanAck,
              })
            ).catch(() => null);
          }
          renderAll();
          setStatus("PureSync OFF · Stock Path active");
        } else {
          // Ensure Receiver synchronized layers are pushed when enabling PureSync
          state.dglMonitor = true;
          state.dglFeatPrio = true;
          state.dglFeatDirectEp1 = true;
          state.dglFeatAckSync = true;
          state.rxAckPll = true;
          if (state.dglSupported && wantDongleEnable()) {
            await applyDongleConfig("Receiver synced", { silent: true });
          }

          const t = effectiveTiming();
          await liveTr.applySensorLockMode({
            opticalLock: true,
            syncMode: state.syncMode,
            leadUs: t.leadUs,
            usofSync: t.usofSync,
            periodUs: 125,
            usofPhaseUs: t.usofPhaseUs,
            idleStream: state.idleStream,
            idleSyncLocked: state.idleStream ? t.idleSyncLocked : true,
            noSkip: false,
            backupDiv:
              state.syncMode === "shutter-lock" ||
              state.syncMode === "native-8k" ||
              state.syncMode === "native-8k-msync"
                ? t.backupDiv
                : 1,
            landingMode: state.landingMode,
            noSmooth5050: state.noSmooth5050,
            noDownshift: state.noDownshift,
            rxAckPll: Boolean(state.rxAckPll),
            ackFirstTryOnly: Boolean(state.ackFirstTryOnly),
            ackGainMode: state.ackGainMode,
            lowLatRf: Boolean(state.lowLatRf),
            fastClick: Boolean(state.fastClick),
            q16RatioMode: state.q16RatioMode,
            fixedFpsLock: Boolean(state.fixedFpsLock),
            paw0654: state.paw0654Override,
            motionSync: state.reg0d48 === 0xfd,
          });

          const st85 = await liveTr.getNoSkipStats("normal").catch(() => null);
          if (st85?.supported) {
            state.mouseLowLatRfActive = Boolean(st85.lowLatRfActive);
            state.mouseFastClickActive = Boolean(st85.fastClickActive);
          }
          if (st85?.hasRawFlags) state.mouseRxAckLocked = Boolean(st85.rxAckLocked);
          if (st85?.hasR5Stats) state.mouseAckRetrySkips = st85.ackRetrySkips || 0;
          if (state.noSmooth5050) {
            state.reg0d4f = 0x00;
          } else if (state.reg0d4f === 0x81 || state.reg0d4f === 0x82) {
            await liveTr.writePawReg(0x0d, 0x4f, state.reg0d4f).catch(() => {});
            await liveTr.writePawReg(0x00, 0x47, 0x01).catch(() => {});
          } else {
            state.reg0d4f = 0x80;
          }
          if ([0x00, 0x20, 0x3f].includes(state.deadzoneByte)) {
            await liveTr.writePawReg(0x06, 0x6b, state.deadzoneByte).catch(() => {});
          }
          renderAll();
          setStatus(curReason);
        }
      } catch (err) {
        setStatus(`Wake mouse & retry: ${err?.message || "command failed"}`);
      }
      curReason = pendingPipelineReason;
    }
  })().finally(() => {
    pipelineApplyInFlight = null;
  });
  return pipelineApplyInFlight;
}

// ---------- Margin Health & 3-Second Live Swipe Stability Check ----------

const MARGIN_WIDER_ORDER = [3, 1, 0, 2]; // Ultra (10) -> Turbo (12) -> Opt (16) -> Safe (22)

function computeMarginHealth(dglTel = state.lastDglTel) {
  if (!dglTel?.supported) {
    return { level: "idle", shortText: "", fullText: "—", dTx: 0, dDefers: 0, dCoal: 0 };
  }
  if (!dglTel.hasMarginExt) {
    return { level: "unsupported", shortText: "", fullText: "Update Receiver FW", dTx: 0, dDefers: 0, dCoal: 0 };
  }
  if (!dglTel.enabled || !dglTel.featDirectEp1) {
    return { level: "idle", shortText: "", fullText: "PureSync OFF", dTx: 0, dDefers: 0, dCoal: 0 };
  }
  if (state.marginBase && dglTel.ep1TxCount < state.marginBase.tx) {
    state.marginBase = { tx: 0, defers: 0, coal: 0 };
  }
  const base = state.marginBase || { tx: 0, defers: 0, coal: 0 };
  const dTx = (dglTel.ep1TxCount - base.tx) >>> 0;
  const dDefers = (dglTel.epBusyDefers - base.defers) & 0xffff;
  const dCoal = (dglTel.ep1Coalesced - base.coal) >>> 0;

  if (dDefers === 0) {
    if (dTx < 100) {
      return { level: "idle", shortText: "", fullText: "0 slips (swipe to test)", dTx, dDefers, dCoal };
    }
    return { level: "clean", shortText: "Clean · 0 slips", fullText: "Clean · 0 slips", dTx, dDefers, dCoal };
  }
  const slipPct = dTx > 0 ? (dDefers * 100) / dTx : 100;
  if (dDefers <= 2 && slipPct <= 0.05) {
    const s = `${dDefers} slip${dDefers === 1 ? "" : "s"}`;
    return { level: "clean", shortText: `Clean · ${s}`, fullText: `Clean · ${s}`, dTx, dDefers, dCoal };
  }
  if (slipPct <= 0.5) {
    return {
      level: "warn",
      shortText: `Borderline (${dDefers} slips)`,
      fullText: `Borderline · ${dDefers} slips (${slipPct.toFixed(2)}%)`,
      dTx,
      dDefers,
      dCoal,
    };
  }
  return {
    level: "tight",
    shortText: `Too Tight (${dDefers} slips)`,
    fullText: `Too Tight · ${dDefers} slips (${slipPct.toFixed(1)}%)`,
    dTx,
    dDefers,
    dCoal,
  };
}

function nextWiderMarginLabel(curMode) {
  const idx = MARGIN_WIDER_ORDER.indexOf(curMode);
  if (idx >= 0 && idx < MARGIN_WIDER_ORDER.length - 1) {
    return TIN_MARGIN_LABELS[MARGIN_WIDER_ORDER[idx + 1]] || "Opt (16 µs)";
  }
  return "Safe (22 µs)";
}

async function runQuickMarginCheck() {
  if (state.marginChecking || state.flashing) return;
  if (!state.dglSupported) {
    setStatus("Flash updated PureSync 8K Receiver to run 3s margin check");
    return;
  }
  if (!state.masterOn || !wantDongleEnable() || !state.dglFeatDirectEp1) {
    setStatus("Turn PureSync ON before running 3s margin check");
    return;
  }

  state.marginChecking = true;
  state.marginCheckSec = 3;
  state.marginCheckResult = "";
  state.marginCheckLevel = "idle";
  renderAll();
  setStatus("Swipe mouse smoothly across pad... 3s");

  try {
    await applyDongleConfig("Starting 3s margin check...", { resetMinMax: true, silent: true });
    const startTel = await withDongleTransport((t) => t.getDonglePureSyncTelemetry("high")).catch(() => null);
    if (!startTel?.supported || !startTel.hasMarginExt) {
      state.marginChecking = false;
      state.marginCheckSec = 0;
      renderAll();
      setStatus("Re-flash updated PureSync Receiver firmware to unlock 3s margin check");
      return;
    }

    const stepMs =
      typeof window !== "undefined" && Number(window.__pureSyncMarginCheckMs) > 0
        ? Number(window.__pureSyncMarginCheckMs)
        : 1000;
    for (let sec = 3; sec >= 1; sec--) {
      state.marginCheckSec = sec;
      renderAll();
      setStatus(`Swipe mouse smoothly across pad... ${sec}s`);
      await new Promise((r) => setTimeout(r, stepMs));
    }

    const endTel = await withDongleTransport((t) => t.getDonglePureSyncTelemetry("high")).catch(() => null);
    if (!endTel?.supported) {
      throw new Error("receiver telemetry lost during check");
    }
    state.lastDglTel = endTel;
    state.marginBase = {
      tx: startTel.ep1TxCount || 0,
      defers: startTel.epBusyDefers || 0,
      coal: startTel.ep1Coalesced || 0,
    };

    const dTx = (endTel.ep1TxCount - startTel.ep1TxCount) >>> 0;
    const dCoal = (endTel.ep1Coalesced - startTel.ep1Coalesced) >>> 0;
    const dDefers = (endTel.epBusyDefers - startTel.epBusyDefers) & 0xffff;
    const spanTxt = endTel.hasSpan ? `Δ${endTel.phaseSpanUs} µs` : "—";

    if (dTx < 150) {
      state.marginCheckLevel = "warn";
      state.marginCheckResult = `No swipe (${dTx} pkts) — move mouse during 3s check`;
    } else if (dDefers === 0 && dCoal <= 2) {
      state.marginCheckLevel = "clean";
      state.marginCheckResult = `PASS · ${dTx.toLocaleString()} pkts · ${spanTxt} · 0 slips`;
    } else if (dDefers > 0 && (dDefers * 100) / dTx > 0.25) {
      const nextLbl = nextWiderMarginLabel(state.dglTinMarginMode);
      const pct = ((dDefers * 100) / dTx).toFixed(2);
      state.marginCheckLevel = "tight";
      state.marginCheckResult = `TIGHT · ${dDefers} slips (${pct}%) — try ${nextLbl}`;
    } else if (dDefers > 0) {
      state.marginCheckLevel = "warn";
      state.marginCheckResult = `BORDERLINE · ${dDefers} slips · ${spanTxt}`;
    } else {
      state.marginCheckLevel = "warn";
      state.marginCheckResult = `PASS (0 slips, +${dCoal} coal) · ${spanTxt}`;
    }
    setStatus(state.marginCheckResult);
  } catch (err) {
    state.marginCheckLevel = "warn";
    state.marginCheckResult = "";
    setStatus(`Margin check failed: ${err?.message || "check 8K RX connection"}`);
  } finally {
    state.marginChecking = false;
    state.marginCheckSec = 0;
    renderAll();
  }
}

// ---------- Rendering ----------

function renderHeader() {
  const pill = $("#conn-pill");
  const label = $("#conn-label");
  if (!state.connected) {
    pill.className = "conn-pill is-disconnected";
    label.textContent = "Connect";
  } else {
    pill.className = "conn-pill is-connected";
    const linkName = state.isWired ? "USB-C" : "8K RF";
    const batTxt =
      state.battery.percent > 0
        ? ` · ${state.battery.percent}%${state.battery.charging ? "+" : ""}`
        : "";
    label.textContent = `${linkName}${batTxt}`;
  }

  const dispFw = state.connected
    ? (state.fwLabel || "").replace(/\s+CL$/i, "") || `v${state.fwVersion}`
    : "—";
  $("#fw-badge").textContent = dispFw;
  const clkKey = $("#clock-key");
  const clk = $("#clock-badge");
  if (clkKey) clkKey.textContent = "PIPELINE";
  if (!state.connected) {
    clk.textContent = "Offline";
  } else if (!state.slkSupported) {
    clk.textContent = "Stock";
  } else if (state.masterOn) {
    clk.textContent = "PureSync Active";
  } else {
    clk.textContent = "Stock Path";
  }

  const rxPill = $("#rx-guard-pill");
  if (rxPill) {
    const rxGate = getReceiverGateStatus();
    rxPill.textContent = rxGate.pillText;
    rxPill.title = rxGate.pillTitle;
    rxPill.className = `usb-pill ${rxGate.pillClass}`;
  }

  const usbPill = $("#usb-guard-pill");
  if (usbPill) {
    const canFlash = state.connected && state.isWired;
    const canFlashRx = isDongleTargetPresent();
    usbPill.textContent = canFlash ? "USB-C Ready" : "Connect USB-C";
    usbPill.classList.toggle("is-ready", canFlash);
    if ($("#btn-flash-puresync")) $("#btn-flash-puresync").disabled = !canFlash || state.flashing;
    if ($("#btn-flash-stock")) $("#btn-flash-stock").disabled = !canFlash || state.flashing;
    if ($("#btn-flash-rx-puresync")) $("#btn-flash-rx-puresync").disabled = !canFlashRx || state.flashing;
    if ($("#btn-flash-rx-stock")) $("#btn-flash-rx-stock").disabled = !canFlashRx || state.flashing;
  }
}

function renderPerfCard() {
  const perfCard = $("#card-perf");
  if (!perfCard) return;
  perfCard.classList.toggle("is-disabled-card", !state.connected || state.flashing);

  for (const btn of $$("#main-prof-group .seg-btn")) {
    const p = Number(btn.dataset.prof);
    const rawName = state.profileNames[p - 1] || "";
    btn.textContent = formatProfileBtnLabel(p, rawName);
    btn.title = rawName ? `Profile ${p}: ${rawName}` : `Profile ${p}`;
    btn.classList.toggle("is-active", p === state.profileId);
  }

  const curStage = state.stages[state.activeStage - 1] || { x: 3200, y: 3200 };
  const activeDpi = curStage.x || 3200;
  if ($("#dpi-input")) {
    $("#dpi-input").max = String(MAX_NATIVE_DPI);
    if (document.activeElement !== $("#dpi-input")) {
      $("#dpi-input").value = String(activeDpi);
    }
  }
  $("#dpi-sub").textContent = `Stage ${state.activeStage}`;
  if ($("#stage-cnt-label")) {
    $("#stage-cnt-label").textContent = `${state.dpiCount} ${state.dpiCount === 1 ? "stage" : "stages"}`;
  }
  if ($("#stage-cnt-dec")) $("#stage-cnt-dec").disabled = state.dpiCount <= 1;
  if ($("#stage-cnt-inc")) $("#stage-cnt-inc").disabled = state.dpiCount >= 6;

  const strip = $("#dpi-stages");
  strip.innerHTML = "";
  for (let i = 0; i < state.dpiCount; i++) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = `stage-pill${i + 1 === state.activeStage ? " is-active" : ""}`;
    btn.textContent = String(state.stages[i]?.x ?? 800);
    btn.addEventListener("click", async () => {
      if (!state.transport) return;
      state.activeStage = i + 1;
      const stageDpi = state.stages[i]?.x || 800;
      renderPerfCard();
      await state.transport.setActiveDpi(state.profileId, state.activeStage);
      setStatus(`Switched to Stage ${state.activeStage} (${stageDpi.toLocaleString()} DPI)`);
    });
    strip.appendChild(btn);
  }

  for (const btn of $$("#hz-group .seg-btn")) {
    btn.classList.toggle("is-active", Number(btn.dataset.hz) === state.pollingHz);
  }

  // Normal-mode Calibration Controls (LOD 0.7..1.7 + 2.0mm, Debounce 0..15ms, Angle Tune -30..+30°, Angle Snap)
  if ($("#rng-lod")) $("#rng-lod").value = String(lodMmToIndex(state.lodMm));
  if ($("#val-lod")) $("#val-lod").textContent = `${state.lodMm.toFixed(1)} mm`;
  if ($("#rng-debounce")) $("#rng-debounce").value = String(state.debounceMs);
  if ($("#val-debounce")) $("#val-debounce").textContent = `${state.debounceMs} ms`;
  if ($("#rng-angle")) $("#rng-angle").value = String(state.angleTuneDeg);
  if ($("#val-angle")) {
    $("#val-angle").textContent = `${state.angleTuneDeg > 0 ? "+" : ""}${state.angleTuneDeg}°`;
  }
  setSwitch($("#toggle-anglesnap"), state.angleSnap);
  syncSleepSelect($("#sel-sleep-main"), state.sleepSec);
  syncVhsFaders();
}

function syncSingleRangeFill(el) {
  if (!el) return;
  const min = Number(el.min || 0);
  const max = Number(el.max || 100);
  const val = Number(el.value || 0);
  const span = Math.max(1e-6, max - min);
  const p = Math.max(0, Math.min(1, (val - min) / span));
  const posAt = (frac) => `calc(5px + (100% - 10px) * ${frac.toFixed(4)})`;

  if (el.classList.contains("lux-range-bipolar")) {
    if (Math.abs(val) < 0.01) {
      el.style.setProperty("--fill-a", "50%");
      el.style.setProperty("--fill-mid", "50%");
      el.style.setProperty("--fill-b", "50%");
    } else if (val < 0) {
      el.style.setProperty("--fill-a", posAt(p));
      el.style.setProperty("--fill-mid", posAt((p + 0.5) * 0.5));
      el.style.setProperty("--fill-b", "50%");
    } else {
      el.style.setProperty("--fill-a", "50%");
      el.style.setProperty("--fill-mid", posAt((0.5 + p) * 0.5));
      el.style.setProperty("--fill-b", posAt(p));
    }
    return;
  }

  if (p <= 0.0001) {
    el.style.setProperty("--fill-a", "0px");
    el.style.setProperty("--fill-mid", "0px");
    el.style.setProperty("--fill-b", "0px");
  } else {
    el.style.setProperty("--fill-a", "0px");
    el.style.setProperty("--fill-mid", posAt(p * 0.5));
    el.style.setProperty("--fill-b", posAt(p));
  }
}

function ensureTickStrip(el, count, majorSet, zeroIdx = -1) {
  if (!el) return;
  if (el.children.length === count) return;
  el.innerHTML = "";
  for (let i = 0; i < count; i++) {
    const t = document.createElement("span");
    t.className = "vhs-tick";
    if (majorSet.has(i)) t.classList.add("is-major");
    if (i === zeroIdx) t.classList.add("is-zero");
    el.appendChild(t);
  }
}

function syncVhsFaders() {
  for (const r of $$(".lux-range")) {
    syncSingleRangeFill(r);
  }

  const lodEl = $("#ticks-lod");
  if (lodEl) {
    ensureTickStrip(lodEl, 12, new Set([0, 3, 8, 11]));
    const idx = Number($("#rng-lod")?.value ?? lodMmToIndex(state.lodMm));
    for (let i = 0; i < 12; i++) {
      const c = lodEl.children[i];
      c.classList.toggle("is-lit", i <= idx);
      c.classList.toggle("is-current", i === idx);
    }
  }

  const debEl = $("#ticks-debounce");
  if (debEl) {
    ensureTickStrip(debEl, 16, new Set([0, 5, 10, 15]));
    const val = Number($("#rng-debounce")?.value ?? state.debounceMs);
    for (let i = 0; i < 16; i++) {
      const c = debEl.children[i];
      c.classList.toggle("is-lit", i > 0 && i <= val);
      c.classList.toggle("is-current", i === val);
    }
  }

  const angEl = $("#ticks-angle");
  if (angEl) {
    ensureTickStrip(angEl, 13, new Set([0, 3, 6, 9, 12]), 6);
    const ang = Number($("#rng-angle")?.value ?? state.angleTuneDeg);
    const nearestStep = ang === 0 ? 0 : Math.round(ang / 5) * 5 || (ang > 0 ? 5 : -5);
    for (let i = 0; i < 13; i++) {
      const tickDeg = -30 + i * 5;
      const c = angEl.children[i];
      const inSpan =
        (ang < 0 && tickDeg >= ang && tickDeg < 0) ||
        (ang > 0 && tickDeg <= ang && tickDeg > 0);
      c.classList.toggle("is-lit", inSpan);
      c.classList.toggle("is-current", tickDeg === nearestStep);
    }
  }
}

function renderPureSyncCards() {
  const psMain = $("#card-puresync-main");
  const tuning = $("#card-tuning");
  if (!tuning) return;
  const stockFwLocked = state.connected && !state.slkSupported && !state.dglSupported;
  const disableUi = Boolean(state.flashing || stockFwLocked);
  if (psMain) psMain.classList.toggle("is-disabled-card", disableUi);
  tuning.classList.toggle("is-disabled-card", Boolean(state.flashing || (!state.connected || !state.slkSupported)));

  setSwitch($("#toggle-puresync-main"), state.masterOn);

  if (psMain) {
    const psTag = $("#ps-main-tag");
    const psSub = $("#ps-main-sub");
    const modeNames = {
      "sensorlock-20k": "Raw",
      "native-8k": "Free",
      "shutter-lock": "Locked",
      "puresync-raw": "Raw",
    };
    const respNames = { 1: "Instant", 2: "Balanced", 3: "Steady" };
    const timingPresetKey = detectTimingPreset();
    const timingPresetObj = TIMING_PRESETS[timingPresetKey];
    const timingLabel =
      timingPresetKey === "auto-tin"
        ? "Auto T_IN"
        : timingPresetObj
          ? timingPresetObj.label
          : "Custom";
    if (psTag && psSub) {
      if (state.mouseAsleep && state.connected && !state.isWired) {
        psTag.textContent = "ASLEEP";
        psTag.classList.remove("is-gold");
        psSub.textContent = state.desiredMasterOn
          ? "Mouse asleep · will restore PureSync on wake"
          : "Mouse asleep · move mouse to wake";
      } else if (!state.slkSupported && state.connected) {
        psTag.textContent = "STOCK FW";
        psTag.classList.remove("is-gold");
        psSub.textContent = "Flash PureSync Mouse & Receiver below to unlock";
      } else if (state.masterOn) {
        psTag.textContent = "ACTIVE";
        psTag.classList.add("is-gold");
        const msTag = state.reg0d48 === 0xfd ? " · MotionSync" : "";
        psSub.textContent = `${modeNames[state.syncMode] || "Locked"} · ${respNames[state.dglMaxMotDepth] || "Balanced"} · ${timingLabel}${msTag}`;
      } else {
        psTag.textContent = "OFF";
        psTag.classList.remove("is-gold");
        psSub.textContent = "Disabled · factory tracking path active";
      }
    }

    $("#ps-suite-stack")?.classList.toggle("is-soft-off", !state.masterOn);
    for (const btn of $$("#ps-mode-group .seg-btn")) {
      btn.classList.toggle("is-active", btn.dataset.psMode === state.syncMode);
    }
    if ($("#val-ps-qdepth")) {
      $("#val-ps-qdepth").textContent = respNames[state.dglMaxMotDepth] || "Balanced";
    }
    for (const btn of $$("#ps-qdepth-group .seg-btn")) {
      btn.classList.toggle("is-active", Number(btn.dataset.psQdepth) === state.dglMaxMotDepth);
    }
    if ($("#val-ps-timing")) {
      $("#val-ps-timing").textContent = timingLabel;
    }
    for (const btn of $$("#ps-timing-group .seg-btn")) {
      btn.classList.toggle("is-active", !state.dglAutoTin && btn.dataset.psTiming === timingPresetKey);
    }

    // Auto Port Timing (T_IN) + Margin Health
    setSwitch($("#toggle-ps-autotin"), state.dglAutoTin);
    const mh = computeMarginHealth(state.lastDglTel);
    const checkBtnPs = $("#btn-ps-check-margin");
    if (checkBtnPs) {
      checkBtnPs.disabled = Boolean(state.marginChecking || state.flashing || !state.dglSupported);
      checkBtnPs.textContent = state.marginChecking ? `${state.marginCheckSec}s...` : "Check 3s";
      checkBtnPs.classList.toggle("mini-gold", Boolean(state.marginChecking));
    }
    if ($("#val-ps-autotin")) {
      const dt = state.lastDglTel;
      const mUs = TIN_MARGIN_US[state.dglTinMarginMode] ?? 16;
      if (state.marginChecking) {
        $("#val-ps-autotin").textContent = `Swipe mouse smoothly... ${state.marginCheckSec}s`;
      } else if (state.marginCheckResult) {
        $("#val-ps-autotin").textContent = state.marginCheckResult;
      } else if (!state.dglSupported) {
        $("#val-ps-autotin").textContent = "Flash PureSync Receiver to measure";
      } else if (dt?.hasTinExt && dt?.tinLocked) {
        const autoTgt = (dt.hostTinUs - mUs + 125) % 125;
        const healthSuffix = state.dglAutoTin && mh.shortText ? ` · ${mh.shortText}` : "";
        $("#val-ps-autotin").textContent = state.dglAutoTin
          ? `Locked · Port ${dt.hostTinUs} µs → Target ${autoTgt} µs${healthSuffix}`
          : `Off · Measured Port T_IN: ${dt.hostTinUs} µs`;
      } else if (dt && !dt.hasTinExt) {
        $("#val-ps-autotin").textContent = "Update PureSync Receiver FW for Auto T_IN";
      } else {
        $("#val-ps-autotin").textContent = state.dglAutoTin ? "On · Click Recal to measure" : "Off · Manual Timing";
      }
    }
    $("#ps-tin-margin-group")?.classList.toggle("is-dimmed", !state.dglAutoTin);
    for (const btn of $$("#ps-tin-margin-group .seg-btn")) {
      btn.classList.toggle("is-active", Number(btn.dataset.psTinMargin) === state.dglTinMarginMode);
    }

    const gainMap = { 1: "Fast", 0: "Balanced", 2: "Smooth", 3: "Turbo" };
    if ($("#val-ps-gain")) {
      $("#val-ps-gain").textContent = gainMap[state.ackGainMode] || "Balanced";
    }
    for (const btn of $$("#ps-gain-group .seg-btn")) {
      btn.classList.toggle("is-active", Number(btn.dataset.psGain) === state.ackGainMode);
    }
    const shutterLocked = state.syncMode !== "native-8k";
    const effDiv =
      state.syncMode === "shutter-lock"
        ? 2
        : state.syncMode === "sensorlock-20k" || state.syncMode === "puresync-raw"
          ? 1
          : state.backupDiv;
    if ($("#val-ps-bdiv")) {
      const cadenceNames = { 2: "Standard", 1: "Fast" };
      $("#val-ps-bdiv").textContent = shutterLocked
        ? state.syncMode === "shutter-lock"
          ? "Standard (Locked)"
          : "Fast (Locked)"
        : cadenceNames[effDiv] || "Custom";
    }
    $("#ps-bdiv-group")?.classList.toggle("is-dimmed", shutterLocked);
    for (const btn of $$("#ps-bdiv-group .seg-btn")) {
      btn.disabled = shutterLocked;
      btn.classList.toggle("is-active", Number(btn.dataset.psBdiv) === effDiv);
    }
    const msyncOn = state.reg0d48 === 0xfd;
    if ($("#val-ps-msync")) {
      $("#val-ps-msync").textContent = msyncOn ? "On" : "Off";
    }
    setSwitch($("#toggle-ps-msync"), msyncOn);
    setSwitch($("#toggle-ps-lowlatrf"), state.lowLatRf);
    if ($("#val-ps-lowlatrf")) {
      $("#val-ps-lowlatrf").textContent = !state.lowLatRf
        ? "Off"
        : state.isWired
          ? "On (Wireless only)"
          : state.mouseLowLatRfActive
            ? state.pollingHz >= 8000
              ? "Active (-100 µs)"
              : "Active (Sub-8K)"
            : "On";
    }
    setSwitch($("#toggle-ps-fastclick"), state.fastClick);
    if ($("#val-ps-fastclick")) {
      $("#val-ps-fastclick").textContent = !state.fastClick
        ? "Off"
        : state.mouseFastClickActive
          ? "Active (8K Locked)"
          : "On";
    }
  }

  setSwitch($("#toggle-idle"), state.idleStream);
  for (const btn of $$("#landing-group .seg-btn")) {
    btn.classList.toggle("is-active", Number(btn.dataset.landing) === state.landingMode);
  }
  $("#landing-group")?.classList.toggle("is-dimmed", !state.masterOn);

  if ($("#ps-r4f-group")) {
    const r4fNames = { 0x00: "Off (Raw)", 0x80: "Light", 0x81: "Medium", 0x82: "Heavy" };
    if ($("#val-ps-r4f")) {
      $("#val-ps-r4f").textContent = r4fNames[state.reg0d4f] || "Custom";
    }
    for (const btn of $$("#ps-r4f-group .seg-btn")) {
      btn.classList.toggle("is-active", Number(btn.dataset.psR4f) === state.reg0d4f);
    }
  }

  if ($("#ps-dz-group")) {
    const dzNames = { 0x00: "Off (Raw)", 0x20: "Clean", 0x3f: "Steady" };
    if ($("#val-ps-dz")) {
      $("#val-ps-dz").textContent = dzNames[state.deadzoneByte] || "Custom";
    }
    for (const btn of $$("#ps-dz-group .seg-btn")) {
      btn.classList.toggle("is-active", Number(btn.dataset.psDz) === state.deadzoneByte);
    }
  }

  setSwitch($("#toggle-nodownshift"), state.noDownshift);
}

function renderUpdatesCard() {
  const chk = $("#chk-auto-update");
  if (chk) chk.checked = Boolean(state.autoCheckUpdates);

  const btn = $("#btn-check-update");
  const pill = $("#update-status-pill");
  const verTxt = `v${state.appVersion || "1.0.0"}`;

  if (btn) {
    btn.disabled = Boolean(state.updateChecking);
    const hasUpd = state.updateStatus === "update-available" && Boolean(state.updateLatestVersion);
    btn.classList.toggle("has-update", hasUpd);
    if (state.updateChecking) {
      btn.textContent = "Checking...";
    } else if (hasUpd) {
      btn.textContent = `Update v${state.updateLatestVersion} \u2197`;
      btn.title = `Open GitHub Releases to download PureSync v${state.updateLatestVersion}`;
    } else {
      btn.textContent = "Check Update";
      btn.title = "Check GitHub Releases for a newer version of PureSync";
    }
  }

  if (pill) {
    pill.className = "update-status";
    if (state.updateChecking) {
      pill.textContent = "Checking GitHub...";
      pill.title = "Querying GitHub Releases";
    } else if (state.updateStatus === "update-available" && state.updateLatestVersion) {
      pill.textContent = `v${state.updateLatestVersion} available \u2197`;
      pill.classList.add("is-update");
      pill.title = `PureSync v${state.updateLatestVersion} is available (current: ${verTxt}) — click to open GitHub Releases`;
    } else if (state.updateStatus === "up-to-date") {
      pill.textContent = `Up to date \u00b7 ${verTxt}`;
      pill.classList.add("is-ok");
      pill.title = `You are running the latest version (${verTxt})`;
    } else if (state.updateStatus === "rate-limited") {
      pill.textContent = `Rate limited \u00b7 ${verTxt}`;
      pill.classList.add("is-warn");
      pill.title = "GitHub API rate limit reached — click the repo link to check manually";
    } else if (state.updateStatus === "offline") {
      pill.textContent = `Offline \u00b7 ${verTxt}`;
      pill.classList.add("is-warn");
      pill.title = "Could not reach GitHub — check your internet connection";
    } else {
      pill.textContent = verTxt;
      pill.title = `Current version: ${verTxt}`;
    }
  }
}

async function openGithubLink(url) {
  const target = url || state.repoUrl;
  if (window.pureSyncNative?.openGithub) {
    await window.pureSyncNative.openGithub(target);
  } else {
    window.open(target, "_blank", "noopener,noreferrer");
  }
}

async function runUpdateCheck({ silent = false } = {}) {
  if (state.updateChecking) return;
  if (!window.pureSyncNative?.checkForUpdates) {
    if (!silent) setStatus("Update check requires the desktop PureSync app");
    return;
  }
  state.updateChecking = true;
  state.updateStatus = "checking";
  renderUpdatesCard();
  if (!silent) setStatus("Checking GitHub for PureSync updates...");

  try {
    const res = await window.pureSyncNative.checkForUpdates();
    if (res?.currentVersion) state.appVersion = res.currentVersion;
    state.updateLatestVersion = res?.latestVersion || "";
    state.updateReleaseUrl = res?.releaseUrl || state.releasesUrl;
    state.updateStatus = res?.status || (res?.ok ? "up-to-date" : "offline");

    if (state.updateStatus === "update-available" && state.updateLatestVersion) {
      setStatus(`Update available: PureSync v${state.updateLatestVersion} — click Update to open GitHub`);
    } else if (!silent) {
      if (state.updateStatus === "up-to-date") {
        setStatus(`PureSync v${state.appVersion} is up to date`);
      } else if (state.updateStatus === "rate-limited") {
        setStatus("GitHub API rate limit reached — click the GitHub link to view Releases");
      } else {
        setStatus(`Update check failed (${res?.error || "offline"})`);
      }
    }
  } catch {
    state.updateStatus = "offline";
    if (!silent) setStatus("Could not reach GitHub to check for updates");
  } finally {
    state.updateChecking = false;
    renderUpdatesCard();
  }
}

function renderAll() {
  renderHeader();
  renderPerfCard();
  renderPureSyncCards();
  renderUpdatesCard();
  syncVhsFaders();
}

// ---------- Dual-Bank USB-C Firmware Flashing (with Mandatory 3s Safety Countdown) ----------

function clearFlashCountdown() {
  if (state.flashCountdownTimer) {
    clearInterval(state.flashCountdownTimer);
    state.flashCountdownTimer = null;
  }
}

function isJobReceiverAllowed(job) {
  if (!job || job.requiresReceiverFw === false) return true;
  return getReceiverGateStatus().ok;
}

function isDongleTargetPresent() {
  return Boolean(
    state.receiverLiveConnected ||
      state.rawCmdDevice?.productId === PID_WIRELESS_8K ||
      state.rawCmdDevice?.productId === PID_WIRELESS_BL
  );
}

function isJobTargetReady(job) {
  if (!job) return false;
  if (job.targetKind === "dongle") {
    return isDongleTargetPresent();
  }
  if (!(state.connected && state.isWired)) return false;
  return isJobReceiverAllowed(job);
}

function syncFlashModalGate({ startCountdown = false } = {}) {
  const job = state.pendingFlashJob;
  if (!job) return;

  const proceedBtn = $("#btn-fw-proceed");
  const rxBanner = $("#modal-rx-status");
  const descEl = $("#modal-desc");

  if (job.targetKind === "dongle") {
    const rxReady = isDongleTargetPresent();
    if (!rxReady) {
      clearFlashCountdown();
      state.flashSecondsLeft = 3;
      if (rxBanner) {
        rxBanner.textContent = "8K Receiver (36A7:A856) disconnected";
        rxBanner.className = "modal-rx-status is-warn";
      }
      if (descEl) descEl.textContent = "Plug your Beast X V2 8K Receiver into USB to flash receiver firmware.";
      if (proceedBtn) {
        proceedBtn.disabled = true;
        proceedBtn.textContent = "Connect 8K Receiver";
      }
      return;
    }
    if (rxBanner) {
      rxBanner.textContent = `Target: 8K Receiver (36A7:A856 · ${state.dglFwLabel || `v${state.receiverLiveFw || REQUIRED_RECEIVER_FW}`})`;
      rxBanner.className = "modal-rx-status is-ok";
    }
    if (descEl) descEl.textContent = MODAL_SAFE_DONGLE_DESC;
  } else {
    const rxGate = getReceiverGateStatus();
    const needsRx = job.requiresReceiverFw !== false;

    if (needsRx && !rxGate.ok) {
      clearFlashCountdown();
      state.flashSecondsLeft = 3;
      if (rxBanner) {
        rxBanner.textContent = rxGate.modalBanner;
        rxBanner.className = `modal-rx-status ${rxGate.modalClass}`;
      }
      if (descEl) descEl.textContent = rxGate.blockReason;
      if (proceedBtn) {
        proceedBtn.disabled = true;
        proceedBtn.textContent =
          rxGate.mode === "mismatch" ? "Update Receiver First" : "Connect 8K Receiver";
      }
      return;
    }

    if (rxBanner) {
      rxBanner.textContent = needsRx
        ? rxGate.modalBanner
        : rxGate.ok
          ? rxGate.modalBanner
          : "Official Stock recovery · receiver check not required";
      rxBanner.className = `modal-rx-status ${rxGate.ok || !needsRx ? "is-ok" : ""}`;
    }
    if (descEl) descEl.textContent = MODAL_SAFE_DESC;
  }

  if (startCountdown || (!state.flashCountdownTimer && state.flashSecondsLeft > 0)) {
    clearFlashCountdown();
    state.flashSecondsLeft = 3;
    if (proceedBtn) {
      proceedBtn.disabled = true;
      proceedBtn.textContent = "Wait 3s...";
    }
    state.flashCountdownTimer = setInterval(() => {
      if (!isJobTargetReady(state.pendingFlashJob)) {
        syncFlashModalGate({ startCountdown: false });
        return;
      }
      state.flashSecondsLeft -= 1;
      if (state.flashSecondsLeft > 0) {
        if (proceedBtn) {
          proceedBtn.disabled = true;
          proceedBtn.textContent = `Wait ${state.flashSecondsLeft}s...`;
        }
      } else {
        clearFlashCountdown();
        if (proceedBtn) {
          proceedBtn.disabled = false;
          proceedBtn.textContent = "Flash Firmware";
        }
      }
    }, 1000);
  }
}

async function promptFlashJob(job) {
  if (!job || state.flashing) return;
  if (job.targetKind === "dongle") {
    await probeReceiverFirmware({ authorize: true });
    if (!isDongleTargetPresent()) {
      setStatus("Plug Beast X V2 8K Receiver (36A7:A856) into USB to flash RX firmware");
      return;
    }
  } else if (!state.connected || !state.isWired) {
    setStatus("Connect Beast X V2 directly via USB-C cable to flash mouse firmware");
    return;
  }

  clearFlashCountdown();
  state.pendingFlashJob = job;
  state.flashSecondsLeft = 3;

  $("#modal-target").textContent = job.title;
  $("#btn-fw-proceed").disabled = true;
  $("#btn-fw-proceed").textContent = job.targetKind === "dongle" ? "Checking 8K RX..." : "Checking 8K RX...";
  $("#flash-modal").classList.remove("hidden");
  requestAnimationFrame(() => window.LiquidGlass?.refreshAll?.());

  if (job.targetKind !== "dongle") {
    await probeReceiverFirmware({ authorize: true });
  }
  syncFlashModalGate({ startCountdown: true });
}

function cancelFlashPrompt() {
  clearFlashCountdown();
  state.pendingFlashJob = null;
  $("#flash-modal").classList.add("hidden");
}

async function executeConfirmedFlash() {
  const job = state.pendingFlashJob;
  if (!job || state.flashing || state.flashSecondsLeft > 0) return;
  await probeReceiverFirmware({ authorize: false });
  if (!isJobTargetReady(job)) {
    syncFlashModalGate({ startCountdown: false });
    return;
  }
  clearFlashCountdown();
  state.pendingFlashJob = null;
  state.flashing = true;

  $("#flash-modal").classList.add("hidden");
  $("#fw-actions").classList.add("hidden");
  $("#fw-progress-wrap").classList.remove("hidden");
  $("#fw-prog-bar").style.width = "1%";
  $("#fw-prog-pct").textContent = "1%";
  $("#fw-prog-label").textContent = "Validating firmware...";
  renderAll();

  const publicStageLabel = (stage) => {
    if (stage === "enter" || stage === "erase") return "Preparing firmware update...";
    if (stage === "program") return "Installing firmware...";
    if (stage === "verify") return "Verifying integrity...";
    return "Finalizing & rebooting...";
  };

  try {
    const hexText = job.hexText || (await (await fetch(job.url)).text());
    const targetKind = job.targetKind === "dongle" ? "dongle" : "mouse";
    const dfuImage = codec.prepareBeastXV2DfuImage(hexText, { targetKind });

    const initialRxDev = targetKind === "dongle" ? await acquireDongleCmdDevice({ authorize: true }) : null;
    if (state.transport) {
      await state.transport.close().catch(() => {});
      state.transport = null;
    }

    const onProgress = ({ stage, pct }) => {
      $("#fw-prog-bar").style.width = `${pct}%`;
      $("#fw-prog-pct").textContent = `${pct}%`;
      $("#fw-prog-label").textContent = publicStageLabel(stage);
    };

    if (targetKind === "dongle") {
      await performBeastXV2DongleDualBankFlash({
        initialDevice: initialRxDev,
        reacquireDevice: () => acquireDongleCmdDevice({ authorize: false }),
        dfuImage,
        onProgress,
      });
    } else {
      await performBeastXV2DualBankFlash({
        initialDevice: state.rawCmdDevice,
        reacquireDevice: async () => {
          const res = await acquireBestDevice({ promptIfEmpty: false });
          return res?.picked?.cmdDevice || null;
        },
        dfuImage,
        onProgress,
      });
    }

    setStatus("Firmware updated · reconnecting...");
    await new Promise((r) => setTimeout(r, 1500));
    state.flashing = false;
    $("#fw-progress-wrap").classList.add("hidden");
    $("#fw-actions").classList.remove("hidden");
    await connectAndSync({ promptIfEmpty: false, applyAuto: true });
  } catch (err) {
    state.flashing = false;
    $("#fw-progress-wrap").classList.add("hidden");
    $("#fw-actions").classList.remove("hidden");
    renderAll();
    setStatus(`Flash aborted safely: ${err?.message || "error"}`);
  }
}

// ---------- DPI Update Helper ----------

async function commitActiveDpiValue(rawVal) {
  const tr = state.transport;
  if (!tr || !state.connected) return;
  // PAW3955HS + Beast X V2 v0.0.15.0 natively support 50..42,000 DPI in 1-DPI steps via Cat 1 Cmd 1.
  const clamped = clampStageDpi(rawVal, MAX_NATIVE_DPI);

  state.stages[state.activeStage - 1] = { x: clamped, y: clamped };
  renderPerfCard();

  await tr.setDpiStages(
    state.profileId,
    state.dpiCount,
    state.stages.map((s) => ({
      x: clampStageDpi(s?.x, MAX_STORED_DPI),
      y: clampStageDpi(s?.y ?? s?.x, MAX_STORED_DPI),
    }))
  );
  await tr.setActiveDpi(state.profileId, state.activeStage);

  state.rawDpiX = clamped;
  state.rawDpiY = clamped;
  renderPerfCard();
  setStatus(`Sensitivity set to ${clamped.toLocaleString()} DPI`);
}

// ---------- Event Wiring ----------

function bindEvents() {
  $("#btn-min")?.addEventListener("click", () => window.pureSyncNative?.minimize?.());
  $("#btn-close")?.addEventListener("click", () => window.pureSyncNative?.close?.());
  $("#conn-pill")?.addEventListener("click", () => connectAndSync({ promptIfEmpty: true, applyAuto: true }));
  $("#btn-resync")?.addEventListener("click", () => refreshHardwareSnapshot());

  // Sensitivity (DPI) & Polling Rate (Hz)
  $("#dpi-dec")?.addEventListener("click", () => {
    const cur = Number($("#dpi-input").value) || 800;
    commitActiveDpiValue(cur - 50);
  });
  $("#dpi-inc")?.addEventListener("click", () => {
    const cur = Number($("#dpi-input").value) || 800;
    commitActiveDpiValue(cur + 50);
  });
  $("#dpi-input")?.addEventListener("change", (e) => commitActiveDpiValue(e.target.value));
  $("#dpi-input")?.addEventListener("keydown", (e) => {
    if (e.key === "Enter") e.target.blur();
  });

  const changeStageCount = async (delta) => {
    const tr = state.transport;
    if (!tr || !state.connected) return;
    const nextCount = Math.max(1, Math.min(6, state.dpiCount + delta));
    if (nextCount === state.dpiCount) return;
    state.dpiCount = nextCount;
    if (state.activeStage > state.dpiCount) {
      state.activeStage = state.dpiCount;
    }
    renderPerfCard();
    await tr.setDpiStages(
      state.profileId,
      state.dpiCount,
      state.stages.map((s) => ({
        x: clampStageDpi(s?.x, MAX_STORED_DPI),
        y: clampStageDpi(s?.y ?? s?.x, MAX_STORED_DPI),
      }))
    );
    await tr.setActiveDpi(state.profileId, state.activeStage);
    setStatus(`Active DPI stages: ${state.dpiCount}`);
  };
  $("#stage-cnt-dec")?.addEventListener("click", () => changeStageCount(-1));
  $("#stage-cnt-inc")?.addEventListener("click", () => changeStageCount(+1));

  for (const btn of $$("#hz-group .seg-btn")) {
    btn.addEventListener("click", async () => {
      if (!state.transport) return;
      const hz = Number(btn.dataset.hz);
      state.pollingHz = hz;
      renderAll();
      await state.transport.setPollingRate(state.profileId, hz);
      if (state.slkSupported && state.masterOn) {
        await applyPipelineConfig(`Polling rate set to ${hz} Hz`);
        if ([0x00, 0x20, 0x3f].includes(state.deadzoneByte)) {
          await state.transport.writePawReg(0x06, 0x6b, state.deadzoneByte).catch(() => {});
        }
        if (state.reg0d4f === 0x81 || state.reg0d4f === 0x82) {
          await state.transport.writePawReg(0x0d, 0x4f, state.reg0d4f).catch(() => {});
          await state.transport.writePawReg(0x00, 0x47, 0x01).catch(() => {});
        }
      } else {
        setStatus(`Polling rate set to ${hz} Hz`);
      }
    });
  }

  document.addEventListener("input", (e) => {
    if (e.target?.classList?.contains("lux-range")) {
      syncVhsFaders();
    }
  });

  // Onboard Calibration & Profile Controls (LOD, Debounce, Angle Tune, Angle Snap, Sleep Time, Profiles)
  $("#rng-lod")?.addEventListener("input", (e) => {
    state.lodMm = lodIndexToMm(e.target.value);
    if ($("#val-lod")) $("#val-lod").textContent = `${state.lodMm.toFixed(1)} mm`;
  });
  $("#rng-lod")?.addEventListener("change", async () => {
    if (!state.transport) return;
    await state.transport.setLod(state.profileId, state.lodMm, lodMultiGearForMm(state.lodMm));
    setStatus(`Lift-off distance: ${state.lodMm.toFixed(1)} mm`);
  });

  $("#rng-debounce")?.addEventListener("input", (e) => {
    state.debounceMs = Number(e.target.value);
    if ($("#val-debounce")) $("#val-debounce").textContent = `${state.debounceMs} ms`;
  });
  $("#rng-debounce")?.addEventListener("change", async () => {
    if (!state.transport) return;
    await state.transport.setDebounce(state.profileId, state.debounceMs);
    setStatus(`Click debounce: ${state.debounceMs} ms`);
  });

  $("#rng-angle")?.addEventListener("input", (e) => {
    state.angleTuneDeg = Number(e.target.value);
    if ($("#val-angle")) {
      $("#val-angle").textContent = `${state.angleTuneDeg > 0 ? "+" : ""}${state.angleTuneDeg}°`;
    }
  });
  $("#rng-angle")?.addEventListener("change", async () => {
    if (!state.transport) return;
    await state.transport.setAngleTune(state.profileId, state.angleTuneDeg);
    setStatus(`Angle tune: ${state.angleTuneDeg > 0 ? "+" : ""}${state.angleTuneDeg}°`);
  });
  $("#rng-angle")?.addEventListener("dblclick", async () => {
    if (!state.transport) return;
    state.angleTuneDeg = 0;
    renderPerfCard();
    await state.transport.setAngleTune(state.profileId, 0);
    setStatus("Angle tune reset to 0°");
  });

  $("#toggle-anglesnap")?.addEventListener("click", async () => {
    if (!state.transport) return;
    state.angleSnap = !state.angleSnap;
    renderPerfCard();
    await state.transport.setSensorFlag("AngleSnap", state.profileId, state.angleSnap);
    setStatus(`Angle snap: ${state.angleSnap ? "ON" : "OFF"}`);
  });

  $("#sel-sleep-main")?.addEventListener("change", async (e) => {
    if (!state.transport) return;
    const sec = Math.max(0, Math.round(Number(e.target.value) || 0));
    state.sleepSec = sec;
    renderPerfCard();
    const wireSec = sec === 0 ? 65535 : sec;
    await state.transport.setSleepTime(state.profileId, wireSec);
    setStatus(`Sleep time: ${formatSleepLabel(sec)}`);
  });

  const openInlineProfileRename = (targetProf = state.profileId) => {
    if (!state.transport || !state.connected || state.flashing) return;
    const p = Math.max(1, Math.min(3, Number(targetProf) || state.profileId));
    state.renamingProfileId = p;
    const inp = $("#prof-rename-input");
    const bar = $("#prof-rename-bar");
    const grp = $("#main-prof-group");
    if (!inp || !bar || !grp) return;
    const existing = state.profileNames[p - 1] || "";
    inp.value = existing;
    inp.placeholder = `Profile ${p} name`;
    grp.classList.add("hidden");
    bar.classList.remove("hidden");
    inp.focus();
    inp.select();
  };

  const closeInlineProfileRename = () => {
    state.renamingProfileId = 0;
    $("#prof-rename-bar")?.classList.add("hidden");
    $("#main-prof-group")?.classList.remove("hidden");
  };

  const commitProfileRename = async (targetProf, rawText) => {
    if (!state.transport || !state.connected || state.flashing) return;
    const p = Math.max(1, Math.min(3, Number(targetProf) || state.profileId));
    const trimmed = String(rawText ?? "").trim().slice(0, 16);
    const wireName = trimmed || `Profile ${p}`;
    await state.transport.setProfileName(p, wireName);
    const readBack = await state.transport.getProfileName(p).catch(() => wireName);
    state.profileNames[p - 1] = readBack || wireName;
    closeInlineProfileRename();
    renderPerfCard();
    setStatus(`Renamed Profile ${p} to "${state.profileNames[p - 1]}"`);
  };

  const switchProfileTo = async (nextProf) => {
    if (!state.transport || !state.connected || state.flashing) return;
    closeInlineProfileRename();
    const clamped = Math.max(1, Math.min(3, Number(nextProf) || 1));
    if (clamped === state.profileId) return;
    state.profileId = clamped;
    renderPerfCard();
    const pName = state.profileNames[clamped - 1];
    setStatus(`Switching to Profile ${clamped}${pName ? ` (${pName})` : ""}...`);
    await state.transport.setProfileId(clamped);
    await refreshHardwareSnapshot({ applyAuto: false, keepDesiredPipeline: true });
    if (!state.slkSupported || !state.desiredMasterOn) {
      setStatus(`Active profile: Profile ${clamped}${pName ? ` (${pName})` : ""}`);
    }
  };

  for (const b of $$("#main-prof-group .seg-btn")) {
    b.addEventListener("click", () => switchProfileTo(b.dataset.prof));
    b.addEventListener("dblclick", (e) => {
      e.preventDefault();
      openInlineProfileRename(b.dataset.prof);
    });
    b.addEventListener("contextmenu", (e) => {
      e.preventDefault();
      openInlineProfileRename(b.dataset.prof);
    });
  }

  $("#btn-prof-rename")?.addEventListener("click", () => {
    if (state.renamingProfileId > 0) closeInlineProfileRename();
    else openInlineProfileRename(state.profileId);
  });
  $("#btn-prof-cancel")?.addEventListener("click", closeInlineProfileRename);
  $("#btn-prof-save")?.addEventListener("click", () => {
    commitProfileRename(state.renamingProfileId || state.profileId, $("#prof-rename-input")?.value);
  });
  $("#prof-rename-input")?.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      commitProfileRename(state.renamingProfileId || state.profileId, e.target.value);
    } else if (e.key === "Escape") {
      e.preventDefault();
      closeInlineProfileRename();
    }
  });

  // Shared Master PureSync Controls
  const handleMasterToggle = () => {
    state.masterOn = !state.masterOn;
    state.desiredMasterOn = state.masterOn;
    applyPipelineConfig(state.masterOn ? "PureSync enabled" : "PureSync OFF · Stock Path");
  };
  $("#toggle-puresync-main")?.addEventListener("click", handleMasterToggle);

  const handleSyncModeSelect = (nextMode, labelText) => {
    if (!VALID_MODES.has(nextMode)) return;
    state.syncMode = nextMode;
    if (nextMode === "puresync-msync" || nextMode === "native-8k-msync") {
      state.reg0d48 = 0xfd;
    }
    if (nextMode === "shutter-lock") {
      state.backupDiv = 2;
      state.fixedFpsLock = false;
      state.paw0654Override = 0x0e;
    } else if (nextMode === "sensorlock-20k" || nextMode === "puresync-raw" || nextMode === "puresync-msync") {
      state.backupDiv = 1;
      state.fixedFpsLock = true;
      state.paw0654Override = 0x14;
    } else if (nextMode === "native-8k" || nextMode === "native-8k-msync") {
      state.fixedFpsLock = true;
      state.paw0654Override = Math.max(1, Math.min(20, Math.floor(pawDivToTiming(state.backupDiv).fps / 1000)));
    }
    if (state.masterOn) {
      applyPipelineConfig(`PureSync: ${labelText}`);
    } else {
      savePrefs();
      renderAll();
      setStatus(`Selected ${labelText} · toggle PureSync ON to engage`);
    }
  };

  for (const btn of $$("#ps-mode-group .seg-btn")) {
    btn.addEventListener("click", () => handleSyncModeSelect(btn.dataset.psMode, btn.textContent.trim()));
  }

  const handleQueueDepthSelect = (qDepth) => {
    state.dglMaxMotDepth = [1, 2, 3].includes(qDepth) ? qDepth : 2;
    const labels = { 1: "Instant", 2: "Balanced", 3: "Steady" };
    const msg = `Response: ${labels[state.dglMaxMotDepth]}`;
    if (state.masterOn) {
      applyDongleConfig(msg);
    } else {
      savePrefs();
      renderAll();
      setStatus(`${msg} · toggle PureSync ON to engage`);
    }
  };

  for (const btn of $$("#ps-qdepth-group .seg-btn")) {
    btn.addEventListener("click", () => handleQueueDepthSelect(Number(btn.dataset.psQdepth)));
  }

  const handleTimingPresetSelect = async (presetKey) => {
    const p = TIMING_PRESETS[presetKey];
    if (!p) return;
    state.dglAutoTin = false;
    state.dglTargetUs = p.targetUs;
    state.dglCc0Us = p.cc0Us;
    state.leadUs = p.leadUs;
    state.leadAuto = false;
    state.manualTiming = true;
    const msg = `Timing: ${p.label}`;
    savePrefs();
    renderAll();
    if (state.masterOn) {
      await applyDongleConfig(msg);
      await applyPipelineConfig(msg);
    } else {
      setStatus(`${msg} · toggle PureSync ON to engage`);
    }
  };

  for (const btn of $$("#ps-timing-group .seg-btn")) {
    btn.addEventListener("click", () => handleTimingPresetSelect(btn.dataset.psTiming));
  }

  const handleAutoTinToggle = async () => {
    state.dglAutoTin = !state.dglAutoTin;
    if (state.dglAutoTin) {
      state.dglMonitor = true;
      state.dglFeatDirectEp1 = true;
      state.dglFeatAckSync = true;
    }
    const mUs = TIN_MARGIN_US[state.dglTinMarginMode] ?? 16;
    const msg = state.dglAutoTin
      ? `Auto Port Timing (T_IN): ON (margin ${mUs} µs)`
      : `Auto Port Timing (T_IN): OFF (manual timing)`;
    if (state.masterOn) {
      await applyDongleConfig(msg, { resetMinMax: true });
    } else {
      savePrefs();
      renderAll();
      setStatus(`${msg} · toggle PureSync ON to engage`);
    }
  };
  $("#toggle-ps-autotin")?.addEventListener("click", handleAutoTinToggle);

  $("#btn-ps-recal-tin")?.addEventListener("click", async () => {
    if (!state.dglSupported) {
      setStatus("Flash PureSync 8K Receiver to run hardware T_IN port scan");
      return;
    }
    state.dglMonitor = true;
    state.dglFeatDirectEp1 = true;
    await applyDongleConfig("Scanning USB port host T_IN phase...", { recalTin: true, resetMinMax: true });
  });

  $("#btn-ps-check-margin")?.addEventListener("click", () => runQuickMarginCheck());

  for (const btn of $$("[data-ps-tin-margin]")) {
    btn.addEventListener("click", async () => {
      const marginMode = Number(btn.dataset.psTinMargin);
      state.dglTinMarginMode = [0, 1, 2, 3].includes(marginMode) ? marginMode : 0;
      state.dglAutoTin = true;
      state.dglMonitor = true;
      state.dglFeatDirectEp1 = true;
      state.dglFeatAckSync = true;
      const lbl = TIN_MARGIN_LABELS[state.dglTinMarginMode] || "Opt (16 µs)";
      const msg = `Auto T_IN Margin: ${lbl}`;
      if (state.masterOn) {
        await applyDongleConfig(msg, { resetMinMax: true });
      } else {
        savePrefs();
        renderAll();
        setStatus(`${msg} · toggle PureSync ON to engage`);
      }
    });
  }

  const handleClockLockGainSelect = (gainVal) => {
    state.ackGainMode = [0, 1, 2, 3].includes(gainVal) ? gainVal : 0;
    const labels = { 1: "Fast", 0: "Balanced", 2: "Smooth", 3: "Turbo" };
    const msg = `Wireless Sync Recovery: ${labels[state.ackGainMode]}`;
    savePrefs();
    renderAll();
    if (state.masterOn) {
      applyPipelineConfig(msg);
    } else {
      setStatus(`${msg} · toggle PureSync ON to engage`);
    }
  };

  for (const btn of $$("#ps-gain-group .seg-btn")) {
    btn.addEventListener("click", () => handleClockLockGainSelect(Number(btn.dataset.psGain)));
  }

  $("#toggle-ps-lowlatrf")?.addEventListener("click", async () => {
    state.lowLatRf = !state.lowLatRf;
    const msg = state.lowLatRf
      ? "Low-Latency RF (1K–8K Wireless): ON"
      : "Low-Latency RF (1K–8K Wireless): OFF";
    savePrefs();
    renderAll();
    if (state.masterOn) {
      await applyPipelineConfig(msg);
    } else {
      setStatus(`${msg} · toggle PureSync ON to engage`);
    }
  });

  $("#toggle-ps-fastclick")?.addEventListener("click", async () => {
    state.fastClick = !state.fastClick;
    const msg = state.fastClick
      ? "Fast Click Scan (8K): ON (phase-locked 8,000 Hz optical click scan)"
      : "Fast Click Scan (8K): OFF (stock click scan restored)";
    savePrefs();
    renderAll();
    if (state.masterOn) {
      await applyPipelineConfig(msg);
    } else {
      setStatus(`${msg} · toggle PureSync ON to engage`);
    }
  });

  const handleHwMsyncToggle = async () => {
    const nextOn = state.reg0d48 !== 0xfd;
    state.reg0d48 = nextOn ? 0xfd : 0xfc;
    const msg = `Hardware MotionSync: ${nextOn ? "ON" : "OFF"}`;
    savePrefs();
    renderAll();
    if (state.masterOn) {
      await applyPipelineConfig(msg);
    } else if (state.transport && state.slkSupported) {
      await state.transport.writePawReg(0x0d, 0x48, state.reg0d48).catch(() => {});
      setStatus(msg);
    } else {
      setStatus(msg);
    }
  };
  $("#toggle-ps-msync")?.addEventListener("click", handleHwMsyncToggle);

  const handleBackupDivSelect = (bdiv) => {
    if (state.syncMode !== "native-8k") return;
    state.backupDiv = Math.max(1, Math.min(255, Math.round(Number(bdiv) || 2)));
    state.manualTiming = true;
    const tDiv = pawDivToTiming(state.backupDiv);
    state.paw0654Override = Math.max(1, Math.min(20, Math.floor(tDiv.fps / 1000)));
    const divLabels = { 2: "Standard", 1: "Fast" };
    const msg = `Shutter Speed: ${divLabels[state.backupDiv] || "Custom"}`;
    if (state.masterOn) {
      applyPipelineConfig(msg);
    } else {
      savePrefs();
      renderAll();
      setStatus(msg);
    }
  };
  for (const btn of $$("#ps-bdiv-group .seg-btn")) {
    btn.addEventListener("click", () => handleBackupDivSelect(Number(btn.dataset.psBdiv)));
  }

  // Sensor & Link Controls
  $("#toggle-idle")?.addEventListener("click", () => {
    state.idleStream = !state.idleStream;
    if (state.masterOn) {
      applyPipelineConfig(`Continuous Idle Stream ${state.idleStream ? "ON" : "OFF"}`);
    } else if (state.transport && state.slkSupported) {
      state.transport
        .applySensorLockMode({
          opticalLock: false,
          idleStream: state.idleStream,
          idleSyncLocked: true,
          landingMode: state.landingMode,
          noSmooth5050: state.noSmooth5050,
          noDownshift: state.noDownshift,
        })
        .then(() => {
          savePrefs();
          renderAll();
          setStatus(`Continuous Idle Stream ${state.idleStream ? "ON" : "OFF"}`);
        });
    }
  });

  for (const btn of $$("#landing-group .seg-btn")) {
    btn.addEventListener("click", () => {
      state.landingMode = Number(btn.dataset.landing);
      const names = ["12.5 ms (Default)", "6.25 ms (Raw)", "450 ms (Stock)"];
      const msg = `Post-landing smoothing: ${names[state.landingMode]}`;
      if (state.masterOn) {
        applyPipelineConfig(msg);
      } else {
        savePrefs();
        renderAll();
        setStatus(`${msg} · toggle PureSync ON to engage`);
      }
    });
  }

  for (const btn of $$("#ps-r4f-group .seg-btn")) {
    btn.addEventListener("click", async () => {
      const val = Number(btn.dataset.psR4f);
      state.reg0d4f = val;
      state.noSmooth5050 = val === 0x00;
      const names = { 0x00: "Off (Raw)", 0x80: "Light", 0x81: "Medium", 0x82: "Heavy" };
      const msg = `High-DPI Smoothing: ${names[val] || "Custom"}`;
      savePrefs();
      renderAll();
      if (state.masterOn) {
        await applyPipelineConfig(msg);
      } else if (state.transport && state.slkSupported) {
        await state.transport.writePawReg(0x0d, 0x4f, val).catch(() => {});
        await state.transport.writePawReg(0x00, 0x47, 0x01).catch(() => {});
        setStatus(msg);
      } else {
        setStatus(msg);
      }
    });
  }

  for (const btn of $$("#ps-dz-group .seg-btn")) {
    btn.addEventListener("click", async () => {
      const val = Number(btn.dataset.psDz);
      state.deadzoneByte = val;
      const names = { 0x00: "Off (Raw)", 0x20: "Clean", 0x3f: "Steady" };
      const msg = `Rest Deadzone: ${names[val] || "Custom"}`;
      savePrefs();
      renderAll();
      if (state.transport && state.slkSupported) {
        await state.transport.writePawReg(0x06, 0x6b, val).catch(() => {});
      }
      setStatus(msg);
    });
  }

  $("#toggle-nodownshift")?.addEventListener("click", async () => {
    state.noDownshift = !state.noDownshift;
    const msg = state.noDownshift ? "Low-speed downshift disabled" : "Stock downshift restored";
    if (state.masterOn) {
      await applyPipelineConfig(msg);
    } else if (state.transport && state.slkSupported) {
      await state.transport._applyRawPawTweaks({
        wantMsync: state.reg0d48 === 0xfd,
        noSmooth5050: state.noSmooth5050,
        noDownshift: state.noDownshift,
      });
      savePrefs();
      renderAll();
      setStatus(msg);
    } else {
      savePrefs();
      renderAll();
      setStatus(msg);
    }
  });

  // Firmware Flasher Buttons & Modal Dismiss
  $("#btn-flash-puresync")?.addEventListener("click", () => promptFlashJob(FW_FILES.mousePuresync));
  $("#btn-flash-stock")?.addEventListener("click", () => promptFlashJob(FW_FILES.stock));
  $("#btn-flash-rx-puresync")?.addEventListener("click", () => promptFlashJob(FW_FILES.donglePuresync));
  $("#btn-flash-rx-stock")?.addEventListener("click", () => promptFlashJob(FW_FILES.dongleStock));
  $("#btn-fw-cancel")?.addEventListener("click", cancelFlashPrompt);
  $("#btn-fw-proceed")?.addEventListener("click", executeConfirmedFlash);
  $("#flash-modal")?.addEventListener("click", (e) => {
    if (e.target === $("#flash-modal")) cancelFlashPrompt();
  });

  // GitHub Repo & Update Checker Controls
  $("#btn-open-github")?.addEventListener("click", () => {
    openGithubLink(state.repoUrl);
  });
  $("#btn-check-update")?.addEventListener("click", () => {
    if (state.updateStatus === "update-available" && state.updateReleaseUrl) {
      openGithubLink(state.updateReleaseUrl);
    } else {
      runUpdateCheck({ silent: false });
    }
  });
  $("#update-status-pill")?.addEventListener("click", () => {
    if (state.updateStatus === "update-available" && state.updateReleaseUrl) {
      openGithubLink(state.updateReleaseUrl);
    }
  });
  $("#chk-auto-update")?.addEventListener("change", (e) => {
    state.autoCheckUpdates = Boolean(e.target.checked);
    savePrefs();
    renderUpdatesCard();
    setStatus(
      state.autoCheckUpdates
        ? "Auto-check updates on startup enabled"
        : "Auto-check updates on startup disabled"
    );
  });

  window.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && !$("#flash-modal")?.classList.contains("hidden")) {
      cancelFlashPrompt();
    }
  });

  // Hotplug listeners (strictly filtered to VID 0x36A7)
  if (navigator.hid) {
    navigator.hid.addEventListener("connect", (ev) => {
      if (ev.device?.vendorId === ALLOWED_VID && !state.flashing) {
        if (ev.device?.productId === PID_WIRELESS_8K && state.connected && state.isWired) {
          setTimeout(() => probeReceiverFirmware({ authorize: true, applyAuto: true }), 300);
        } else {
          setTimeout(() => connectAndSync({ promptIfEmpty: false, applyAuto: true }), 350);
        }
      }
    });
    navigator.hid.addEventListener("disconnect", (ev) => {
      if (ev.device?.vendorId === ALLOWED_VID && !state.flashing) {
        if (ev.device?.productId === PID_WIRELESS_8K) {
          markReceiverDisconnected();
          renderHeader();
          if (state.pendingFlashJob && !$("#flash-modal")?.classList.contains("hidden")) {
            syncFlashModalGate({ startCountdown: false });
          }
          if (state.connected && state.isWired) return;
        }
        const wasWiredMouse = ev.device?.productId === PID_WIRED_USBC;
        setTimeout(() => connectAndSync({ promptIfEmpty: false, applyAuto: true }), 250);
        if (wasWiredMouse) {
          for (const delayMs of [1250, 2500]) {
            setTimeout(() => {
              if (!state.flashing && state.connected && !state.isWired && !state.slkSupported) {
                refreshHardwareSnapshot({ applyAuto: true });
              }
            }, delayMs);
          }
        }
      }
    });
  }

  const syncWindowVisibility = () => {
    const nextVisible = Boolean(state.hostWindowVisible) && !document.hidden;
    state.visible = nextVisible;
    document.documentElement.classList.toggle("is-window-blank", !nextVisible);
    state.transport?.queue?.setLowPriorityPaused?.(!nextVisible);
  };

  window.pureSyncNative?.onVisibilityChange?.(({ visible }) => {
    state.hostWindowVisible = Boolean(visible);
    syncWindowVisibility();
  });
  window.pureSyncNative?.onPowerResume?.(() => {
    if (state.flashing) return;
    setTimeout(() => {
      if (state.connected) refreshHardwareSnapshot({ applyAuto: true });
      else connectAndSync({ promptIfEmpty: false, applyAuto: true });
    }, 1200);
  });
  document.addEventListener("visibilitychange", syncWindowVisibility);
  window.__pureSyncSetHostVisible = (vis) => {
    state.hostWindowVisible = Boolean(vis);
    syncWindowVisibility();
  };
}

// ---------- Bootstrap ----------

async function init() {
  await loadPrefsFromDisk();
  try {
    const info = await window.pureSyncNative?.getAppInfo?.();
    if (info) {
      if (info.version) state.appVersion = String(info.version).replace(/^v/i, "");
      if (info.repoUrl) state.repoUrl = info.repoUrl;
      if (info.releasesUrl) state.releasesUrl = info.releasesUrl;
      state.isSmokeTest = Boolean(info.isSmokeTest);
    }
  } catch {
    // ignore
  }

  bindEvents();
  renderAll();
  await connectAndSync({ promptIfEmpty: true, applyAuto: true });

  // Non-blocking GitHub update check on startup
  if (!state.isSmokeTest && state.autoCheckUpdates) {
    setTimeout(() => {
      if (!state.flashing && state.autoCheckUpdates) {
        runUpdateCheck({ silent: true });
      }
    }, 1500);
  }

  // Passive background reconnect & wake-recovery check (zero wireless RF polling while awake & connected)
  state.bgTimer = setInterval(async () => {
    if (state.flashing) return;
    if (!state.connected) {
      await connectAndSync({ promptIfEmpty: false, applyAuto: true });
      return;
    }
    if (!state.isWired && state.mouseAsleep) {
      await refreshHardwareSnapshot({ applyAuto: true });
      return;
    }
    if (state.isWired && !state.receiverLiveConnected) {
      await probeReceiverFirmware({ authorize: false, applyAuto: true });
    }
  }, 8000);
}

init();
