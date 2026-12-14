/**
 * Environment gates — Smart Archiver VSCode Extension
 *
 * One module owns "what is available in this test run". Every environment
 * decision in the suite (system 7z, bundled 7zz, rar-rs CLI, …) goes
 * through a named tier here — single detection implementation, no bespoke
 * predicates, no machine-specific paths.
 *
 * Every probe is recorded; a merged report is written to
 * test-results/gates.json so CI can see which tiers ran and which were
 * skipped, and fail when a tier silently vanished.
 *
 * Machine-specific paths are only used as DEV fallbacks — CI and other
 * machines override them via SA_RAR_CLI / SA_UNRAR_CLI.
 */

import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import * as childProcess from "child_process";
import { it } from "vitest";
import { detectSystem7z } from "../src/engines/system7z";
import { bundled7zPath, testBinary } from "../src/engines/bundled7z";
import { resolveRarTriple } from "../src/engines/rar5-engine";

export type TierName =
  | "system7z"
  | "bundled7zz"
  | "rar5Cli"
  | "systemZstd"
  | "snappyWasm"
  | "outBuild";

const ROOT = path.join(__dirname, "..");
const REPORT_DIR = path.join(ROOT, "test-results");
/** Merged report consumed by CI / teardown (stable path). */
const REPORT_FILE = path.join(REPORT_DIR, "gates.json");
/** Per-process shard — vitest forks write concurrently; a shared
 *  read-modify-write JSON would race and lose probe counts. */
const PID_REPORT_FILE = path.join(REPORT_DIR, `gates.${process.pid}.json`);

// ── Tier probes ─────────────────────────────────────────────────────

function probeSystem7z(): boolean {
  return detectSystem7z() !== null;
}

function probeBundled7zz(): boolean {
  const bin = bundled7zPath();
  return bin !== null && testBinary(bin);
}

/** rar/unrar CLI: env override, staged vendor tree, then dev build dirs. */
function rar5CliCandidateDirs(): { rar: string; unrar: string }[] {
  const exe = process.platform === "win32" ? ".exe" : "";
  const dirs: string[] = [];

  try {
    const rel = path.join("vendor", "rar5", resolveRarTriple());
    dirs.push(path.join(ROOT, rel));
  } catch {
    // Unsupported platform/arch; env overrides still apply below.
  }

  for (const profile of ["release", "debug"]) {
    dirs.push(path.join(os.homedir(), "Desktop", "rar-rs", "target", profile));
    dirs.push(path.join(os.homedir(), "桌面", "rar-rs", "target", profile));
  }

  return dirs.map((dir) => ({
    rar: path.join(dir, `rar${exe}`),
    unrar: path.join(dir, `unrar${exe}`),
  }));
}

/** Resolved rar/unrar CLI paths — env-overridable, dev-home fallback. */
export function rar5CliBinaries(): { rar: string; unrar: string } {
  const envRar = process.env.SA_RAR_CLI;
  const envUnrar = process.env.SA_UNRAR_CLI;
  if (envRar && envUnrar) return { rar: envRar, unrar: envUnrar };

  const found = rar5CliCandidateDirs().find((p) => fs.existsSync(p.rar) && fs.existsSync(p.unrar));
  const pair = {
    rar: envRar ?? found?.rar ?? "",
    unrar: envUnrar ?? found?.unrar ?? "",
  };
  // The engine resolves the same env override, so a dev build discovered
  // here must be published to it (module-level, before any test body runs).
  if (pair.rar && !process.env.SA_RAR_CLI) process.env.SA_RAR_CLI = pair.rar;
  if (pair.unrar && !process.env.SA_UNRAR_CLI) process.env.SA_UNRAR_CLI = pair.unrar;
  return pair;
}

// Publish a discovered dev pair as early as possible.
rar5CliBinaries();

function probeRar5Cli(): boolean {
  const { rar, unrar } = rar5CliBinaries();
  return Boolean(rar) && Boolean(unrar) && canSpawn(rar) && canSpawn(unrar);
}

function probeSystemZstd(): boolean {
  try {
    const r = childProcess.spawnSync("zstd", ["--version"], {
      encoding: "utf8",
      timeout: 5000,
      windowsHide: true,
    });
    return r.status === 0;
  } catch {
    return false;
  }
}

function probeSnappyWasm(): boolean {
  try {
    const entry = require.resolve("snappy");
    return fs.existsSync(path.join(path.dirname(entry), "snappy.wasi.cjs"));
  } catch {
    return false;
  }
}

function probeOutBuild(): boolean {
  return fs.existsSync(path.join(ROOT, "out", "providers", "tempFiles.js"));
}

function canSpawn(bin: string): boolean {
  try {
    const r = childProcess.spawnSync(bin, ["--help"], {
      encoding: "utf8",
      timeout: 5000,
      windowsHide: true,
    });
    if (r.status === null || r.status === undefined) return false;
    return (r.stdout || "").length + (r.stderr || "").length > 0;
  } catch {
    return false;
  }
}

// ── Registry + report ───────────────────────────────────────────────

export interface GateRecord {
  checked: number;
  available: number;
  firstReason?: string;
}

const probes: Record<TierName, () => boolean> = {
  system7z: probeSystem7z,
  bundled7zz: probeBundled7zz,
  rar5Cli: probeRar5Cli,
  systemZstd: probeSystemZstd,
  snappyWasm: probeSnappyWasm,
  outBuild: probeOutBuild,
};

const cache = new Map<TierName, boolean>();
const registry = new Map<TierName, GateRecord>();

function record(tier: TierName, available: boolean): void {
  const rec = registry.get(tier) ?? { checked: 0, available: 0 };
  rec.checked++;
  if (available) rec.available++;
  registry.set(tier, rec);
  try {
    // Test files run in separate processes (vitest forks pool). Each process
    // owns a pid-sharded file (PID_REPORT_FILE), so concurrent read-modify-
    // write cannot lose counts; gateReportPath() merges the shards.
    let disk: Partial<Record<TierName, GateRecord>> = {};
    try {
      disk = JSON.parse(fs.readFileSync(PID_REPORT_FILE, "utf8"));
    } catch {
      // First write of this process.
    }
    const prev = disk[tier] ?? { checked: 0, available: 0 };
    disk[tier] = { checked: prev.checked + 1, available: prev.available + (available ? 1 : 0) };
    fs.mkdirSync(REPORT_DIR, { recursive: true });
    fs.writeFileSync(PID_REPORT_FILE, JSON.stringify(disk, null, 2));
  } catch {
    // Report writing is best effort — never fail a test for it.
  }
}

/**
 * Probe a named tier. Cached per test-file process; each call is recorded
 * so the report reflects how many tests actually depended on the tier.
 */
export function gate(tier: TierName): boolean {
  const cached = cache.get(tier);
  if (cached !== undefined) return cached;
  const ok = probes[tier]();
  cache.set(tier, ok);
  record(tier, ok);
  return ok;
}

/**
 * Run a test only when the tier is available; skip (and record) otherwise.
 * Mirrors `it.runIf(...)` but routes through the named gate.
 */
export function itIf(
  tier: TierName,
  name: string,
  fn: (ctx: never) => void | Promise<void>,
  timeout?: number,
): void {
  if (gate(tier)) it(name, fn, timeout);
  else it.skip(name, fn);
}

export function getGateReport(): Record<TierName, GateRecord> {
  const out = {} as Record<TierName, GateRecord>;
  for (const tier of Object.keys(probes) as TierName[]) {
    const rec = registry.get(tier);
    if (rec) out[tier] = rec;
  }
  return out;
}

/**
 * Merge every per-process shard into gates.json (the stable path CI and
 * teardown read) and return that path. Idempotent; best effort.
 */
export function gateReportPath(): string {
  try {
    fs.mkdirSync(REPORT_DIR, { recursive: true });
    const merged: Partial<Record<TierName, GateRecord>> = {};
    for (const name of fs.readdirSync(REPORT_DIR)) {
      if (!name.startsWith("gates.") || !name.endsWith(".json")) continue;
      try {
        const shard = JSON.parse(fs.readFileSync(path.join(REPORT_DIR, name), "utf8")) as Partial<
          Record<TierName, GateRecord>
        >;
        for (const [tier, r] of Object.entries(shard)) {
          const t = tier as TierName;
          const prev = merged[t] ?? { checked: 0, available: 0 };
          prev.checked += r!.checked;
          prev.available += r!.available;
          merged[t] = prev;
        }
      } catch {
        // Unreadable shard (torn write) — ignore.
      }
    }
    fs.writeFileSync(REPORT_FILE, JSON.stringify(merged, null, 2));
  } catch {
    // Report writing is best effort — never fail a test for it.
  }
  return REPORT_FILE;
}

/** Remove the per-process shards after the merged report has been read. */
export function cleanupGateReportShards(): void {
  try {
    for (const name of fs.readdirSync(REPORT_DIR)) {
      if (!name.startsWith("gates.") || !name.endsWith(".json")) continue;
      try {
        fs.unlinkSync(path.join(REPORT_DIR, name));
      } catch {
        // Best effort.
      }
    }
  } catch {
    // Best effort.
  }
}

/** Format a one-line human summary of the merged report. */
export function formatGateReport(report: Partial<Record<TierName, GateRecord>>): string {
  return Object.entries(report)
    .map(([tier, rec]) => `${tier}: ${rec!.checked}/${rec!.available} available`)
    .join("\n");
}
