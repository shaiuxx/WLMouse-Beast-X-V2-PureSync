/**
 * PureSync: Frameless Desktop Host (Electron + Guarded WebHID + COOP/COEP)
 *
 * Strictly permits WLMouse Beast X V2 (VID 0x36A7) ONLY.
 */

const { app, BrowserWindow, ipcMain, Menu, nativeImage, powerMonitor, screen, shell, Tray } = require("electron");
const fs = require("fs");
const http = require("http");
const https = require("https");
const path = require("path");
const { exec } = require("child_process");

const GITHUB_OWNER = "shaiuxx";
const GITHUB_REPO = "WLMouse-Beast-X-V2-PureSync";
const GITHUB_REPO_URL = `https://github.com/${GITHUB_OWNER}/${GITHUB_REPO}`;
const GITHUB_RELEASES_URL = `${GITHUB_REPO_URL}/releases`;

const APP_ROOT = path.resolve(__dirname, "..");
const PUBLIC_ROOT = path.join(APP_ROOT, "public");
const SRC_ROOT = path.join(APP_ROOT, "src");

const ALLOWED_WLMOUSE_VID = 0x36a7;

const COMPACT_WIDTH = 936;
const BASE_WIN_HEIGHT = 898;
const MIN_WIN_HEIGHT = 540;

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".hex": "text/plain; charset=utf-8",
};

function parseSemverInfo(v) {
  const raw = String(v || "").trim().replace(/^v/i, "");
  const [core, pre = ""] = raw.split("-", 2);
  const parts = core.split(".").map((n) => parseInt(n, 10));
  return { nums: [parts[0] || 0, parts[1] || 0, parts[2] || 0], pre };
}

function compareSemver(a, b) {
  const pa = parseSemverInfo(a);
  const pb = parseSemverInfo(b);
  for (let i = 0; i < 3; i++) {
    if (pa.nums[i] !== pb.nums[i]) return pa.nums[i] - pb.nums[i];
  }
  if (!pa.pre && pb.pre) return 1;
  if (pa.pre && !pb.pre) return -1;
  return pa.pre.localeCompare(pb.pre, undefined, { numeric: true });
}

function fetchGithubJson(url, userAgent, timeoutMs = 6500) {
  return new Promise((resolve) => {
    const req = https.get(
      url,
      {
        headers: {
          Accept: "application/vnd.github+json",
          "User-Agent": userAgent,
          "X-GitHub-Api-Version": "2022-11-28",
        },
        timeout: timeoutMs,
      },
      (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (chunk) => {
          if (body.length < 256 * 1024) body += chunk;
        });
        res.on("end", () => {
          let json = null;
          try {
            json = body ? JSON.parse(body) : null;
          } catch {
            json = null;
          }
          resolve({ statusCode: res.statusCode || 0, json });
        });
      }
    );
    req.on("timeout", () => {
      req.destroy(new Error("Request timed out"));
    });
    req.on("error", (err) => {
      resolve({ statusCode: 0, json: null, error: err?.message || "Network error" });
    });
  });
}

function getEffectiveWinHeight() {
  try {
    const workH = screen.getPrimaryDisplay()?.workAreaSize?.height || 1080;
    return Math.max(MIN_WIN_HEIGHT, Math.min(BASE_WIN_HEIGHT, workH - 8));
  } catch {
    return BASE_WIN_HEIGHT;
  }
}

const isSmokeTest = process.argv.includes("--smoke-test");
const isNoHidSmoke = process.argv.includes("--no-hid-smoke");
const isSmokeModal = process.argv.includes("--smoke-modal");
const isSmokePosTl = process.argv.includes("--smoke-pos-tl");
const shotIdx = process.argv.indexOf("--smoke-shot");
const smokeShotPath = shotIdx !== -1 && process.argv[shotIdx + 1] ? process.argv[shotIdx + 1] : "";

let mainWindow = null;
let appTray = null;
let localServer = null;
let localBaseUrl = "";
const selectedHidIds = new Set();

function startStaticServer() {
  if (localServer && localBaseUrl) return Promise.resolve(localBaseUrl);
  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      try {
        const reqPath = decodeURIComponent((req.url || "/").split("?")[0]);
        let filePath;
        if (reqPath === "/" || reqPath === "/index.html") {
          filePath = path.join(PUBLIC_ROOT, "index.html");
        } else if (reqPath.startsWith("/src/")) {
          const candidate = path.resolve(SRC_ROOT, reqPath.slice(5));
          if (candidate.startsWith(SRC_ROOT + path.sep) || candidate === SRC_ROOT) {
            filePath = candidate;
          }
        } else {
          const rel = reqPath.replace(/^\/+/, "");
          const candidate = path.resolve(PUBLIC_ROOT, rel);
          if (candidate.startsWith(PUBLIC_ROOT + path.sep) || candidate === PUBLIC_ROOT) {
            filePath = candidate;
          }
        }

        if (!filePath || !fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
          res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
          res.end("Not Found");
          return;
        }

        const ext = path.extname(filePath).toLowerCase();
        res.writeHead(200, {
          "Content-Type": MIME_TYPES[ext] || "application/octet-stream",
          "Cross-Origin-Opener-Policy": "same-origin",
          "Cross-Origin-Embedder-Policy": "require-corp",
          "Cross-Origin-Resource-Policy": "same-origin",
          "Cache-Control": "no-store",
        });
        fs.createReadStream(filePath).pipe(res);
      } catch (err) {
        res.writeHead(500, { "Content-Type": "text/plain; charset=utf-8" });
        res.end(String(err));
      }
    });

    const preferredPort = 17856;
    const onListening = () => {
      const addr = server.address();
      localServer = server;
      localBaseUrl = `http://127.0.0.1:${addr.port}/index.html`;
      resolve(localBaseUrl);
    };
    server.once("error", (err) => {
      if (err && err.code === "EADDRINUSE") {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", onListening);
      } else {
        reject(err);
      }
    });
    server.listen(preferredPort, "127.0.0.1", onListening);
  });
}

function sendToRenderer(channel, payload) {
  if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.webContents.isDestroyed()) {
    mainWindow.webContents.send(channel, payload);
  }
}

function bringWindowToFront() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.setAlwaysOnTop(true, "screen-saver");
  mainWindow.show();
  mainWindow.moveTop();
  mainWindow.focus();
  setTimeout(() => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.setAlwaysOnTop(false);
    }
  }, 80);
}

function restoreFromTray() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  bringWindowToFront();
  sendToRenderer("window-visibility", { visible: true });
}

function hideToTray() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  sendToRenderer("window-visibility", { visible: false });
  mainWindow.hide();
}

function createSystemTray() {
  if (appTray || isSmokeTest) return;
  try {
    const iconCandidate = path.join(PUBLIC_ROOT, "assets", "puresync.ico");
    const img = fs.existsSync(iconCandidate)
      ? nativeImage.createFromPath(iconCandidate)
      : nativeImage.createEmpty();
    appTray = new Tray(img);
    appTray.setToolTip("PureSync: WLMouse Beast X V2");
    const menu = Menu.buildFromTemplate([
      {
        label: "Open PureSync",
        click: () => restoreFromTray(),
      },
      { type: "separator" },
      {
        label: "Quit PureSync",
        click: () => {
          app.isQuitting = true;
          app.quit();
        },
      },
    ]);
    appTray.setContextMenu(menu);
    appTray.on("click", () => restoreFromTray());
    appTray.on("double-click", () => restoreFromTray());
  } catch {
    appTray = null;
  }
}

function killCompetingUpdater() {
  if (process.platform !== "win32") return;
  exec("tasklist /FO CSV /NH", (err, stdout) => {
    if (err || !stdout) return;
    for (const line of stdout.split(/\r?\n/)) {
      const cols = line.split('","').map((s) => s.replace(/^"|"$/g, ""));
      if (cols[0] === "AutoUpdateFwFiles.exe" && /^\d+$/.test(cols[1])) {
        exec(`taskkill /PID ${cols[1]} /F`);
      }
    }
  });
}

function createWindow(startUrl) {
  const iconCandidate = path.join(PUBLIC_ROOT, "assets", "puresync.ico");
  const winHeight = getEffectiveWinHeight();
  mainWindow = new BrowserWindow({
    ...(isSmokePosTl ? { x: 24, y: 24 } : {}),
    width: COMPACT_WIDTH,
    height: winHeight,
    minWidth: COMPACT_WIDTH,
    maxWidth: COMPACT_WIDTH,
    minHeight: MIN_WIN_HEIGHT,
    resizable: false,
    maximizable: false,
    fullscreenable: false,
    show: false,
    frame: false,
    transparent: true,
    hasShadow: false,
    backgroundColor: "#00000000",
    ...(fs.existsSync(iconCandidate) ? { icon: iconCandidate } : {}),
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      backgroundThrottling: false,
      offscreen: false,
    },
  });

  mainWindow.setMenuBarVisibility(false);

  const session = mainWindow.webContents.session;
  session.setPermissionCheckHandler((_wc, permission, _origin, details) => {
    if (permission === "hid") {
      if (isNoHidSmoke) return false;
      const vid = details?.vendorId;
      if (typeof vid === "number" && vid !== ALLOWED_WLMOUSE_VID) return false;
    }
    return true;
  });
  session.setDevicePermissionHandler((details) => {
    if (details.deviceType !== "hid" || isNoHidSmoke) return false;
    return details.device?.vendorId === ALLOWED_WLMOUSE_VID;
  });

  session.on("select-hid-device", (event, details, callback) => {
    event.preventDefault();
    const safeList = (details.deviceList || []).filter(
      (d) => d && d.vendorId === ALLOWED_WLMOUSE_VID
    );
    if (safeList.length === 0) {
      callback("");
      return;
    }
    const scoreHidCollection = (d) => {
      let score = d.vendorId === ALLOWED_WLMOUSE_VID ? 20 : -1000;
      for (const col of d.collections || []) {
        const up = col.usagePage || 0;
        const hasFeat = Array.isArray(col.featureReports) && col.featureReports.length > 0;
        if (up === 0xffff && hasFeat) score += 100;
        else if (up >= 0xff00 && hasFeat) score += 80;
        else if (hasFeat) score += 40;
        else if (up >= 0xff00) score += 20;
        else if (up === 0x0001 || up === 0x000c) score -= 50;
      }
      return score;
    };

    const candidates = safeList.filter((d) => !selectedHidIds.has(d.deviceId));
    const pool = [...(candidates.length > 0 ? candidates : safeList)].sort(
      (a, b) => scoreHidCollection(b) - scoreHidCollection(a)
    );
    const preferred = pool[0];
    selectedHidIds.add(preferred.deviceId);
    callback(preferred.deviceId);
  });

  const consoleErrors = [];
  const loadFailures = [];
  if (isSmokeTest) {
    mainWindow.webContents.on("console-message", (_ev, details) => {
      if (details && details.level >= 3) consoleErrors.push(details.message);
    });
    mainWindow.webContents.on("did-fail-load", (_ev, code, desc, url) => {
      loadFailures.push(`${code}:${desc}:${url}`);
    });
    mainWindow.webContents.once("did-finish-load", () => {
      setTimeout(async () => {
        try {
          if (isSmokeModal) {
            await mainWindow.webContents.executeJavaScript(
              `document.querySelector("#btn-flash-puresync")?.click(); true;`
            );
            await new Promise((r) => setTimeout(r, 250));
          }
          if (smokeShotPath) {
            await mainWindow.webContents.executeJavaScript(
              `new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))`
            );
            const img = await mainWindow.webContents.capturePage();
            fs.mkdirSync(path.dirname(smokeShotPath), { recursive: true });
            fs.writeFileSync(smokeShotPath, img.toPNG());
          }
          const probe = await mainWindow.webContents.executeJavaScript(`(async () => {
            const devices = navigator.hid ? await navigator.hid.getDevices() : [];
            const psModeButtons = Array.from(document.querySelectorAll("#ps-mode-group .seg-btn")).map((b) => b.textContent.trim());
            const psRespButtons = Array.from(document.querySelectorAll("#ps-qdepth-group .seg-btn")).map((b) => b.textContent.trim());
            const psBdivButtons = Array.from(document.querySelectorAll("#ps-bdiv-group .seg-btn")).map((b) => b.textContent.trim());
            const psR4fButtons = Array.from(document.querySelectorAll("#ps-r4f-group .seg-btn")).map((b) => b.textContent.trim());
            const psDzButtons = Array.from(document.querySelectorAll("#ps-dz-group .seg-btn")).map((b) => b.textContent.trim());
            const mainPaneEl = document.querySelector(".main-pane");
            const paneOverflowY = mainPaneEl ? mainPaneEl.scrollHeight - mainPaneEl.clientHeight : 0;
            const scrollOverflowY = Math.max(document.documentElement.scrollHeight - window.innerHeight, paneOverflowY);

            window.__pureSyncSetHostVisible?.(false);
            const blankWhenHidden = document.documentElement.classList.contains("is-window-blank");
            const chassisDisplayWhenHidden = getComputedStyle(document.querySelector(".chassis")).display;
            window.__pureSyncSetHostVisible?.(true);
            await new Promise((r) => requestAnimationFrame(() => r()));
            const restoredVisible = !document.documentElement.classList.contains("is-window-blank");

            return {
              isSecureContext: window.isSecureContext,
              crossOriginIsolated: window.crossOriginIsolated === true,
              hasWebHid: !!navigator.hid,
              hasNativeBridge: !!window.pureSyncNative?.isElectron,
              hasUpdatesCard: !!document.getElementById("card-updates"),
              autoUpdateChecked: !!document.getElementById("chk-auto-update")?.checked,
              connText: document.querySelector("#conn-pill")?.textContent?.trim() || "",
              statusLine: document.querySelector("#status-line")?.textContent?.trim() || "",
              psModeButtons,
              psRespButtons,
              psBdivButtons,
              psR4fButtons,
              psDzButtons,
              blankWhenHidden,
              chassisDisplayWhenHidden,
              restoredVisible,
              hidDevicesCount: devices.length,
              scrollOverflowY,
            };
          })()`);
          console.log(
            "SMOKE_RESULT=" +
              JSON.stringify({
                ok: loadFailures.length === 0 && consoleErrors.length === 0 && probe.scrollOverflowY <= 0,
                probe,
                consoleErrors,
                loadFailures,
              })
          );
        } catch (err) {
          console.log("SMOKE_RESULT=" + JSON.stringify({ ok: false, error: String(err) }));
        } finally {
          app.isQuitting = true;
          app.exit(0);
        }
      }, 1500);
    });
  }

  mainWindow.once("ready-to-show", () => {
    if (!isSmokeTest) {
      bringWindowToFront();
    } else {
      mainWindow.showInactive();
    }
    sendToRenderer("window-visibility", { visible: true });
  });

  mainWindow.on("minimize", () => {
    sendToRenderer("window-visibility", { visible: false });
  });
  mainWindow.on("restore", () => {
    sendToRenderer("window-visibility", { visible: true });
  });
  mainWindow.on("show", () => {
    sendToRenderer("window-visibility", { visible: true });
  });
  mainWindow.on("hide", () => {
    sendToRenderer("window-visibility", { visible: false });
  });
  mainWindow.on("focus", () => {
    sendToRenderer("window-focus", { focused: true });
  });
  mainWindow.on("blur", () => {
    sendToRenderer("window-focus", { focused: false });
  });

  mainWindow.on("close", (ev) => {
    if (!app.isQuitting && !isSmokeTest && appTray) {
      ev.preventDefault();
      hideToTray();
    }
  });

  mainWindow.on("closed", () => {
    mainWindow = null;
  });

  mainWindow.loadURL(startUrl);
}

app.setAppUserModelId("com.puresync.beastxv2");

const gotLock = isSmokeTest ? true : app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on("second-instance", () => {
    restoreFromTray();
  });

  app.whenReady().then(async () => {
    if (!isSmokeTest) {
      killCompetingUpdater();
      createSystemTray();
    }

    ipcMain.handle("puresync:get-app-info", () => ({
      isElectron: true,
      version: app.getVersion(),
      repoOwner: GITHUB_OWNER,
      repoName: GITHUB_REPO,
      repoUrl: GITHUB_REPO_URL,
      releasesUrl: GITHUB_RELEASES_URL,
      isSmokeTest: Boolean(isSmokeTest || isNoHidSmoke),
    }));

    ipcMain.handle("puresync:open-github", async (_ev, targetUrl = "") => {
      try {
        const raw = String(targetUrl || "").trim();
        const allowed =
          raw && (raw === GITHUB_REPO_URL || raw.startsWith(`${GITHUB_REPO_URL}/`))
            ? raw
            : GITHUB_REPO_URL;
        await shell.openExternal(allowed);
        return { ok: true, url: allowed };
      } catch (err) {
        return { ok: false, error: err?.message || "Failed to open browser" };
      }
    });

    ipcMain.handle("puresync:check-update", async () => {
      const currentVersion = String(app.getVersion() || "1.0.0").replace(/^v/i, "");
      const ua = `PureSync/${currentVersion} (+${GITHUB_REPO_URL})`;
      const latestUrl = `https://api.github.com/repos/${GITHUB_OWNER}/${GITHUB_REPO}/releases/latest`;
      const res = await fetchGithubJson(latestUrl, ua, 6500);

      if (res.statusCode === 200 && res.json && res.json.tag_name) {
        const latestVersion = String(res.json.tag_name).replace(/^v/i, "");
        const updateAvailable = compareSemver(latestVersion, currentVersion) > 0;
        const rawUrl = String(res.json.html_url || "");
        const releaseUrl = rawUrl.startsWith(`${GITHUB_REPO_URL}/`) ? rawUrl : GITHUB_RELEASES_URL;
        return {
          ok: true,
          status: updateAvailable ? "update-available" : "up-to-date",
          currentVersion,
          latestVersion,
          updateAvailable,
          releaseName: String(res.json.name || res.json.tag_name || ""),
          releaseUrl,
        };
      }

      if (res.statusCode === 404) {
        const tagsRes = await fetchGithubJson(
          `https://api.github.com/repos/${GITHUB_OWNER}/${GITHUB_REPO}/tags?per_page=1`,
          ua,
          5000
        );
        if (tagsRes.statusCode === 200 && Array.isArray(tagsRes.json) && tagsRes.json[0]?.name) {
          const latestVersion = String(tagsRes.json[0].name).replace(/^v/i, "");
          const updateAvailable = compareSemver(latestVersion, currentVersion) > 0;
          return {
            ok: true,
            status: updateAvailable ? "update-available" : "up-to-date",
            currentVersion,
            latestVersion,
            updateAvailable,
            releaseName: String(tagsRes.json[0].name),
            releaseUrl: GITHUB_RELEASES_URL,
          };
        }
        return {
          ok: true,
          status: "up-to-date",
          currentVersion,
          latestVersion: currentVersion,
          updateAvailable: false,
          releaseUrl: GITHUB_RELEASES_URL,
        };
      }

      return {
        ok: false,
        status: res.statusCode === 403 ? "rate-limited" : "offline",
        currentVersion,
        latestVersion: "",
        updateAvailable: false,
        releaseUrl: GITHUB_RELEASES_URL,
        error: res.error || (res.statusCode ? `HTTP ${res.statusCode}` : "Network error"),
      };
    });

    ipcMain.handle("puresync:authorize-hid", async () => {
      if (!mainWindow || mainWindow.isDestroyed()) return false;
      try {
        await mainWindow.webContents.executeJavaScript(
          `(async () => {
            if (!navigator.hid) return;
            for (const pid of [0xa857, 0xa856, 0xb857, 0xb856]) {
              for (let i = 0; i < 3; i++) {
                try {
                  const res = await navigator.hid.requestDevice({ filters: [{ vendorId: 0x36a7, productId: pid }] });
                  if (!res || res.length === 0) break;
                } catch {
                  break;
                }
              }
            }
          })()`,
          true
        );
        return true;
      } catch {
        return false;
      }
    });

    ipcMain.handle("puresync:load-prefs", () => {
      try {
        const fp = path.join(app.getPath("userData"), "puresync-prefs.json");
        if (!fs.existsSync(fp)) return null;
        const parsed = JSON.parse(fs.readFileSync(fp, "utf-8"));
        return parsed && typeof parsed === "object" ? parsed : null;
      } catch {
        return null;
      }
    });

    ipcMain.handle("puresync:save-prefs", (_ev, prefs) => {
      try {
        if (!prefs || typeof prefs !== "object") return false;
        const dir = app.getPath("userData");
        fs.mkdirSync(dir, { recursive: true });
        const fp = path.join(dir, "puresync-prefs.json");
        const tmp = `${fp}.tmp`;
        fs.writeFileSync(tmp, JSON.stringify(prefs, null, 2), "utf-8");
        try {
          fs.renameSync(tmp, fp);
        } catch {
          fs.writeFileSync(fp, JSON.stringify(prefs, null, 2), "utf-8");
          fs.rmSync(tmp, { force: true });
        }
        return true;
      } catch {
        return false;
      }
    });

    ipcMain.on("puresync:win-minimize", () => {
      if (mainWindow && !mainWindow.isDestroyed()) mainWindow.minimize();
    });

    ipcMain.on("puresync:win-close", () => {
      if (isSmokeTest || !appTray) {
        app.isQuitting = true;
        app.quit();
      } else {
        hideToTray();
      }
    });

    powerMonitor.on("resume", () => {
      sendToRenderer("power-resume", { ts: Date.now() });
    });

    const startUrl = await startStaticServer();
    createWindow(startUrl);
  });

  app.on("will-quit", () => {
    if (appTray) {
      try {
        appTray.destroy();
      } catch {
        // ignore
      }
      appTray = null;
    }
    if (localServer) {
      try {
        localServer.close();
      } catch {
        // ignore
      }
      localServer = null;
    }
  });

  app.on("window-all-closed", () => {
    if (app.isQuitting || isSmokeTest || !appTray) {
      app.quit();
    }
  });
}
