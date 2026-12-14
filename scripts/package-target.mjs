#!/usr/bin/env node
/**
 * Package per-target (platform-arch) builds — Smart Archiver
 *
 * The universal package ships every platform's binaries: the 7-Zip ZS native
 * package is ~19 MB (6 native 7zz), the rar-rs CLI adds two binaries per
 * platform (~4 MB each) and every `.node` snappy binding weighs ~1 MB, so the
 * single .vsix is large and each user pays for platforms they never run.
 * This script emits one .vsix per VS Code target instead, letting the
 * Marketplace serve the matching build.
 *
 *   node scripts/package-target.mjs                     # every target
 *   node scripts/package-target.mjs win32-x64 linux-x64 # just these
 *
 * Each package keeps the WASI/WASM fallbacks (7zip-zstd-wasm, snappy's
 * *.wasi + .wasm) — the runtime falls back to them when the native binary
 * fails to load, so a target build is a payload trim, not a behaviour change.
 * Only the per-platform native files differ. The rar-rs CLI has no WASM
 * fallback any more: darwin-x64 has no upstream CLI asset, so RAR creation is
 * simply unavailable there (extraction still uses 7-Zip).
 *
 * All six desktop targets have a native 7zz now — 7zip-zstd-native ships an
 * Intel macOS build too.
 *
 * Implementation note: `.vscodeignore` cannot narrow the blanket
 * `!node_modules/snappy/**` / `!node_modules/7zip-zstd-native/**` re-includes
 * — vsce applies re-includes last, so a later exclusion for an unwanted file
 * is silently ignored (verified by packaging with such an exclusion in place:
 * all 9 bindings still shipped). Both allowlists are therefore *generated*
 * from the installed package tree with only the unwanted platform files
 * filtered, so a dependency bump that adds a file cannot break
 * `require("snappy")` the way the hand-written list did in 2.6.3. The vendor
 * CLI tree is plain (not re-included), so per-target exclusions work.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { binAllowlist, bindingAllowlist } from "./lib/package-files.mjs";
import { TARGET_ASSETS } from "./install-rar5-platforms.mjs";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const ignorePath = path.join(root, ".vscodeignore");
const backupPath = path.join(os.tmpdir(), `vscodeignore-bak-targets-${process.pid}`);
const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
const sevenZipDir = path.join(root, "node_modules", "7zip-zstd-native");
const snappyDir = path.join(root, "node_modules", "snappy");

/**
 * Native files per VS Code target. `sevenZip` is the
 * `node_modules/7zip-zstd-native/bin/<dir>/` directory to keep (`null` = no
 * native 7zz for this target); `rar5` and `snappy` list the CLI/binding
 * triples that may be kept.
 *
 * Linux keeps both the gnu and the musl binding: VS Code has one linux-x64
 * target and Alpine hosts install that same package. The rar-rs CLI uses the
 * static musl build on every Linux target (it runs on glibc hosts too);
 * linux-arm64 only exists as musl upstream.
 */
const TARGETS = {
  "win32-x64": {
    sevenZip: "win32-x64",
    rar5: ["win32-x64-msvc"],
    snappy: ["win32-x64-msvc"],
  },
  "win32-arm64": {
    sevenZip: "win32-arm64",
    rar5: ["win32-arm64-msvc"],
    snappy: ["win32-arm64-msvc"],
  },
  "linux-x64": {
    sevenZip: "linux-x64",
    rar5: ["linux-x64-gnu", "linux-x64-musl"],
    snappy: ["linux-x64-gnu", "linux-x64-musl"],
  },
  "linux-arm64": {
    sevenZip: "linux-arm64",
    rar5: ["linux-arm64-gnu", "linux-arm64-musl"],
    snappy: ["linux-arm64-gnu", "linux-arm64-musl"],
  },
  "darwin-arm64": {
    sevenZip: "darwin-arm64",
    rar5: ["darwin-arm64"],
    snappy: ["darwin-arm64"],
  },
  "darwin-x64": {
    // 7zip-zstd-native ships a native Intel 7zz; rar-rs publishes no
    // darwin-x64 CLI, so RAR creation is unavailable on Intel macOS.
    sevenZip: "darwin-x64",
    rar5: [],
    snappy: [],
  },
};

const RAR5_TRIPLES = Object.keys(TARGET_ASSETS).filter((t) => TARGET_ASSETS[t]);

function buildTargetIgnore(original, target) {
  const lines = original
    .split("\n")
    // Superseded by the generated allowlists below.
    .filter((l) => l.trim() !== "!node_modules/snappy/**")
    .filter((l) => l.trim() !== "!node_modules/7zip-zstd-native/**")
    .filter((l) => l.trim() !== "node_modules/snappy/snappy.win32-ia32-msvc.node");

  const droppedRar5 = RAR5_TRIPLES.filter((t) => !target.rar5.includes(t)).map(
    (t) => `vendor/rar5/${t}/**`,
  );

  return (
    lines.join("\n") +
    "\n" +
    [
      "",
      `# ── per-target build: ${targetLabel(target)} ──`,
      ...binAllowlist(sevenZipDir, target.sevenZip ? [target.sevenZip] : []),
      "",
      ...droppedRar5,
      "",
    ].join("\n") +
    "\n" +
    bindingAllowlist(snappyDir, /^snappy\./, target.snappy).join("\n") +
    "\n"
  );
}

function targetLabel(target) {
  return target.sevenZip ? `${target.sevenZip} 7zz` : "WASM-only (no native 7zz)";
}

const requested = process.argv.slice(2);
const unknown = requested.filter((t) => !(t in TARGETS));
if (unknown.length > 0) {
  console.error(`unknown target(s): ${unknown.join(", ")}`);
  console.error(`known: ${Object.keys(TARGETS).join(", ")}`);
  process.exit(1);
}
const targets = requested.length > 0 ? requested : Object.keys(TARGETS);

// `npm run package:targets` starts with `npm ci`, which wipes the staged
// snappy prebuilds and rar-rs CLI out of the tree. vsce's vscode:prepublish
// hook re-stages them, but only *after* this script has generated the
// allowlists from the tree — the first target then shipped no native snappy
// binding (observed while verifying 2.8.1: win32-x64 16 files, no .node) and
// no vendor CLI. Stage up front so both allowlists describe the tree that is
// actually packaged. Idempotent, and a no-op without network when everything
// is already there.
for (const installer of ["install-snappy-platforms.mjs", "install-rar5-platforms.mjs"]) {
  execFileSync(process.execPath, [path.join(root, "scripts", installer)], {
    stdio: "inherit",
  });
}

const original = fs.readFileSync(ignorePath, "utf8");
fs.copyFileSync(ignorePath, backupPath);
const produced = [];
try {
  for (const name of targets) {
    const target = TARGETS[name];
    fs.writeFileSync(ignorePath, buildTargetIgnore(original, target));
    const out = path.join(root, `smart-archiver-${pkg.version}-${name}.vsix`);
    console.log(`\n▶ ${name} — ${targetLabel(target)}`);
    execFileSync("npx", ["vsce", "package", "--target", name, "-o", out], {
      cwd: root,
      stdio: "inherit",
    });
    produced.push([name, out, fs.statSync(out).size]);
  }
} finally {
  fs.copyFileSync(backupPath, ignorePath);
  fs.rmSync(backupPath, { force: true });
}

const mb = (n) => `${(n / 1024 / 1024).toFixed(1)} MB`;
console.log("\nper-target packages:");
for (const [name, out, size] of produced)
  console.log(`  ${name.padEnd(14)} ${mb(size).padStart(8)}  ${path.basename(out)}`);
