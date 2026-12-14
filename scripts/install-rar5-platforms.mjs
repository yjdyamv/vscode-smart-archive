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
import { httpGet, httpGetJson } from "./lib/http.mjs";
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
  "darwin-arm64": "4f309f8b44abaf4c3c6f39b9d89d8c76f76430e0d0420ff474fa9a93dee205c8",
  "darwin-x64": "abcbfd4899bf7446198e2da2b77bf99ea8165589394a7d7ea564f9b655d71d4e",
  "linux-arm64-musl": "b58cc23e3159208ce8427a756cbf7c55cb17f2c821bf8e2ede53dd1c3cda3e2a",
  "linux-x64-musl": "f9964a63e43a8a1219106df6882488da356986db5a45220242762d22f3f0fca9",
  "win32-arm64-msvc": "44ca35f7f8334ac493d3f2a3d99f60f9de99411c0c02b89afb44e03e224a781c",
  "win32-x64-msvc": "d7d875034748cc713e95af8c204e5b247ca523a3442e520dda0d524ac6a89543",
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

let releasePromise;
function releaseMetadata() {
  releasePromise ??= httpGetJson(
    `https://api.github.com/repos/${RAR5_REPO}/releases/tags/v${RAR5_VERSION}`,
  );
  return releasePromise;
}

/** Direct release URL first; GitHub's API asset endpoint as a network fallback. */
async function fetchAsset(name) {
  try {
    return await httpGet(assetUrl(name));
  } catch (directError) {
    let rel;
    try {
      rel = await releaseMetadata();
    } catch {
      throw directError;
    }
    const asset = (rel.assets ?? []).find((candidate) => candidate.name === name);
    if (!asset?.url) throw directError;
    return httpGet(asset.url, 5, 60000, {
      "User-Agent": "smart-archiver-installer",
      Accept: "application/octet-stream",
    });
  }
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
    fetch: () => fetchAsset(assetName),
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
