#!/usr/bin/env node
/**
 * Package a pure-WASM build of the extension — Smart Archiver
 *
 * Produces smart-archiver-<version>-wasm.vsix containing only the WASM
 * engines (js7z 7-Zip): no native .node binaries, no 7zz executables, no
 * rar-rs CLI. The extension already falls back to these engines for
 * extraction when the native binaries are absent; RAR creation itself needs
 * the CLI and is unavailable in this build.
 *
 *   node scripts/package-wasm.mjs
 *
 * Generates a wasm-only .vscodeignore for the packaging run: the blanket
 * 7zip-zstd-native package re-include is dropped so no native 7zz ships, and
 * the vendor CLI tree is excluded wholesale (ignore rules cannot be undone by
 * a later exclusion — the re-include always wins). The original ignore list
 * is restored afterwards.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const ignorePath = path.join(root, ".vscodeignore");
const backupPath = path.join(os.tmpdir(), `vscodeignore-bak-${process.pid}`);
const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));

function buildWasmIgnore(original) {
  // The blanket package re-include would override any later exclusion, so it
  // is dropped for the wasm-only build; the 7zip-zstd-wasm re-include stays.
  const lines = original
    .split("\n")
    .filter((l) => l.trim() !== "!node_modules/7zip-zstd-native/**");

  return (
    lines.join("\n") +
    "\n" +
    [
      "# ── pure-WASM package: drop native binaries (engines fall back to WASM) ──",
      "vendor/rar5/**",
      "",
    ].join("\n")
  );
}

fs.copyFileSync(ignorePath, backupPath);
try {
  fs.writeFileSync(ignorePath, buildWasmIgnore(fs.readFileSync(ignorePath, "utf8")));
  const out = path.join(root, `smart-archiver-${pkg.version}-wasm.vsix`);
  execFileSync("npx", ["vsce", "package", "-o", out], { cwd: root, stdio: "inherit" });
  console.log(`pure-WASM package: ${out}`);
} finally {
  fs.copyFileSync(backupPath, ignorePath);
  fs.rmSync(backupPath, { force: true });
}
