#!/usr/bin/env node
/**
 * Check for newer releases of the bundled engine dependencies.
 *
 * Read-only: never modifies files, never downloads binaries. Compares the
 * in-repo pins (package.json via the installed tree) against the live
 * upstreams:
 *
 *   1. 7-Zip ZS native (npm: 7zip-zstd-native) — registry latest vs the
 *      installed version; when current, also warns when the build lags
 *      upstream mcmilk/7-Zip-zstd (a security-relevant staleness signal, read
 *      from the package's `7zip.upstreamTag`).
 *   2. 7-Zip ZS WASM (npm: 7zip-zstd-wasm) — registry latest vs installed.
 *   3. rar-rs CLI (GitHub release `yjdyamv/rar-rs`) — the pinned
 *      RAR5_VERSION in scripts/lib/releases.mjs vs the latest release tag.
 *   4. snappy (npm)             — registry latest vs the installed
 *      node_modules/snappy version (what install-snappy-platforms stages).
 *
 * The npm engines are read from the installed tree rather than from a pin:
 * package.json is the single source of truth for their versions now that no
 * installer stages them. The rar-rs CLI is a downloaded release asset, so its
 * pin lives in scripts/lib/releases.mjs instead.
 *
 * Usage:
 *   node scripts/check-updates.mjs            # human-readable report
 *   node scripts/check-updates.mjs --json     # machine-readable
 *   node scripts/check-updates.mjs --strict   # network errors exit 2
 *
 * Exit codes: 0 = all up to date (or the check was unavailable), 1 = an
 * update is available, 2 = error (only with --strict; default is warn+0 so
 * a flaky network never fails CI).
 *
 * The check logic is exported for tests; fetchJson is injectable so the
 * comparison/exit logic is testable without network.
 */

import fs from "fs";
import path from "path";
import { pathToFileURL } from "node:url";
import { RAR5_REPO, RAR5_VERSION } from "./lib/releases.mjs";

const UPSTREAM_7Z_REPO = "mcmilk/7-Zip-zstd";
const SEVEN_ZIP_ZSTD_NPM = "7zip-zstd-native";

/** "v26.02-v1.5.7-R2" → "26.02-v1.5.7-R2" (and "0.3.2" stays "0.3.2"). */
export function normalizeTag(tag) {
  return String(tag).replace(/^v/, "");
}

export async function defaultFetchJson(url) {
  // npm registry rejects requests without a User-Agent (406) and does not
  // accept GitHub's Accept header — only tag GitHub API calls with it.
  const headers = { "User-Agent": "smart-archiver-vscode" };
  if (url.startsWith("https://api.github.com")) {
    headers.Accept = "application/vnd.github+json";
  }
  const res = await fetch(url, { headers });
  if (!res.ok) throw new Error(`GET ${url} -> ${res.status}`);
  return res.json();
}

async function latestGithubTag(repo, fetchJson) {
  const body = await fetchJson(`https://api.github.com/repos/${repo}/releases/latest`);
  return String(body.tag_name);
}

/** The upstream 7-Zip ZS tag the installed npm package was built from. */
function installedSevenZipUpstreamTag(nodeModulesDir) {
  const pkgPath = path.join(nodeModulesDir, ...SEVEN_ZIP_ZSTD_NPM.split("/"), "package.json");
  if (!fs.existsSync(pkgPath)) return undefined;
  const meta = JSON.parse(fs.readFileSync(pkgPath, "utf8"))["7zip"];
  return meta?.upstreamTag;
}

async function checkSevenZip(fetchJson, nodeModulesDir) {
  const latestBody = await fetchJson(`https://registry.npmjs.org/${SEVEN_ZIP_ZSTD_NPM}/latest`);
  const latest = String(latestBody.version);
  const current = await loadInstalledVersion(nodeModulesDir, SEVEN_ZIP_ZSTD_NPM);
  const result = {
    name: "7-Zip ZS (native)",
    current,
    latest,
    status:
      current === "unknown"
        ? "unavailable"
        : current === latest
          ? "up-to-date"
          : "update-available",
    url: `https://www.npmjs.com/package/${SEVEN_ZIP_ZSTD_NPM}`,
  };
  if (result.status !== "up-to-date") return result;
  // Our package is current — but is the upstream source it was built from?
  const upstreamTag = installedSevenZipUpstreamTag(nodeModulesDir);
  if (!upstreamTag) return result;
  try {
    const latestUpstream = await latestGithubTag(UPSTREAM_7Z_REPO, fetchJson);
    if (normalizeTag(latestUpstream) !== normalizeTag(upstreamTag)) {
      result.status = "mirror-behind-upstream";
      result.latest = `${upstreamTag} (upstream ${UPSTREAM_7Z_REPO}: ${latestUpstream})`;
      result.url = `https://github.com/${UPSTREAM_7Z_REPO}/releases/tag/${latestUpstream}`;
    }
  } catch {
    // Upstream check is informational — ignore failures.
  }
  return result;
}

/**
 * snappy releases that must NOT be offered as updates. snappy 7.4.0's
 * generated index.js unconditionally `import * as s from
 * "@napi-rs/snappy-wasm32-wasi"` while dropping that package from
 * optionalDependencies, so `require("snappy")` throws ERR_MODULE_NOT_FOUND
 * on every native host — and even with the package installed manually, the
 * 7.4.0 entry chain no longer loads the staged native bindings at all.
 * See https://github.com/Brooooooklyn/snappy/issues/352.
 * Remove the entry (and re-bump) once upstream ships a fix.
 */
export const SNAPPY_BLOCKED_VERSIONS = new Map([
  [
    "7.4.0",
    "index.js unconditionally imports the undeclared @napi-rs/snappy-wasm32-wasi; native loader removed (Brooooooklyn/snappy#352)",
  ],
]);

async function loadInstalledVersion(nodeModulesDir, pkg) {
  const pkgPath = path.join(nodeModulesDir, ...pkg.split("/"), "package.json");
  if (!fs.existsSync(pkgPath)) return "unknown";
  return String(JSON.parse(fs.readFileSync(pkgPath, "utf8")).version);
}

async function checkSnappy(fetchJson, nodeModulesDir) {
  const latestBody = await fetchJson("https://registry.npmjs.org/snappy/latest");
  const latest = String(latestBody.version);
  const current = await loadInstalledVersion(nodeModulesDir, "snappy");
  const blockedReason = SNAPPY_BLOCKED_VERSIONS.get(latest);
  return {
    name: "snappy (npm)",
    current,
    latest,
    status:
      current === "unknown"
        ? "unavailable"
        : blockedReason
          ? "blocked"
          : current === latest
            ? "up-to-date"
            : "update-available",
    ...(blockedReason ? { reason: blockedReason } : {}),
    url: "https://www.npmjs.com/package/snappy",
  };
}

/**
 * npm-hosted engines whose version pin lives in package.json alone. All are
 * read from the installed tree (what actually ships in the .vsix), so an
 * out-of-sync node_modules is reported instead of a stale in-repo constant.
 * The native 7-Zip ZS is checked separately (checkSevenZip) because it also
 * carries the upstream-lag signal.
 */
const NPM_ENGINES = [{ key: "7zz", name: "7-Zip ZS WASM (npm)", pkg: "7zip-zstd-wasm" }];

async function checkNpmEngine(fetchJson, engine, nodeModulesDir) {
  const latestBody = await fetchJson(`https://registry.npmjs.org/${engine.pkg}/latest`);
  const latest = String(latestBody.version);
  const current = await loadInstalledVersion(nodeModulesDir, engine.pkg);
  return {
    name: engine.name,
    current,
    latest,
    status:
      current === "unknown"
        ? "unavailable"
        : current === latest
          ? "up-to-date"
          : "update-available",
    url: `https://www.npmjs.com/package/${engine.pkg}`,
  };
}

/** rar-rs CLI: the pinned release tag vs the latest GitHub release. */
async function checkRarCli(fetchJson) {
  const latest = normalizeTag(await latestGithubTag(RAR5_REPO, fetchJson));
  const current = RAR5_VERSION;
  return {
    name: "rar-rs CLI",
    current,
    latest,
    status: current === latest ? "up-to-date" : "update-available",
    url: `https://github.com/${RAR5_REPO}/releases/tag/v${latest}`,
  };
}

/**
 * Run all checks. Every check failure is caught and reported as
 * `status: "unavailable"` so one dead endpoint cannot fail the batch.
 * `nodeModulesDir` is injectable for tests (defaults to the repo's installed
 * tree); the npm engines read `<nodeModulesDir>/<pkg>/package.json` from it.
 */
export async function checkUpdates({
  fetchJson = defaultFetchJson,
  nodeModulesDir = path.join(import.meta.dirname, "..", "node_modules"),
} = {}) {
  const checks = [
    ["7-Zip ZS", () => checkSevenZip(fetchJson, nodeModulesDir)],
    ...NPM_ENGINES.map((engine) => [
      engine.key,
      () => checkNpmEngine(fetchJson, engine, nodeModulesDir),
    ]),
    ["rar5", () => checkRarCli(fetchJson)],
    ["snappy", () => checkSnappy(fetchJson, nodeModulesDir)],
  ];
  const results = [];
  for (const [key, fn] of checks) {
    try {
      results.push({ key, ...(await fn()) });
    } catch (err) {
      results.push({
        key,
        name: key,
        current: "unknown",
        latest: "unknown",
        status: "unavailable",
        error: err && err.message ? err.message : String(err),
      });
    }
  }
  return results;
}

export function hasUpdate(results) {
  return results.some(
    (r) => r.status === "update-available" || r.status === "mirror-behind-upstream",
  );
}

function printHuman(results) {
  console.log("=== Smart Archiver dependency update check ===");
  for (const r of results) {
    const line = `[${r.name}] current ${r.current} / latest ${r.latest} — ${r.status}`;
    if (r.status === "update-available" || r.status === "mirror-behind-upstream") {
      console.log(`  ⬆  ${line}`);
      console.log(`     ${r.url}`);
    } else if (r.status === "unavailable") {
      console.warn(`  ?  ${line} (${r.error ?? "check failed"})`);
    } else if (r.status === "blocked") {
      console.warn(`  ⛔  ${line}`);
      console.warn(`     ${r.reason}`);
    } else {
      console.log(`  ✔  ${line}`);
    }
  }
  if (!hasUpdate(results)) {
    console.log("All engine dependencies are up to date.");
  }
}

async function main() {
  const args = process.argv.slice(2);
  const asJson = args.includes("--json");
  const strict = args.includes("--strict");
  const results = await checkUpdates();
  if (asJson) {
    console.log(JSON.stringify(results, null, 2));
  } else {
    printHuman(results);
  }
  if (hasUpdate(results)) process.exitCode = 1;
  else if (strict && results.some((r) => r.status === "unavailable")) process.exitCode = 2;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(`[check-updates] FAILED: ${err && err.message ? err.message : err}`);
    process.exit(2);
  });
}
