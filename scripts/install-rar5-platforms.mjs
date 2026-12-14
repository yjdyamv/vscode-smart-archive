#!/usr/bin/env node
/**
 * Stage the rar-rs CLI (`rar` + `unrar`) for every desktop platform.
 *
 * The extension creates RAR archives through the native rar-rs command line,
 * which implements WinRAR's switches (`a`, `x`, `lt`, `d`, `r`, `rc` plus
 * `-m`/`-p`/`-v`/`-rr`/`-rv`/`-md`/`-s`/`-qo`/`-htb`/`-mt`/`-ts`...). Each
 * platform's tarball is downloaded from the rar-rs GitHub release, verified
 * against a pinned SHA-256, and unpacked to:
 *
 *   vendor/rar5/<triple>/rar(.exe)
 *   vendor/rar5/<triple>/unrar(.exe)
 *
 * `rar-sfx` is deliberately dropped: this extension does not build SFX
 * archives. The release's LICENSE/NOTICE are staged once at vendor/rar5/.
 * `unrar` is staged locally for the test suite, but the packaged VSIX keeps
 * only `rar` (7zz already extracts RAR; the runtime never spawns unrar).
 *
 *   node scripts/install-rar5-platforms.mjs
 *   SA_RAR5_TARGETS=linux-x64-musl node scripts/install-rar5-platforms.mjs
 *   SA_FORCE_DOWNLOAD=1 node scripts/install-rar5-platforms.mjs
 *
 * Release-asset names do not cover every VS Code target: Linux always uses
 * the static musl build (it also runs on glibc hosts, avoiding glibc-version
 * skew), and rar-rs has no darwin-x64 CLI. Both linux-x64 triples therefore
 * take the musl asset, linux-arm64 uses musl only, and darwin-x64 is skipped
 * — RAR creation is unavailable there (extraction still goes through 7-Zip).
 *
 * To regenerate hashes after a version bump:
 *   SA_HASH_BOOTSTRAP=1 node scripts/install-rar5-platforms.mjs
 */
import { pathToFileURL } from "node:url";
import zlib from "node:zlib";
import fs from "node:fs";
import path from "node:path";
import { httpGet } from "./lib/http.mjs";
import { extractFileFromTgz } from "./lib/archive.mjs";
import { downloadWithCache, countStatuses } from "./lib/download.mjs";
import { persistBootstrapHash } from "./lib/hash-pins.mjs";
import { writeFileAtomic } from "./lib/fs.mjs";
import { RAR5_REPO, RAR5_VERSION } from "./lib/releases.mjs";

/** VS Code target triple → rar-rs release asset triple (`null` = no asset). */
export const TARGET_ASSETS = {
  "win32-x64-msvc": "win32-x64-msvc",
  "win32-arm64-msvc": "win32-arm64-msvc",
  // Linux always uses the static musl build — it runs on glibc hosts too and
  // avoids the glibc-version skew of the gnu artifact. rar-rs publishes no
  // linux-arm64-gnu CLI, so arm64 uses the musl binary as well.
  "linux-x64-musl": "linux-x64-musl",
  "linux-arm64-musl": "linux-arm64-musl",
  "darwin-arm64": "darwin-arm64",
  "darwin-x64": null,
};

/** rar-rs release triples that actually have a CLI tarball. */
export const ASSET_TRIPLES = [...new Set(Object.values(TARGET_ASSETS).filter(Boolean))];

/** SHA-256 of each rar-rs-cli.<triple>.tar.gz release asset. */
export const EXPECTED_HASHES = {
  "darwin-arm64": "158e6248c4265c60fefa11eb157b5ab6482f3f2226916ac705134401606a3863",
  "linux-arm64-musl": "ddf232f2a4f8280e842c2b902edf93cc125afbd81e350db61adbb2fb563ae30c",
  "linux-x64-musl": "827e13c9bf059ae6fa4cc32bebef0a29b15a79e5a1c068b395fa24b0f9be24b7",
  "win32-arm64-msvc": "859f590db42fb4d869a2ad61acc27a7c4d6ab7c296f72160eb674d83ac5040b3",
  "win32-x64-msvc": "1ba7f6de9860cb8ffc1816fe605c58228fd4b3a57c664208644d63907d2e60c0",
  // Release documents staged next to the binaries.
  LICENSE: "ea91a8419022b24ab702b681cbf2716b86d7ddb8409c54faacda4af65de99c61",
  NOTICE: "b7a457ab59ffaf1415997148b8cd48c8427a21b9ea243343aba515a648caca31",
};

export const DOC_ASSETS = ["LICENSE", "NOTICE"];

const root = path.join(import.meta.dirname, "..");
const vendorDir = path.join(root, "vendor", "rar5");
const cacheDir = path.join(root, ".cache", "rar5-cli");
const forceDownload = process.env.SA_FORCE_DOWNLOAD === "1";

function assetUrl(name) {
  return `https://github.com/${RAR5_REPO}/releases/download/v${RAR5_VERSION}/${name}`;
}

export function requestedTargets() {
  const raw = process.env.SA_RAR5_TARGETS;
  if (!raw) return Object.keys(TARGET_ASSETS);
  const targets = raw
    .split(",")
    .map((t) => t.trim())
    .filter(Boolean);
  const unknown = targets.filter((t) => !(t in TARGET_ASSETS));
  if (unknown.length > 0) {
    throw new Error(
      `unknown SA_RAR5_TARGETS: ${unknown.join(", ")} (known: ${Object.keys(TARGET_ASSETS).join(", ")})`,
    );
  }
  return targets;
}

async function download(assetName, key = assetName) {
  const expected = EXPECTED_HASHES[key];
  const result = await downloadWithCache({
    cacheDir,
    cacheKey: `${RAR5_VERSION}/${assetName}`,
    destPath: path.join(cacheDir, assetName),
    expectedSha256: expected,
    requireHash: true,
    label: `rar-rs ${assetName}`,
    fetch: () => httpGet(assetUrl(assetName)),
  });
  if (result.status === "downloaded" || process.env.SA_HASH_BOOTSTRAP === "1") {
    const cached = path.join(cacheDir, assetName);
    if (fs.existsSync(cached)) persistBootstrapHash(import.meta.filename, cached, key);
  }
  return result.status;
}

function crateFile(data, name) {
  const found = extractFileFromTgz(data, (entry) => entry === name);
  if (!found) throw new Error(`${name} not found in CLI tarball`);
  return found;
}

function alreadyStaged(targets) {
  const versionFile = path.join(vendorDir, "VERSION");
  try {
    if (fs.readFileSync(versionFile, "utf8").trim() !== RAR5_VERSION) return false;
  } catch {
    return false;
  }
  if (!DOC_ASSETS.every((name) => fs.existsSync(path.join(vendorDir, name)))) return false;
  return targets.every((target) => {
    const asset = TARGET_ASSETS[target];
    if (!asset) return true;
    const dir = path.join(vendorDir, target);
    const exe = target.startsWith("win32") ? ".exe" : "";
    return (
      fs.existsSync(path.join(dir, `rar${exe}`)) && fs.existsSync(path.join(dir, `unrar${exe}`))
    );
  });
}

/** Drop vendor dirs that are no longer canonical (old gnu/ia32 staging). */
function pruneStaleTargets() {
  let entries;
  try {
    entries = fs.readdirSync(vendorDir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name in TARGET_ASSETS) continue;
    fs.rmSync(path.join(vendorDir, entry.name), { recursive: true, force: true });
    console.log(`  pruned stale ${entry.name}/`);
  }
}

export async function main() {
  const targets = requestedTargets();
  const missingAssets = [...new Set(targets.map((t) => TARGET_ASSETS[t]).filter(Boolean))];

  pruneStaleTargets();

  if (!forceDownload && alreadyStaged(targets)) {
    console.log(`rar-rs ${RAR5_VERSION}: already staged (${targets.length} target(s))`);
    return;
  }

  fs.mkdirSync(vendorDir, { recursive: true });
  fs.mkdirSync(cacheDir, { recursive: true });

  const statuses = [];
  const docStatuses = [];

  for (const asset of missingAssets) {
    const assetName = `rar-rs-cli.${asset}.tar.gz`;
    console.log(`[rar-rs ${asset}]`);
    const status = await download(assetName, asset);
    console.log(
      status === "skipped"
        ? "  skipped (already installed)"
        : status === "cached"
          ? "  from cache"
          : status === "downloaded"
            ? "  downloaded + cached"
            : "  FAILED",
    );
    statuses.push(status);

    const tarPath = path.join(cacheDir, assetName);
    if (!fs.existsSync(tarPath)) continue;
    const tar = zlib.gunzipSync(fs.readFileSync(tarPath));
    const exe = asset.startsWith("win32") ? ".exe" : "";
    const rar = crateFile(tar, `rar${exe}`);
    const unrar = crateFile(tar, `unrar${exe}`);

    for (const target of targets) {
      if (TARGET_ASSETS[target] !== asset) continue;
      const dir = path.join(vendorDir, target);
      for (const [base, data] of [
        ["rar", rar],
        ["unrar", unrar],
      ]) {
        const dest = path.join(dir, `${base}${exe}`);
        writeFileAtomic(dest, data);
        if (process.platform !== "win32") fs.chmodSync(dest, 0o755);
      }
      console.log(`  staged ${target}/rar${exe} + unrar${exe}`);
    }
  }

  // Licences travel with the binaries; they are small and mandate-free to
  // verify, so pin them too.
  for (const doc of DOC_ASSETS) {
    const status = await download(doc);
    docStatuses.push(status);
    const cached = path.join(cacheDir, doc);
    if (fs.existsSync(cached)) {
      writeFileAtomic(path.join(vendorDir, doc), fs.readFileSync(cached));
    }
  }

  const skipped = targets.filter((t) => !TARGET_ASSETS[t]);
  for (const target of skipped) {
    console.warn(`  ${target}: rar-rs publishes no CLI asset (RAR creation unavailable)`);
  }

  writeFileAtomic(path.join(vendorDir, "VERSION"), Buffer.from(`${RAR5_VERSION}\n`));

  const { installed, cached, skipped: skippedCount, failed } = countStatuses(statuses);
  const docs = countStatuses(docStatuses);
  console.log(
    `\n=== rar-rs ${RAR5_VERSION}: ${missingAssets.length} asset(s) | ` +
      `${installed} downloaded, ${cached} cached, ${skippedCount} skipped, ${failed} failed ===`,
  );
  if (docs.failed > 0) {
    console.error("\nERROR: cannot stage the rar-rs licence documents.");
    process.exit(1);
  }

  if (failed > 0) {
    console.error("\nERROR: cannot stage a complete rar-rs CLI set.");
    process.exit(1);
  }

  for (const target of targets) {
    const exe = target.startsWith("win32") ? ".exe" : "";
    const file = path.join(vendorDir, target, `rar${exe}`);
    if (fs.existsSync(file)) {
      console.log(`  ${(fs.statSync(file).size / 1024 / 1024).toFixed(1)} MB  ${target}/rar${exe}`);
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
