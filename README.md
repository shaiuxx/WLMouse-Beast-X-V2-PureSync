<div align="center">

# WLMouse Beast X V2 PureSync

**Open-source desktop companion app & synchronized custom firmware suite for the WLMouse Beast X V2**  
*(`VID 0x36A7` · 8K Wireless Receiver `PID 0xA856` & USB-C Wired `PID 0xA857`)*

[Quick Start](#quick-start) · [Every Setting Explained](#every-setting-explained) · [Recommended Presets](#recommended-presets) · [Setup & Troubleshooting](#physical-setup-tips-that-actually-matter) · [Included Firmwares](#included-firmwares) · [Build From Source](#running-and-building-locally-from-source)

<br />

<img src="docs/puresync-preview.png" alt="WLMouse Beast X V2 PureSync" width="760" />

</div>

---

Out of the box, the mouse's optical sensor, 2.4 GHz wireless radio, and PC USB port run on separate unsynchronized clocks, while the factory firmware applies hidden smoothing after lifting the mouse, above `5050 DPI`, and during slow micro-adjustments.

**WLMouse Beast X V2 PureSync** locks the optical sensor, wireless radio, and 8K Wireless Receiver onto one synchronized timeline so motion arrives cleanly on every USB poll — with lower click-to-motion latency, steadier pacing, full control over sensor filters and rest stabilization, unlocked sensitivity up to **`42,000 DPI`**, built-in GitHub update checking, and one-click recovery back to official stock firmware at any time.

> [!CAUTION]
> **Disclaimer — Flash & Use at Your Own Risk**  
> PureSync is built **exclusively for the WLMouse Beast X V2** (based on official firmware `v0.0.15.0`) — **do not** flash it onto Beast X V1 or any other mouse. Every flash uses Dual-Bank staging (verifying 100% of the firmware before committing) and includes official unedited WLMouse `v0.0.15.0` restore buttons, but flashing custom firmware always carries inherent hardware risk. **The author is not responsible if you brick, damage, or void the warranty of your mouse or receiver using this software or firmware.**

---

## Highlights

- **Synchronized 1:1 Sensor-to-USB Pipeline** — Choose between **`Locked`** (1:1 synchronized frame per USB poll), **`Raw`** (full 20,000 FPS lossless cadence), or **`Free`** (un-gated free-running capture with selectable shutter speed).
- **Full Control Over Hidden Factory Filters** — Shrinks post-landing smoothing from **`450 ms` → `6.25 ms`**, unlocks 4-tier **High-DPI Smoothing** (`Heavy` → `Off Raw`), adds 3-tier **Rest Deadzone** stabilization (`Steady` → `Off Raw`), and disables low-speed sensitivity downshift while unlocking native **`42,000 DPI`**.
- **Complete Onboard Mouse Control** — Manage `3` renamable onboard profiles, `1–6` DPI stages, `1K–8K Hz` polling rate, `0.7–2.0 mm` Lift-Off Distance, `0–15 ms` Click Debounce, `-30°..+30°` Angle Tune, Angle Snap, and Sleep Time without needing WLMouse Hub open.
- **Safe by Design (Dual-Bank Flash + Zero Flash Wear)** — Standard mouse settings save to onboard flash, while PureSync pipeline tuning runs live in RAM. If you ever power-cycle the mouse or replug the receiver, it boots cleanly into the factory stock path; reopen PureSync from the System Tray and toggle **PureSync ON** to re-engage your saved preset in one click.
- **One-Click Official Stock Restore & Built-In Update Checker** — Unedited official WLMouse `v0.0.15.0` firmwares for both the Mouse and 8K Wireless Receiver are bundled directly inside the Firmware Flasher, and PureSync can automatically check [GitHub Releases](https://github.com/shaiuxx/WLMouse-Beast-X-V2-PureSync/releases) for new versions on startup.

---

## Quick Start

1. **Download [`PureSync.exe`](https://github.com/shaiuxx/WLMouse-Beast-X-V2-PureSync/releases)** from the **Releases** page *(single standalone Windows x64 executable — no installer needed)*.
2. **Flash the Receiver & Mouse (one-time setup — works with a single USB-C cable):**
   - Plug in your **8K Wireless Receiver**, open PureSync, click **Connect**, and click **Flash PureSync Receiver**. *(PureSync remembers your verified `v0.0.15.0` receiver for 30 minutes, so if you only have one USB-C cable you can unplug the receiver once it finishes.)*
   - Connect your **Beast X V2 Mouse via USB-C**, click **Flash PureSync Mouse**, and wait for it to finish.
   - Unplug the USB-C cable and plug your **8K Wireless Receiver** back in to go wireless.
3. **Turn PureSync ON** and pick one of the [Recommended Presets](#recommended-presets) below *(or dial in your own combination)*.
   - **System Tray:** Clicking **`X`** hides PureSync quietly to the Windows System Tray (zero polling overhead when minimized). Click the tray icon anytime to bring it back up.
   - **Full Uninstall / Revert:** Click **Restore Stock Mouse** (over USB-C) and **Restore Stock Receiver** anytime to flash back the official unedited `v0.0.15.0` firmware.

---

## Every Setting Explained

Every multi-step control in PureSync follows one consistent rule from **left to right**:

> **Left = Safer / Smoother** &nbsp;→&nbsp; **Middle = Balanced Default** &nbsp;→&nbsp; **Right = Fastest / Raw**

### 1. PureSync Modes

| Mode | How It Works | Best For |
| :--- | :--- | :--- |
| **`Locked`** *(Recommended)* | Synchronizes the optical sensor 1:1 with each USB poll (`Standard` shutter auto-locked) so every single report carries one clean, evenly timed capture with zero software smoothing. | Competitive FPS, consistent aim feel, cleanest frame pacing |
| **`Raw`** | Runs the sensor continuously at full **`20,000 FPS`** (`Fast` shutter auto-locked) with lossless cadence flattening so high-speed sweeps feel ultra-responsive without adding smoothing lag. | Maximum responsiveness and absolute lowest raw sensor latency |
| **`Free`** | Lets the sensor free-run directly at your chosen **Shutter Speed** (`Standard` or `Fast`) without shutter gating or cadence processing. | Pure un-gated sensor feel, or pairing 20K scanning with **Hardware MotionSync** |

### 2. PureSync Pipeline Controls *(Right Column)*

- **Response** (`Steady` → `Balanced` → `Instant`)  
  Controls how much wireless buffer the receiver uses to absorb brief 2.4 GHz hiccups before forwarding reports to your PC.
  - **`Steady`** — largest wireless cushion; best if your room has heavy Wi-Fi traffic or the receiver is further away.
  - **`Balanced`** *(Default)* — handles minor wireless noise cleanly with virtually no latency penalty.
  - **`Instant`** — zero-queue delivery for absolute minimum click & motion delay on clean, close-range setups.

- **Timing** (`Safe` → `Optimal` → `Turbo`)  
  Controls how tightly the mouse and receiver time each wireless handoff right before your PC polls the USB port (used when **Auto Port Timing** is off).
  - **`Safe`** — widest safety margin; works reliably on laptops, front-panel ports, USB hubs, and busy wireless environments.
  - **`Optimal`** *(Default)* — tuned sweet spot for direct rear motherboard USB ports with top-tier stability and low latency.
  - **`Turbo`** — tightest possible handoff for shaving the last few microseconds on a clean desktop port. *(If you ever notice micro-stutters on `Turbo`, drop back to `Optimal`.)*

- **Auto Port Timing (`T_IN`)** (`Off` / `On` · `Safe 22` → `Opt 16` → `Turbo 12` → `Ultra 10` · `Recal` · `Check 3s`)  
  Automatically measures your PC USB port's exact host IN-token phase (`~1.5 ms` hardware scan) and locks wireless packet arrival right before your USB port polls — working reliably on any motherboard, chipset, or USB controller without manual guesswork.
  - **`Safe 22` / `Opt 16` / `Turbo 12` / `Ultra 10`** — selects how many microseconds ahead of the USB IN token each packet arrives (smaller margin = lower latency).
  - **`Recal`** — re-runs the port phase scan if you switch USB ports.
  - **`Check 3s`** — runs a 3-second live swipe check using the receiver's hardware missed-microframe detector and reports whether your selected margin has **`0 slips`** or recommends stepping up a tier if `Ultra 10` is too tight.

- **Wireless Sync Recovery** (`Smooth` → `Balanced` → `Fast` → `Turbo`)  
  Controls how quickly the mouse pulls its wireless timing back into alignment after waking from sleep or hitting brief wireless interference.
  - **`Smooth`** — ultra-gentle corrections so noisy wireless spikes never cause cursor wobble.
  - **`Balanced`** *(Default)* — quick lock-on with steady tracking.
  - **`Fast`** — snaps back into sync quickly after wake or brief signal drops.
  - **`Turbo`** — fastest 1:2 phase lock-in (`~3 ms` recovery).

- **Shutter Speed** (`Standard` → `Fast`)  
  Controls how rapidly the optical sensor captures surface frames.
  - Automatically locked to **`Standard`** in **`Locked`** mode (required for true 1:1 frame pacing) and **`Fast`** in **`Raw`** mode (full 20K scan rate).
  - Unlocked in **`Free`** mode so you can choose freely between **`Standard`** (steady 10.5K cadence) and **`Fast`** (20K max scan rate).

- **Hardware MotionSync** (`Off` / `On`)  
  Toggles the optical sensor's built-in hardware MotionSync alignment across any mode (`Raw`, `Locked`, or `Free`).
  - **`Off`** *(Default)* — zero added delay; raw sensor output. *(Recommended in **`Locked`** mode, which already aligns frames 1:1 with each USB poll.)*
  - **`On`** — smooths out tiny micro-timing unevennesses in cursor motion at the cost of a small half-frame alignment delay (smallest when paired with **`Free`** + **`Fast`** at 20K FPS).

- **Low-Latency RF** (`Off` / `On`)  
  Aligns wireless sensor readout right before the radio transmits across **`1000` / `2000` / `4000` / `8000 Hz`** wireless polling (`~100 µs` lower wireless sensor-to-RF delay at 8K, and tight `30 µs` pre-TX alignment at 1K–4K).

- **Fast Click Scan (8K)** (`Off` / `On`)  
  Drives the Omron optical click switches at a phase-locked **`8,000 Hz`** across all polling rates (`1000`–`8000 Hz` wireless & wired) timed right before each packet is sent — replacing stock wireless firmware's slower unsynchronized `6,667 Hz` (8K) / `3,333 Hz` (4K–2K) / `1,000 Hz` (1K) click scan while using a lower **`28.8%`** IR-LED duty cycle than stock (`33.3%`).

### 3. Sensor & Link Controls *(Bottom-Left Column)*

- **Continuous Idle Stream** (`On` / `Off`)  
  Keeps the wireless link warm and ready while your hand is still, eliminating first-movement wake-up lag when holding an angle. Your normal **Sleep Time** timer still puts the mouse to sleep after inactivity to preserve battery life.

- **Post-Landing Smoothing** (`450 ms Stock` → `12.5 ms Default` → `6.25 ms Raw`)  
  Every time you lift the mouse and put it back down on your mousepad, factory firmware applies **`450 ms`** (almost half a second) of landing smoothing.
  - **`6.25 ms Raw`** — instant snap the moment the mouse touches the pad (ideal for low-sens / frequent lifting).
  - **`12.5 ms Default`** — super quick settling while gently taming pad-landing twitch on rough pads.
  - **`450 ms Stock`** — original factory behavior.

- **High-DPI Smoothing** (`Heavy` → `Medium` → `Light` → `Off Raw`)  
  By default, the sensor turns on smoothing at `5050 DPI` and above.
  - **`Off Raw`** *(Default)* — disables high-DPI smoothing completely across the entire DPI range for zero added delay.
  - **`Light`** — mild 2-frame smoothing (matches factory high-DPI smoothing tier) to gently soften micro-noise at very high DPI.
  - **`Medium`** / **`Heavy`** — progressively stronger optical smoothing for ultra-steady desktop or high-DPI tracking.

- **Rest Deadzone** (`Steady` → `Clean` → `Off Raw`)  
  Controls how aggressively the sensor filters tiny involuntary vibrations while the mouse sits completely still on your desk.
  - **`Off Raw`** — completely disables the stationary deadzone for zero-threshold, hair-trigger micro-movements.
  - **`Clean`** *(Default)* — suppresses subtle 1-pixel idle cursor drift while keeping micro-adjustments crisp and immediate.
  - **`Steady`** — stronger rest lock that ignores desk, fan, or speaker vibrations while stationary.

- **Disable Low-Speed Downshift** (`On` / `Off`)  
  Prevents the sensor from silently stepping down effective sensitivity above `20,221 DPI` during very slow micro-adjustments (`< 1 mm/s`), keeping full native sensitivity up to **`42,000 DPI`** at all movement speeds.

### 4. Onboard Mouse Settings *(Top-Left — Saved to Mouse Flash)*

- **Profiles (`Profile 1` / `2` / `3`):** Switch onboard mouse profiles instantly and give each one a custom label via **Rename** (or double-click any profile button).
- **Sensitivity & DPI Stages (`1–6` stages):** Adjust active DPI from `50–42,000 DPI` natively in onboard mouse memory (`±50 DPI` buttons or exact `1-DPI` direct entry), add or remove stages (`1` to `6`), and click any stage pill to switch live.
- **Polling Rate (`1000` / `2000` / `4000` / `8000 Hz`):** Higher rates shorten interval delay, while `8000 Hz` uses more CPU and is more sensitive to wireless interference and USB port quality. If a specific game stutters at `8K`, `4000 Hz` is the next best option.
- **Lift-Off Distance (`0.7 – 1.7 mm` in `0.1 mm` steps + `2.0 mm`):** Fine-tune how high the mouse continues tracking off your mousepad.
- **Click Debounce (`0 – 15 ms`):** `0 ms` gives the lowest click latency; raise to `1–2 ms` only if a switch double-clicks.
- **Angle Tune (`-30°` to `+30°`) & Angle Snap (`Off` / `On`):** Rotate sensor orientation to match your natural wrist arc *(double-click the slider to reset to `0°`)*, or toggle straight-line snapping *(keep **`Off`** for raw aim)*.
- **Sleep Time (`Never`, `10 sec` – `30 min`):** Controls how long the mouse stays awake before entering wireless sleep.

### 5. Firmware Flasher, GitHub Updates & Status Controls

- **Live Titlebar & Status Strip:** Shows active connection link (`8K RF` or `USB-C`), live battery percentage & charging indicator, current mouse firmware (`0.0.15.0-PureSync`), and live pipeline state (`PureSync Active`, `Stock Path`, or `Offline`).
- **Firmware Flasher (`Connect 8K RX` / `Connect USB-C` pills):** Displays live readiness for both receiver and wired USB-C flashing, remembers a verified `v0.0.15.0` 8K Receiver for `30 minutes` for single-cable flashing, and provides one-click **Flash PureSync** and **Restore Stock** buttons for both Mouse and Receiver.
- **GitHub Link & Update Checker *(Bottom-Right)*:** Click the **`shaiuxx/WLMouse-Beast-X-V2-PureSync ↗`** field to open the repository in your browser, click **`Check Update`** anytime to check GitHub Releases for a newer version, and toggle **`Auto-check updates`** to automatically check in the background on startup.
- **Bottom-Right `Sync` Button:** Re-reads all live onboard settings from your mouse at any time.

---

## Recommended Presets

Pick the preset below that best matches your desk setup and playstyle. Every switch on the card mirrors the exact left/right layout of the PureSync app.

### 1. Everyday Competitive *(Recommended Default)*

Best starting point for almost everyone on a desktop PC with the 8K Wireless Receiver sitting near the mousepad (`< 30 cm / 1 ft`).

![Everyday Competitive Preset](docs/presets/preset-competitive-default.png)

---

### 2. Maximum Speed *(Absolute Lowest Latency)*

Built for clean, interference-free setups where the receiver is right next to the mousepad (`< 15 cm`) on a direct rear motherboard USB port.
> [!TIP]
> If your motherboard's USB port feels slightly uneven on **`Turbo`**, simply step **Timing** back one notch to **`Optimal`** while keeping **`Raw`** + **`Instant`**.

![Maximum Speed Preset](docs/presets/preset-max-speed.png)

---

### 3. RF Interference & Longer Range *(Busy Wi-Fi / Distance)*

Use this if a Wi-Fi router sits near your desk, you live in a crowded apartment / LAN environment with heavy 2.4 GHz traffic, or your receiver is more than `40 cm` away or tucked behind your PC case.

![RF Interference and Longer Range Preset](docs/presets/preset-rf-interference.png)

---

### 4. Smooth Tracking & USB Compatibility

Ideal for players who prefer the smoothest possible cursor glide for tracking-heavy games, or setups using shared, front-panel, hub, or laptop USB ports. Pairing **`Free`** + **`Fast`** (20K scan rate) keeps **Hardware MotionSync** latency tiny while delivering silky-smooth pacing and steady rest stabilization.

![Smooth Tracking and USB Compatibility Preset](docs/presets/preset-smooth-compat.png)

---

## Physical Setup Tips That Actually Matter

No software preset can outrun bad USB or wireless physics — these four habits make a bigger difference than any tweak:

1. **Keep the 8K Wireless Receiver close and unobstructed:** Place it on your desk `10–25 cm` from your mousepad using the USB-C extension cable with clear line-of-sight to the mouse. Avoid plugging it into the back of a metal PC case under your desk.
2. **Keep Wi-Fi routers & USB 3.0 drives away from the receiver:** USB 3.0 ports/flash drives and 2.4 GHz Wi-Fi routers emit strong radio noise right on the same frequency band as wireless mice. Put at least `50 cm` (ideally `1 m+`) between your router and your receiver.
3. **Plug directly into a rear motherboard USB port:** Avoid monitor USB hubs, unpowered splitters, and front-panel case ports when running `8000 Hz`.
4. **Know when to step down to `4000 Hz`:** If your CPU is older, a specific game engine dislikes `8K` polling, or you're in a crowded wireless room (like a LAN event), dropping **Polling Rate** from `8K` → `4K` immediately halves wireless airtime contention while keeping sub-quarter-millisecond polling.

### Quick Troubleshooting

| Symptom | What to Adjust First |
| :--- | :--- |
| Occasional micro-stutter or skipped movement at `8K` | Change **Timing** → `Optimal` or `Safe`, then **Response** → `Balanced` or `Steady` |
| Cursor feels choppy near a Wi-Fi router or far receiver | Switch to the **RF Interference** preset (`Steady` + `Safe` + `Smooth`) and move the receiver closer |
| Mouse stutters only in one specific game | Lower **Polling Rate** from `8000 Hz` → `4000 Hz` (some game engines struggle with 8K Raw Input) |
| Cursor twitches when lifting/landing on a textured pad | Switch **Post-Landing Smoothing** from `6.25 ms` → `12.5 ms` |
| Cursor jitters slightly while your hand is off the mouse | Change **Rest Deadzone** → `Clean` or `Steady` (absorbs desk/speaker vibrations) |
| Micro-noise at very high DPI (`> 8000 DPI`) | Change **High-DPI Smoothing** from `Off Raw` → `Light` or `Medium` |
| High DPI (`> 20,221`) feels slower during tiny micro-movements | Turn **Disable Low-Speed Downshift** **`ON`** on PureSync firmware to lock full native DPI at all speeds |
| Mouse won't connect after unplugging USB-C | Wake the mouse with a click/swipe, wait 2 seconds, and click **Connect** |

---

## Repository Structure

```text
├── .github/workflows/
│   └── build.yml               # Builds PureSync.exe (Windows x64) from source & publishes Releases
├── docs/
│   ├── puresync-preview.png    # PureSync live UI preview
│   └── presets/                # Visual preset reference cards embedded in this README
├── firmware/
│   ├── puresync/               # Edited PureSync firmwares (Mouse + 8K Wireless Receiver)
│   └── stock/                  # Official unedited WLMouse v0.0.15.0 firmwares (Mouse + 8K Receiver)
└── puresync-app/               # Full source code for the PureSync desktop app (Electron + WebHID)
```

---

## Included Firmwares

### Edited PureSync Firmwares (`firmware/puresync/`)
- **`WL_BEAST_X_V2_8K_Mouse_54LM20_PureSync.hex`** — Beast X V2 Mouse via USB-C (`0x36A7:0xA857`)
- **`WL_BEAST_X_V2_8K_Dongle_54LM20_PureSync.hex`** — Beast X V2 8K Wireless Receiver (`0x36A7:0xA856`)

### Official Unedited Stock Firmwares (`firmware/stock/`)
- **`WL_BEAST_X_V2_8K_Mouse_54LM20_App_v0.0.15.0_20260927.hex`** — Official WLMouse Beast X V2 Mouse `v0.0.15.0`  
  `SHA-256: daf8eb131330255f38a03adab8552bacfc7f0e3f00ee14f9072da5a1b43d974b`
- **`WL_BEAST_X_V2_8K_Dongle_54LM20_App_v0.0.15.0_20260927.hex`** — Official WLMouse Beast X V2 8K Receiver `v0.0.15.0`  
  `SHA-256: aa6ce1d9e69fc79f40dab0a50433da56e682c25c5817a79e69620ed860c89d86`

---

## Running and Building Locally From Source

`puresync-app/` is a standalone Electron + WebHID application (`886 × 876`) with zero runtime npm dependencies beyond Electron itself.

```powershell
cd puresync-app
npm install
npm start
npm run build:exe
```

*(Packaging the single-file `dist/PureSync.exe` uses Windows built-in `.NET Framework 4.x` `csc.exe` with `scripts/LauncherStub.cs`. GitHub Actions builds and publishes `PureSync.exe` and `SHA256SUMS.txt` automatically via [`.github/workflows/build.yml`](.github/workflows/build.yml).)*
