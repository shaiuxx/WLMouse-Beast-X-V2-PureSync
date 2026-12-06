/**
 * Packages the standalone single-file Windows x64 executable (`dist/PureSync.exe`).
 */

import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

process.noAsar = true;

const appRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const cscPath = "C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe";
const stubCsPath = path.join(appRoot, "scripts", "LauncherStub.cs");
const iconPath = path.join(appRoot, "public", "assets", "puresync.ico");

const modulesRoot = process.env.PURESYNC_MODULES_DIR
  ? path.resolve(process.env.PURESYNC_MODULES_DIR)
  : path.join(appRoot, "node_modules");

const electronPkg = JSON.parse(fs.readFileSync(path.join(modulesRoot, "electron", "package.json"), "utf-8"));
const electronVersion = electronPkg.version;
const packagerUrl = pathToFileURL(path.join(modulesRoot, "@electron", "packager", "dist", "index.js")).href;
const { packager } = await import(packagerUrl);

function stageSource() {
  const stageDir = fs.mkdtempSync(path.join(os.tmpdir(), "puresync-stage-"));
  for (const sub of ["package.json", "electron", "public", "src"]) {
    fs.cpSync(path.join(appRoot, sub), path.join(stageDir, sub), { recursive: true });
  }
  return stageDir;
}

function pruneElectronRuntimeBloat(unpackedDir) {
  const localesDir = path.join(unpackedDir, "locales");
  if (fs.existsSync(localesDir)) {
    for (const entry of fs.readdirSync(localesDir)) {
      if (entry.toLowerCase() !== "en-us.pak") {
        fs.rmSync(path.join(localesDir, entry), { force: true });
      }
    }
  }
  fs.rmSync(path.join(unpackedDir, "LICENSES.chromium.html"), { force: true });
}

function createPayloadZipAndHash(unpackedDir, zipPath) {
  const pyCode = [
    "import os, sys, zipfile",
    "src, dst = sys.argv[1], sys.argv[2]",
    "with zipfile.ZipFile(dst, 'w', compression=zipfile.ZIP_DEFLATED, compresslevel=6) as zf:",
    "    for root, dirs, files in os.walk(src):",
    "        dirs.sort()",
    "        files.sort()",
    "        for f in files:",
    "            full = os.path.join(root, f)",
    "            rel = os.path.relpath(full, src).replace('\\\\', '/')",
    "            zf.write(full, rel)",
  ].join("\n");

  execFileSync("python", ["-c", pyCode, unpackedDir, zipPath], { stdio: "inherit" });

  const hash = crypto.createHash("sha256");
  const fd = fs.openSync(zipPath, "r");
  const buf = Buffer.allocUnsafe(1024 * 1024);
  try {
    let bytesRead = 0;
    while ((bytesRead = fs.readSync(fd, buf, 0, buf.length, null)) > 0) {
      hash.update(buf.subarray(0, bytesRead));
    }
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest("hex").slice(0, 16);
}

function buildSingleFileExe({ name, slug, description, unpackedDir, outExePath }) {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), `puresync-sfx-${slug}-`));
  try {
    const zipPath = path.join(workDir, "payload.zip");
    const buildHash = createPayloadZipAndHash(unpackedDir, zipPath);

    const metaCsPath = path.join(workDir, "AssemblyMeta.cs");
    const stubExePath = path.join(workDir, "stub.exe");
    const csEsc = (s) => String(s).replace(/\\/g, "\\\\").replace(/"/g, '\\"');
    fs.writeFileSync(
      metaCsPath,
      [
        "using System.Reflection;",
        `[assembly: AssemblyTitle("${csEsc(name)}")]`,
        `[assembly: AssemblyDescription("${csEsc(description)}")]`,
        `[assembly: AssemblyProduct("${csEsc(name)}")]`,
      ].join("\n") + "\n",
      "utf-8"
    );

    execFileSync(
      cscPath,
      [
        "/nologo",
        "/target:winexe",
        "/platform:x64",
        "/optimize+",
        "/warnaserror+",
        "/r:System.dll",
        "/r:System.Core.dll",
        "/r:System.Drawing.dll",
        "/r:System.Windows.Forms.dll",
        "/r:System.IO.Compression.dll",
        `/win32icon:${iconPath}`,
        `/out:${stubExePath}`,
        stubCsPath,
        metaCsPath,
      ],
      { stdio: "inherit" }
    );

    const stubBytes = fs.readFileSync(stubExePath);
    const zipStat = fs.statSync(zipPath);
    const zipOffset = BigInt(stubBytes.length);
    const zipLength = BigInt(zipStat.size);

    const footer = Buffer.alloc(64, 0);
    footer.write("PSYNCSFX", 0, 8, "ascii");
    footer.writeBigInt64LE(zipOffset, 8);
    footer.writeBigInt64LE(zipLength, 16);
    footer.write(buildHash.padEnd(16, " "), 24, 16, "ascii");
    footer.write(slug.slice(0, 24), 40, "utf-8");

    fs.mkdirSync(path.dirname(outExePath), { recursive: true });
    const outFd = fs.openSync(outExePath, "w");
    const zipFd = fs.openSync(zipPath, "r");
    const copyBuf = Buffer.allocUnsafe(4 * 1024 * 1024);
    try {
      fs.writeSync(outFd, stubBytes);
      let n = 0;
      while ((n = fs.readSync(zipFd, copyBuf, 0, copyBuf.length, null)) > 0) {
        fs.writeSync(outFd, copyBuf.subarray(0, n));
      }
      fs.writeSync(outFd, footer);
    } finally {
      fs.closeSync(zipFd);
      fs.closeSync(outFd);
    }
    return { outExePath, sizeBytes: fs.statSync(outExePath).size, buildHash };
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
}

async function main() {
  const name = "PureSync";
  const slug = "puresync";
  const description = "PureSync — Precision Pipeline & Firmware Flasher for WLMouse Beast X V2";
  const distDir = path.join(appRoot, "dist");
  const stageDir = stageSource();
  const packTmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), `puresync-pack-${slug}-`));
  try {
    const outPaths = await packager({
      dir: stageDir,
      name,
      platform: "win32",
      arch: "x64",
      electronVersion,
      out: packTmpRoot,
      overwrite: true,
      asar: true,
      prune: false,
      icon: iconPath,
      win32metadata: {
        CompanyName: "PureSync",
        FileDescription: description,
        ProductName: name,
        OriginalFilename: `${name}.exe`,
      },
    });
    pruneElectronRuntimeBloat(outPaths[0]);
    const res = buildSingleFileExe({
      name,
      slug,
      description,
      unpackedDir: outPaths[0],
      outExePath: path.join(distDir, `${name}.exe`),
    });
    console.log("BUILT_EXE=" + JSON.stringify(res, null, 2));
  } finally {
    fs.rmSync(stageDir, { recursive: true, force: true });
    fs.rmSync(packTmpRoot, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
