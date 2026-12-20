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
 * Release-asset names cover every supported desktop target. Linux always
 * uses the static musl build (it also runs on glibc hosts, avoiding
 * glibc-version skew), and rar-rs publishes no linux-arm64-gnu CLI.
 *
 * To regenerate hashes after a version bump:
 *   SA_HASH_BOOTSTRAP=1 node scripts/install-rar5-platforms.mjs
 */
import { pathToFileURL } from "node:url";
import zlib from "node:zlib";
import fs from "node:fs";
import path from "node:path";
import { fetchReleaseAsset } from "./lib/github.mjs";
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
  "darwin-x64": "darwin-x64",
};

/** rar-rs release triples that actually have a CLI tarball. */
export const ASSET_TRIPLES = [...new Set(Object.values(TARGET_ASSETS).filter(Boolean))];

/** SHA-256 of each rar-rs-cli.<triple>.tar.gz release asset. */
export const EXPECTED_HASHES = {
  "darwin-arm64": "923419a49b6ca2d6866ef7130c7e84670b2b2863e2d76aedb6413124d307ea82",
  "darwin-x64": "5e24a59925ba0c7691153e1b22761780d6692580318dd232962f6d3cb28d6e79",
  "linux-arm64-musl": "376cce80ca6c592afa86c724d815d9952321fe85b6a6c98835f9ee7a84400eaa",
  "linux-x64-musl": "18b17d1665154a8cd6670871aa1e6fe5e5b53a6bd5d086495128f47d8bab2ca5",
  "win32-arm64-msvc": "3b732b6f63c4b3a2c970fb4709b78f7da382dc01373836e7c295770d6e142819",
  "win32-x64-msvc": "d7beb578a8708de6f25814f0deb2d5cbd65cc8fb4647edd468fc200098c842d0",
  // Release documents staged next to the binaries.
  LICENSE: "ea91a8419022b24ab702b681cbf2716b86d7ddb8409c54faacda4af65de99c61",
  NOTICE: "b33126a9f6d0cec928467d52b533a96e5fe6b411d30ac1e5bee80add0cc1c786",
};

export const DOC_ASSETS = ["LICENSE", "NOTICE"];

const root = path.join(import.meta.dirname, "..");
const vendorDir = path.join(root, "vendor", "rar5");
const cacheDir = path.join(root, ".cache", "rar5-cli");
const forceDownload = process.env.SA_FORCE_DOWNLOAD === "1";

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
  const bootstrapping = process.env.SA_HASH_BOOTSTRAP === "1";
  const result = await downloadWithCache({
    cacheDir,
    cacheKey: `${RAR5_VERSION}/${assetName}`,
    destPath: path.join(cacheDir, assetName),
    expectedSha256: bootstrapping ? undefined : expected,
    requireHash: true,
    label: `rar-rs ${assetName}`,
    fetch: () =>
      fetchReleaseAsset({
        repo: RAR5_REPO,
        tag: `v${RAR5_VERSION}`,
        assetName,
        expectedSha256: bootstrapping ? undefined : expected,
      }),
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
