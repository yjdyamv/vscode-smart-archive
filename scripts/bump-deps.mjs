#!/usr/bin/env node
/**
 * Apply engine dependency updates detected by check-updates.mjs.
 *
 * Every engine is either an npm dependency or, for rar-rs, a pinned GitHub
 * release: for npm engines this script runs `npm install <pkg>@<version>`
 * (package.json + lockfile are the pin); for rar-rs it rewrites RAR5_VERSION
 * in scripts/lib/releases.mjs and re-runs the CLI installer with hash
 * bootstrap so the pinned hashes follow the release. Affected installers are
 * re-run so staged artifacts move with the bump, then the installers are
 * verified end-to-end (scripts/verify-downloads.mjs, fail-closed).
 *
 * Usage:
 *   node scripts/bump-deps.mjs                # bump everything available
 *   node scripts/bump-deps.mjs 7z rar5        # only the named deps (7z 7zz rar5 snappy)
 *   node scripts/bump-deps.mjs --dry-run      # report the plan, change nothing
 *   node scripts/bump-deps.mjs --skip-verify  # skip the verify step
 *
 * Intended for local runs and the scheduled update-deps CI workflow: the
 * resulting diff (package.json + lockfile + staged binaries) is reviewed as a
 * pull request.
 *
 * The planning logic is exported and unit-tested with an injected fetchJson;
 * applyUpdates runs real installers (network) and is exercised by the CI
 * workflow, not by unit tests.
 */

import fs from "fs";
import path from "path";
import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { defaultFetchJson, SNAPPY_BLOCKED_VERSIONS } from "./check-updates.mjs";
import { RAR5_REPO, RAR5_VERSION } from "./lib/releases.mjs";

const SCRIPTS_DIR = import.meta.dirname;
const ROOT_DIR = path.join(SCRIPTS_DIR, "..");
const ROOT_PACKAGE_JSON = path.join(ROOT_DIR, "package.json");

async function npmLatestVersion(pkgName, fetchJson) {
  const body = await fetchJson(`https://registry.npmjs.org/${pkgName}/latest`);
  return String(body.version);
}

/** Strip a leading "^" (npm caret range) for comparison. */
export function stripCaret(v) {
  return String(v).replace(/^\^/, "");
}

/**
 * One planned update:
 *   key        — "7z" | "7zz" | "rar5" | "snappy"
 *   name       — human-readable label
 *   current    — declared version range today (e.g. "^26.5.0")
 *   latest     — version to bump to
 *   pkg        — package name for `npm install <pkg>@<latest>` (npm engines)
 *   kind       — "npm" (default) | "rar-download"
 *   installers — installer scripts to re-run so staged artifacts follow
 *
 * @typedef {{key: string, name: string, current: string, latest: string,
 *   pkg?: string, kind?: "npm" | "rar-download", installers: string[]}} BumpPlan
 */

/**
 * Compute which dependencies have a newer release. Read-only; injectable
 * fetchJson for tests; rootPkg points at a package.json whose dependencies are
 * the current declarations of the npm engines.
 *
 * @param {{fetchJson?: Function, rootPkg?: string}} [opts]
 * @returns {Promise<BumpPlan[]>}
 */
export async function planUpdates({
  fetchJson = defaultFetchJson,
  rootPkg = ROOT_PACKAGE_JSON,
  rar5Version = RAR5_VERSION,
} = {}) {
  const updates = [];
  const declared = readDeclaredDeps(rootPkg);

  // npm engines: package.json + lockfile are the only pin, so a newer registry
  // version is the whole plan. snappy additionally stages prebuilds via its
  // installer and has a known-broken release that must never be offered.
  for (const engine of [
    {
      key: "7z",
      name: "7-Zip ZS native (npm)",
      pkg: "7zip-zstd-native",
      installers: [],
    },
    {
      key: "7zz",
      name: "7-Zip ZS WASM (npm)",
      pkg: "7zip-zstd-wasm",
      installers: [],
    },
    {
      key: "snappy",
      name: "snappy (npm)",
      pkg: "snappy",
      installers: ["install-snappy-platforms.mjs"],
      blocked: SNAPPY_BLOCKED_VERSIONS,
    },
  ]) {
    const latest = await npmLatestVersion(engine.pkg, fetchJson);
    const current = declared[engine.pkg];
    if (current === undefined) continue; // not a declared dependency
    const blockedReason = engine.blocked?.get(latest);
    if (blockedReason) {
      // Known-broken release: do NOT plan a bump.
      console.warn(`[bump-deps] ${engine.pkg} ${latest} is blocked from bumping: ${blockedReason}`);
      continue;
    }
    if (stripCaret(current) === latest) continue;
    updates.push({
      key: engine.key,
      name: engine.name,
      current,
      latest,
      pkg: engine.pkg,
      kind: "npm",
      installers: engine.installers,
    });
  }

  // rar-rs CLI: a GitHub release, pinned in scripts/lib/releases.mjs.
  const rarRelease = await fetchJson(`https://api.github.com/repos/${RAR5_REPO}/releases/latest`);
  const latestRar = String(rarRelease.tag_name).replace(/^v/, "");
  if (latestRar !== rar5Version) {
    updates.push({
      key: "rar5",
      name: "rar-rs CLI (GitHub release)",
      current: rar5Version,
      latest: latestRar,
      kind: "rar-download",
      installers: ["install-rar5-platforms.mjs"],
    });
  }

  return updates;
}

/** `dependencies` map of the root package.json, or {} when it is missing. */
function readDeclaredDeps(rootPkg) {
  if (!fs.existsSync(rootPkg)) return {};
  return JSON.parse(fs.readFileSync(rootPkg, "utf8")).dependencies ?? {};
}

/**
 * Apply the planned updates: `npm install <pkg>@<version>` for npm engines,
 * or rewrite the rar-rs pin and re-stage its release. Returns a per-dep
 * summary.
 */
export async function applyUpdates(updates, { runInstallers = true } = {}) {
  const results = [];
  for (const u of updates) {
    if (u.kind === "rar-download") {
      updateRar5Version(u.latest);
    } else {
      execFileSync("npm", ["install", `${u.pkg}@${u.latest}`], {
        stdio: "inherit",
        cwd: ROOT_DIR,
      });
    }
    if (runInstallers) {
      for (const inst of u.installers) {
        console.log(`[bump-deps] ${u.key}: staging via ${inst}`);
        execFileSync(process.execPath, [path.join(SCRIPTS_DIR, inst)], {
          stdio: "inherit",
          env: {
            ...process.env,
            // Both installers regenerate their pinned hashes in place.
            SA_HASH_BOOTSTRAP: "1",
          },
        });
      }
    }
    results.push({ key: u.key, name: u.name, from: u.current, to: u.latest, status: "applied" });
  }
  return results;
}

/** Rewrite the pinned rar-rs release tag in scripts/lib/releases.mjs. */
function updateRar5Version(version) {
  const file = path.join(SCRIPTS_DIR, "lib", "releases.mjs");
  const text = fs.readFileSync(file, "utf8");
  const next = text.replace(
    /(export const RAR5_VERSION = ")[^"]+(")/,
    (_match, before, after) => `${before}${version}${after}`,
  );
  if (next === text) throw new Error(`could not update RAR5_VERSION in ${file}`);
  fs.writeFileSync(file, next);
  console.log(`[bump-deps] rar5: RAR5_VERSION -> ${version}`);
}

function verifyDownloads() {
  console.log("[bump-deps] verifying all installers with fresh downloads...");
  execFileSync(process.execPath, [path.join(SCRIPTS_DIR, "verify-downloads.mjs")], {
    stdio: "inherit",
  });
}

async function main() {
  const args = process.argv.slice(2);
  const dryRun = args.includes("--dry-run");
  const skipVerify = args.includes("--skip-verify");
  const only = args.filter((a) => ["7z", "7zz", "rar5", "snappy"].includes(a));

  const updates = await planUpdates();
  const selected = only.length > 0 ? updates.filter((u) => only.includes(u.key)) : updates;

  if (selected.length === 0) {
    console.log("[bump-deps] all engine dependencies are up to date.");
    return;
  }

  console.log("[bump-deps] updates available:");
  for (const u of selected) {
    console.log(`  ${u.name}: ${u.current} -> ${u.latest}`);
  }

  if (dryRun) {
    console.log("[bump-deps] dry-run — nothing changed.");
    return;
  }

  const applied = await applyUpdates(selected);
  if (!skipVerify) verifyDownloads();
  console.log("[bump-deps] done:");
  for (const r of applied) console.log(`  ${r.key}: ${r.from} -> ${r.to}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(`[bump-deps] FAILED: ${err && err.message ? err.message : err}`);
    process.exit(1);
  });
}
