#!/usr/bin/env node
/**
 * Verify the packaged VSIX artifacts — Smart Archiver
 *
 * The release pipeline builds one universal VSIX (GitHub Release asset) and
 * one VSIX per VS Code target (what the Marketplace / Open VSX publish jobs
 * upload). A mis-generated `.vscodeignore` allowlist or a missed target flag
 * would otherwise only show up after publication — where a platform-specific
 * version cannot be overwritten. This script checks the built files before
 * anything is published:
 *
 *   - every target VSIX exists, carries its `TargetPlatform` in the VSIX
 *     manifest, contains only its own 7zz + rar-rs CLI binaries and keeps the
 *     WASM fallback / extension entry point;
 *   - the universal VSIX still carries every target's natives;
 *   - each target package is meaningfully smaller than the universal one;
 *   - `.vscodeignore` was restored after the per-target loop.
 *
 *   node scripts/verify-targets.mjs
 *
 * Pure Node (zlib only) so it runs on CI without an unzip binary.
 */
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath, pathToFileURL } from "node:url";
import { RAR5_TRIPLES, TARGETS, TARGET_NAMES } from "./package-target.mjs";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
const ignorePath = path.join(root, ".vscodeignore");

const EOCD_SIG = 0x06054b50;
const CDH_SIG = 0x02014b50;
const LFH_SIG = 0x04034b50;

function findEocd(buf, file) {
  const min = Math.max(0, buf.length - 22 - 0xffff);
  for (let i = buf.length - 22; i >= min; i--) {
    if (buf.readUInt32LE(i) === EOCD_SIG) return i;
  }
  throw new Error(`${file}: not a zip archive (no end-of-central-directory record)`);
}

/** Parse the zip central directory: name → { method, compressedSize, offset }. */
export function readZipDirectory(file) {
  const buf = fs.readFileSync(file);
  const eocd = findEocd(buf, file);
  const count = buf.readUInt16LE(eocd + 10);
  const cdOffset = buf.readUInt32LE(eocd + 16);
  const entries = new Map();
  let p = cdOffset;
  for (let i = 0; i < count; i++) {
    if (buf.readUInt32LE(p) !== CDH_SIG) {
      throw new Error(`${file}: corrupt central directory at entry ${i}`);
    }
    const method = buf.readUInt16LE(p + 10);
    const compressedSize = buf.readUInt32LE(p + 20);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const offset = buf.readUInt32LE(p + 42);
    const name = buf.toString("utf8", p + 46, p + 46 + nameLen);
    entries.set(name, { method, compressedSize, offset });
    p += 46 + nameLen + extraLen + commentLen;
  }
  return { buf, entries };
}

export function readZipEntryText(zip, name) {
  const meta = zip.entries.get(name);
  if (!meta) throw new Error(`missing zip entry: ${name}`);
  const { buf } = zip;
  if (buf.readUInt32LE(meta.offset) !== LFH_SIG) {
    throw new Error(`corrupt local header for ${name}`);
  }
  const nameLen = buf.readUInt16LE(meta.offset + 26);
  const extraLen = buf.readUInt16LE(meta.offset + 28);
  const start = meta.offset + 30 + nameLen + extraLen;
  const raw = buf.subarray(start, start + meta.compressedSize);
  if (meta.method === 0) return raw.toString("utf8");
  if (meta.method === 8) return zlib.inflateRawSync(raw).toString("utf8");
  throw new Error(`${name}: unsupported zip compression method ${meta.method}`);
}

const sevenZipBinary = (dir) =>
  `extension/node_modules/7zip-zstd-native/bin/${dir}/7zz${dir.startsWith("win32-") ? ".exe" : ""}`;
const rarBinary = (triple) =>
  `extension/vendor/rar5/${triple}/rar${triple.startsWith("win32-") ? ".exe" : ""}`;

function assert(cond, message, errors) {
  if (!cond) errors.push(message);
}

function expectedSevenZipDirs() {
  return [...new Set(TARGET_NAMES.map((t) => TARGETS[t].sevenZip).filter(Boolean))].sort();
}

function inspectVsix(file) {
  const size = fs.statSync(file).size;
  const zip = readZipDirectory(file);
  const names = [...zip.entries.keys()];
  const sevenZipDirs = [
    ...new Set(
      names
        .map((n) => n.match(/^extension\/node_modules\/7zip-zstd-native\/bin\/([^/]+)\//))
        .filter(Boolean)
        .map((m) => m[1]),
    ),
  ].sort();
  const rarTriples = [
    ...new Set(
      names
        .map((n) => n.match(/^extension\/vendor\/rar5\/([^/]+)\//))
        .filter(Boolean)
        .map((m) => m[1])
        .filter((d) => RAR5_TRIPLES.includes(d)),
    ),
  ].sort();
  return { size, zip, names, sevenZipDirs, rarTriples };
}

function checkCommon(vsix, label, errors) {
  const { names } = vsix;
  const has = (entry) => names.includes(entry);
  for (const required of [
    "extension/package.json",
    "extension/out/extension.js",
    "extension/node_modules/7zip-zstd-wasm/7zz.cjs",
    "extension/node_modules/7zip-zstd-wasm/7zz.wasm",
    "extension/vendor/rar5/LICENSE",
    "extension/vendor/rar5/NOTICE",
  ]) {
    assert(has(required), `${label}: missing ${required}`, errors);
  }
  assert(
    !names.some((n) => /(^|\/)unrar(\.exe)?$/.test(n)),
    `${label}: unrar must not be packaged (7zz extracts RAR)`,
    errors,
  );
  assert(
    names.some((n) => n === "extension/node_modules/@vscode/codicons/dist/codicon.css"),
    `${label}: missing codicon.css`,
    errors,
  );
}

function checkTarget(name, target, universal, errors) {
  const file = path.join(root, `smart-archiver-${pkg.version}-${name}.vsix`);
  if (!fs.existsSync(file)) {
    errors.push(`${name}: missing ${path.basename(file)}`);
    return null;
  }
  const vsix = inspectVsix(file);
  checkCommon(vsix, name, errors);

  const manifest = readZipEntryText(vsix.zip, "extension.vsixmanifest");
  assert(
    manifest.includes(`TargetPlatform="${name}"`),
    `${name}: extension.vsixmanifest does not declare TargetPlatform="${name}"`,
    errors,
  );

  const allowedSevenZip = target.sevenZip ? [target.sevenZip] : [];
  const allowedRar5 = [...target.rar5].sort();
  assert(
    vsix.sevenZipDirs.join(",") === allowedSevenZip.join(","),
    `${name}: 7zz dirs [${vsix.sevenZipDirs.join(", ")}] != [${allowedSevenZip.join(", ")}]`,
    errors,
  );
  assert(
    vsix.rarTriples.join(",") === allowedRar5.join(","),
    `${name}: rar5 triples [${vsix.rarTriples.join(", ")}] != [${allowedRar5.join(", ")}]`,
    errors,
  );
  for (const dir of allowedSevenZip) {
    assert(
      vsix.names.includes(sevenZipBinary(dir)),
      `${name}: missing ${sevenZipBinary(dir)}`,
      errors,
    );
  }
  for (const triple of allowedRar5) {
    assert(vsix.names.includes(rarBinary(triple)), `${name}: missing ${rarBinary(triple)}`, errors);
  }

  const minBytes = 1024 * 1024;
  assert(vsix.size > minBytes, `${name}: implausibly small (${vsix.size} bytes)`, errors);
  if (universal) {
    assert(
      vsix.size <= universal.size * 0.5,
      `${name}: ${(vsix.size / 1048576).toFixed(1)} MB is not meaningfully smaller than universal ` +
        `${(universal.size / 1048576).toFixed(1)} MB`,
      errors,
    );
  }
  return vsix;
}

function checkUniversal(errors) {
  const file = path.join(root, `smart-archiver-${pkg.version}-native.vsix`);
  if (!fs.existsSync(file)) {
    errors.push(`universal: missing ${path.basename(file)}`);
    return null;
  }
  const vsix = inspectVsix(file);
  checkCommon(vsix, "universal", errors);
  const manifest = readZipEntryText(vsix.zip, "extension.vsixmanifest");
  assert(
    !manifest.includes('TargetPlatform="'),
    "universal: extension.vsixmanifest unexpectedly declares a TargetPlatform",
    errors,
  );
  const dirs = expectedSevenZipDirs();
  assert(
    vsix.sevenZipDirs.join(",") === dirs.join(","),
    `universal: 7zz dirs [${vsix.sevenZipDirs.join(", ")}] != [${dirs.join(", ")}]`,
    errors,
  );
  assert(
    vsix.rarTriples.join(",") === [...RAR5_TRIPLES].sort().join(","),
    `universal: rar5 triples [${vsix.rarTriples.join(", ")}] != [${[...RAR5_TRIPLES].sort().join(", ")}]`,
    errors,
  );
  for (const dir of dirs) {
    assert(
      vsix.names.includes(sevenZipBinary(dir)),
      `universal: missing ${sevenZipBinary(dir)}`,
      errors,
    );
  }
  for (const triple of RAR5_TRIPLES) {
    assert(
      vsix.names.includes(rarBinary(triple)),
      `universal: missing ${rarBinary(triple)}`,
      errors,
    );
  }
  return vsix;
}

function verify(ignoreText) {
  const errors = [];
  assert(
    !ignoreText.includes("# ── per-target build:"),
    ".vscodeignore: per-target block was not restored after packaging",
    errors,
  );
  assert(
    ignoreText.includes("!node_modules/7zip-zstd-native/**"),
    ".vscodeignore: universal blanket re-include was not restored",
    errors,
  );

  const universal = checkUniversal(errors);
  const rows = [];
  for (const name of TARGET_NAMES) {
    const target = TARGETS[name];
    const vsix = checkTarget(name, target, universal, errors);
    if (vsix) rows.push([name, vsix.size]);
  }
  return { errors, universal, rows };
}

function main() {
  const ignoreText = fs.readFileSync(ignorePath, "utf8");
  const { errors, universal, rows } = verify(ignoreText);
  const mb = (n) => `${(n / 1048576).toFixed(1)} MB`;
  if (universal) console.log(`universal        ${mb(universal.size).padStart(8)}`);
  for (const [name, size] of rows) console.log(`${name.padEnd(16)} ${mb(size).padStart(8)}`);
  if (errors.length > 0) {
    console.error("\nVSIX verification failed:");
    for (const e of errors) console.error(`  - ${e}`);
    process.exit(1);
  }
  console.log(`\nverified ${rows.length} target package(s) + universal package`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
