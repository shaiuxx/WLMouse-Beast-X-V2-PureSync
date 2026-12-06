/**
 * @fileoverview Hardware protocol constants, HID keycode tables, and value mappings
 * derived from WLMouse HUB firmware/WebHID specifications.
 */

export const REPORT_SIZE_64 = 64;
export const REPORT_SIZE_512 = 512;
export const RESPONSE_MAGIC = 0xa1; // 161
export const INPUT_REPORT_ID = 0x04;
export const WLMOUSE_VID = 0x36a7;
export const RECEIVER_1K_ALT_VID = 0x373e;
export const RECEIVER_1K_ALT_PID = 0x0065;
export const ALLOWED_WLMOUSE_VIDS = Object.freeze([WLMOUSE_VID, RECEIVER_1K_ALT_VID]);
export const SLK_MAGIC = 0x534c4b35; // "SLK5"
export const DGL_PURESYNC_MAGIC = 0x44474c31; // "DGL1"
export const SLK_FW_NAME_MAGIC = 0x4e4d4b53; // "SKMN"
export const BEAST_X_V2_APP_START = 0x00015000;
export const BEAST_X_V2_APP_MAX_END = 0x00088000;
export const BEAST_X_V2_CAVE_BASE = 0x0003e424;
export const BEAST_X_V2_DONGLE_CAVE_BASE = 0x000322dc;
export const BEAST_X_V2_DONGLE_MAX_END = 0x00038000; // Cross-flash boundary (<0x38000 = 8K RX, >0x38000 = Mouse)

export function isAllowedWlMouseVid(vid) {
  return (vid === WLMOUSE_VID || vid === RECEIVER_1K_ALT_VID);
}

export const DeviceTarget = Object.freeze({
  Dongle: 0,
  ReceiverAlt: 1,
  Mouse: 2,
  Lcd512: 3,
});

export const CmdCategory = Object.freeze({
  System: 0,
  Sensor: 1,
  Light: 2,
  Button: 3,
  Macro: 4,
  Lcd: 5,
  Audio: 6,
  Bootloader: 0xb0,
  SensorLock: 0xfe,
});

export const SensorLockOp = Object.freeze({
  WritePawReg: 0x01,
  Configure: 0x02,
  GetTelemetry: 0x80,
  ReadPawReg: 0x81,
  ReadRingBuf: 0x82,
  GetFwLabel: 0x83,
  GetDiag84: 0x84,
  GetNoSkipStats: 0x85,
});

export const ButtonActionType = Object.freeze({
  OFF: 0,
  ButtonCode: 1,
  X_Click: 2,
  KeyboardCode: 4,
  ConsumerKeys: 5,
  PowerKeys: 6,
  DPI: 7,
  Profile: 8,
  FN: 9,
  Tilt: 10,
  BatButton: 12,
  ReportRate: 13,
  LOD: 14,
  Pairing: 15,
  MacroI: 16,
  MacroII: 17,
  MacroIII: 18,
  Lighting: 19,
  HPMode: 20,
});

export const MouseButtonId = Object.freeze({
  NA1: 0,
  LeftButton: 1,
  RightButton: 2,
  MiddleButton: 3,
  BackwardButton: 4,
  ForwardButton: 5,
  Button6: 6,
  Button7: 7,
  Button8: 8,
  NA2: 9,
  ScrollUp: 16,
  ScrollDown: 17,
  DPIUp: 18,
  DPIDown: 19,
  DPILoopUp: 20,
  DPILoopDown: 21,
  PRLoopUp: 28,
  PRLoopDown: 29,
  PRUp: 30,
  PRDown: 31,
  LODUp: 33,
  LODDown: 34,
  LODLoopUp: 35,
  LODLoopDown: 36,
  DongleBtn1: 48, // Receiver Polling Rate
  DongleBtn2: 49, // Receiver DPI
  DongleBtn3: 50, // Receiver LOD
});

export const DpiAction = Object.freeze({
  DPIStageUp: 1,
  DPIStageDown: 2,
  DPIStageLock: 5,
  DPIStageCycleUp: 6,
  DPIStageCycleDown: 7,
});

export const LoopAction = Object.freeze({
  Up: 1,
  Down: 2,
  LoopUp: 3,
  LoopDown: 4,
});

export const ConsumerUsage = Object.freeze({
  LightingUp: 111,
  LightingDown: 112,
  NextTrack: 181,
  PreviousTrack: 182,
  MediaStop: 183,
  MediaEject: 184,
  MediaPlayPause: 205,
  MuteSound: 226,
  VolumeUp: 233,
  VolumeDown: 234,
  MediaSelect: 387,
  MyMail: 394,
  Calc: 402,
  MyComputer: 404,
  MyExplorer: 406,
  SelectApp: 419,
  MyCopy: 539,
  MyCut: 540,
  MyPaste: 541,
  WWWHome: 547,
  WWWRefresh: 551,
});

export const ModifierBits = Object.freeze({
  L_Ctrl: 1,
  L_Shift: 2,
  L_Alt: 4,
  L_GUI: 8,
  R_Ctrl: 16,
  R_Shift: 32,
  R_Alt: 64,
  R_GUI: 128,
});

export const POLLING_RATE_HZ_TO_CODE = Object.freeze({
  125: 8,
  250: 4,
  500: 2,
  1000: 1,
  2000: 32,
  4000: 64,
  8000: 128,
});

export const POLLING_RATE_CODE_TO_HZ = Object.freeze({
  8: 125,
  4: 250,
  2: 500,
  1: 1000,
  16: 1000, // Firmware alias normalized to 1000Hz
  32: 2000,
  64: 4000,
  128: 8000,
});

export const LIGHT_EFFECT_NAMES = Object.freeze({
  0: "Off",
  1: "Spectrum",
  2: "Wave",
  4: "Static",
  5: "Breathing",
  6: "Battery Indicator",
});

/**
 * Bidirectional USB HID Usage Page 0x07 <-> Key Label mapping.
 */
export const HID_USAGE_TO_KEY = Object.freeze({
  4: "A", 5: "B", 6: "C", 7: "D", 8: "E", 9: "F", 10: "G", 11: "H",
  12: "I", 13: "J", 14: "K", 15: "L", 16: "M", 17: "N", 18: "O", 19: "P",
  20: "Q", 21: "R", 22: "S", 23: "T", 24: "U", 25: "V", 26: "W", 27: "X",
  28: "Y", 29: "Z",
  30: "1", 31: "2", 32: "3", 33: "4", 34: "5", 35: "6", 36: "7", 37: "8", 38: "9", 39: "0",
  40: "Enter", 41: "Esc", 42: "BackSpace", 43: "Tab", 44: "Space",
  45: "-", 46: "=", 47: "[", 48: "]", 49: "\\", 51: ";", 52: "'", 53: "`",
  54: ",", 55: ".", 56: "/", 57: "Caps",
  58: "F1", 59: "F2", 60: "F3", 61: "F4", 62: "F5", 63: "F6",
  64: "F7", 65: "F8", 66: "F9", 67: "F10", 68: "F11", 69: "F12",
  70: "Print", 71: "Scroll", 72: "Pause", 73: "Insert", 74: "Home",
  75: "Page Up", 76: "Delete", 77: "End", 78: "Page Down",
  79: "Right", 80: "Left", 81: "Down", 82: "Up",
  83: "Num Lock", 84: "Pad /", 85: "Pad *", 86: "Pad -", 87: "Pad +", 88: "Pad Enter",
  89: "Pad 1", 90: "Pad 2", 91: "Pad 3", 92: "Pad 4", 93: "Pad 5",
  94: "Pad 6", 95: "Pad 7", 96: "Pad 8", 97: "Pad 9", 98: "Pad 0", 99: "Pad .",
  224: "LCtrl", 225: "LShift", 226: "LAlt", 227: "LWin",
  228: "RCtrl", 229: "RShift", 230: "RAlt", 231: "RWin",
});

export const KEY_TO_HID_USAGE = Object.freeze(
  Object.fromEntries(Object.entries(HID_USAGE_TO_KEY).map(([k, v]) => [v, Number(k)]))
);

export const MODIFIER_LABEL_TO_BIT = Object.freeze({
  LCtrl: ModifierBits.L_Ctrl,
  LShift: ModifierBits.L_Shift,
  LAlt: ModifierBits.L_Alt,
  LWin: ModifierBits.L_GUI,
  LGUI: ModifierBits.L_GUI,
  RCtrl: ModifierBits.R_Ctrl,
  RShift: ModifierBits.R_Shift,
  RAlt: ModifierBits.R_Alt,
  RWin: ModifierBits.R_GUI,
  RGUI: ModifierBits.R_GUI,
});

const DOM_CODE_TO_KEY = Object.freeze({
  Escape: "Esc",
  F1: "F1", F2: "F2", F3: "F3", F4: "F4", F5: "F5", F6: "F6",
  F7: "F7", F8: "F8", F9: "F9", F10: "F10", F11: "F11", F12: "F12",
  PrintScreen: "Print", ScrollLock: "Scroll", Pause: "Pause",
  Backquote: "`",
  Digit1: "1", Digit2: "2", Digit3: "3", Digit4: "4", Digit5: "5",
  Digit6: "6", Digit7: "7", Digit8: "8", Digit9: "9", Digit0: "0",
  Minus: "-", Equal: "=", Backspace: "BackSpace",
  Insert: "Insert", Home: "Home", PageUp: "Page Up",
  Delete: "Delete", End: "End", PageDown: "Page Down",
  NumLock: "Num Lock", NumpadDivide: "Pad /", NumpadMultiply: "Pad *",
  NumpadSubtract: "Pad -", NumpadAdd: "Pad +", NumpadEnter: "Pad Enter",
  NumpadDecimal: "Pad .",
  Numpad0: "Pad 0", Numpad1: "Pad 1", Numpad2: "Pad 2", Numpad3: "Pad 3", Numpad4: "Pad 4",
  Numpad5: "Pad 5", Numpad6: "Pad 6", Numpad7: "Pad 7", Numpad8: "Pad 8", Numpad9: "Pad 9",
  Tab: "Tab", BracketLeft: "[", BracketRight: "]", Backslash: "\\",
  CapsLock: "Caps", Semicolon: ";", Quote: "'", Enter: "Enter",
  Comma: ",", Period: ".", Slash: "/", Space: "Space",
  ArrowUp: "Up", ArrowDown: "Down", ArrowLeft: "Left", ArrowRight: "Right",
  ControlLeft: "LCtrl", ControlRight: "RCtrl",
  ShiftLeft: "LShift", ShiftRight: "RShift",
  AltLeft: "LAlt", AltRight: "RAlt",
  MetaLeft: "LWin", MetaRight: "RWin",
});

const LEGACY_KEYCODE_TO_KEY = Object.freeze({
  8: "BackSpace", 9: "Tab", 13: "Enter", 19: "Pause", 20: "Caps", 27: "Esc",
  32: "Space", 33: "Page Up", 34: "Page Down", 35: "End", 36: "Home",
  37: "Left", 38: "Up", 39: "Right", 40: "Down", 44: "Print", 45: "Insert", 46: "Delete",
  48: "0", 49: "1", 50: "2", 51: "3", 52: "4", 53: "5", 54: "6", 55: "7", 56: "8", 57: "9",
  65: "A", 66: "B", 67: "C", 68: "D", 69: "E", 70: "F", 71: "G", 72: "H", 73: "I",
  74: "J", 75: "K", 76: "L", 77: "M", 78: "N", 79: "O", 80: "P", 81: "Q", 82: "R",
  83: "S", 84: "T", 85: "U", 86: "V", 87: "W", 88: "X", 89: "Y", 90: "Z",
  91: "LWin", 93: "RWin",
  96: "Pad 0", 97: "Pad 1", 98: "Pad 2", 99: "Pad 3", 100: "Pad 4",
  101: "Pad 5", 102: "Pad 6", 103: "Pad 7", 104: "Pad 8", 105: "Pad 9",
  106: "Pad *", 107: "Pad +", 108: "Pad Enter", 109: "Pad -", 110: "Pad .", 111: "Pad /",
  112: "F1", 113: "F2", 114: "F3", 115: "F4", 116: "F5", 117: "F6",
  118: "F7", 119: "F8", 120: "F9", 121: "F10", 122: "F11", 123: "F12",
  144: "Num Lock", 145: "Scroll",
  186: ";", 187: "=", 188: ",", 189: "-", 190: ".", 191: "/", 192: "`",
  219: "[", 220: "\\", 221: "]", 222: "'",
});

/**
 * Convert a DOM KeyboardEvent (preferring physical `event.code`, falling back to `keyCode`/`location`)
 * into a WLMouse key label matching `KEY_TO_HID_USAGE` or `MODIFIER_LABEL_TO_BIT`.
 * @param {{ code?: string, keyCode?: number, location?: number }} ev
 * @returns {string}
 */
export function domKeyboardEventToKeyName(ev) {
  if (!ev) return "";
  if (ev.code) {
    if (ev.code.startsWith("Key") && ev.code.length === 4) {
      return ev.code.slice(3).toUpperCase();
    }
    if (DOM_CODE_TO_KEY[ev.code]) return DOM_CODE_TO_KEY[ev.code];
  }
  const kc = ev.keyCode;
  const loc = ev.location ?? 1;
  if (kc === 16) return loc === 2 ? "RShift" : "LShift";
  if (kc === 17) return loc === 2 ? "RCtrl" : "LCtrl";
  if (kc === 18) return loc === 2 ? "RAlt" : "LAlt";
  if (kc === 13) return loc === 3 ? "Pad Enter" : "Enter";
  return LEGACY_KEYCODE_TO_KEY[kc] ?? "";
}

export function isModifierKeyName(name) {
  return Boolean(MODIFIER_LABEL_TO_BIT[name]);
}
