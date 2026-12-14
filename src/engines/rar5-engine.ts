/**
 * RAR5 creation engine — Smart Archiver VSCode Extension
 *
 * Drives the pure-Rust `rar-rs` native CLI (`rar`) with the
 * WinRAR-compatible command line it implements: `a`, `x`/`e`, `lt`, `d`,
 * `r`, `rc` and the classic switches (`-m`, `-p`, `-v`, `-rr`, `-rv`, `-md`,
 * `-s`, `-qo`, `-htb`, `-mt`, `-ts`, `-ow`, `-os`). The binaries are staged
 * per-platform under `vendor/rar5/<triple>/` by
 * `scripts/install-rar5-platforms.mjs`; `SA_RAR_CLI` / `SA_UNRAR_CLI`
 * override the location (tests and development builds).
 *
 * Passwords reach the CLI through stdin with a bare `-p`, so they never
 * appear in the process argument list.
 *
 * @module engines/rar5-engine
 */

import * as fs from "fs";
import * as path from "path";
import { spawn, spawnSync } from "child_process";
import type { CompressOptions } from "../types";
import { CancelledError } from "../utils/cancellation";
import type { ProgressLike, TokenLike } from "../utils/cancellation";
import { withStage } from "../utils/progress-scale";
import { prepareExclusions, isPathExcluded, isTargetExcluded } from "../utils/exclude";
import { parseSize } from "../utils/security";
import { currentCompressionLevel } from "./compression-level";
import { logger } from "../utils/logger-core";

/**
 * Map the 7z-style level (0..=9, 0 = store) onto the rar-rs `/ rar5` range
 * (0..=5, 0 = store). Level 0 must stay 0 — the old `level || 5` fallback
 * silently turned "store only" into rar level 3 compression. Undefined
 * (unset) still means "default" (5).
 */
export function mapLevel(level: number | undefined): number {
  const l = level ?? 5;
  if (l <= 0) return 0;
  return Math.max(0, Math.min(5, Math.round((l * 5) / 9)));
}

/** rar-rs release triple naming, e.g. linux-x64-musl / win32-arm64-msvc. */
export function resolveRarTriple(): string {
  const arch = process.arch;
  switch (process.platform) {
    case "linux":
      // Every Linux package ships the static musl CLI (it runs on glibc hosts
      // too and avoids glibc-version skew); there is no gnu vendor directory.
      if (arch === "x64") return "linux-x64-musl";
      if (arch === "arm64") return "linux-arm64-musl";
      throw new Error(`unsupported linux arch: ${arch}`);
    case "darwin":
      if (arch === "arm64" || arch === "x64") return `darwin-${arch}`;
      throw new Error(`unsupported darwin arch: ${arch}`);
    case "win32":
      if (arch === "x64") return "win32-x64-msvc";
      if (arch === "arm64") return "win32-arm64-msvc";
      throw new Error(`unsupported win32 arch: ${arch}`);
    default:
      throw new Error(`rar5 engine unsupported platform: ${process.platform}`);
  }
}

function cliFileName(base: string): string {
  return process.platform === "win32" ? `${base}.exe` : base;
}

/**
 * Staged binary directory for the current host. The compiled bundle lives in
 * `out/`, source modules in `src/engines`, so try both roots.
 */
function stagedCliDir(triple: string): string[] {
  const rel = path.join("vendor", "rar5", triple);
  return [path.join(__dirname, "..", rel), path.join(__dirname, "..", "..", rel)];
}

let cachedRarPath: string | undefined;

/** Resolve the `rar` executable used for every CLI operation. */
function rarCliPath(): string {
  if (cachedRarPath && fs.existsSync(cachedRarPath)) return cachedRarPath;

  const override = process.env.SA_RAR_CLI;
  if (override) {
    if (!fs.existsSync(override)) {
      throw new Error(`rar5 CLI not found at SA_RAR_CLI=${override}`);
    }
    cachedRarPath = override;
    return override;
  }

  const triple = resolveRarTriple();
  const bin = cliFileName("rar");
  for (const dir of stagedCliDir(triple)) {
    const candidate = path.join(dir, bin);
    if (!fs.existsSync(candidate)) continue;
    makeExecutable(candidate);
    prepareMacCli(candidate);
    cachedRarPath = candidate;
    logger.info({ event: "rar5.cliResolved", triple, path: candidate });
    return candidate;
  }

  throw new Error(
    `rar5 CLI not found for ${triple} — run \`npm run stage:natives\` ` +
      "(or set SA_RAR_CLI to a rar-rs `rar` binary)",
  );
}

/** VSIX extraction on Unix can drop the execute bit; restore it once. */
function makeExecutable(binPath: string): void {
  if (process.platform === "win32") return;
  try {
    fs.chmodSync(binPath, 0o755);
  } catch {
    // A read-only extension dir cannot be chmod'ed; spawn will report it.
  }
}

let _macPrepared = false;

/**
 * Make the staged macOS CLI runnable without a Gatekeeper prompt: strip the
 * quarantine attribute and, only when there is no valid signature, apply a
 * free ad-hoc signature (an unsigned arm64 binary is SIGKILLed on Apple
 * Silicon). Same user-level preparation as bundled7z.ts; never throws.
 */
function prepareMacCli(binPath: string): void {
  if (process.platform !== "darwin" || _macPrepared) return;
  _macPrepared = true;
  try {
    spawnSync("xattr", ["-d", "com.apple.quarantine", binPath], {
      stdio: "ignore",
      timeout: 5000,
    });
  } catch (err) {
    logger.debug({ event: "rar5.cli.xattrFailed", err });
  }
  try {
    const verify = spawnSync("codesign", ["--verify", "--no-strict", binPath], {
      stdio: "ignore",
      timeout: 8000,
    });
    if (verify.status !== 0) {
      logger.info({ event: "rar5.cli.adhocSign", path: binPath });
      spawnSync("codesign", ["--sign", "-", "--force", binPath], {
        stdio: "ignore",
        timeout: 15000,
      });
    }
  } catch (err) {
    logger.debug({ event: "rar5.cli.codesignFailed", err });
  }
}

/** One member's details from [`listRar5EntriesDetailed`]. */
export interface Rar5EntryInfo {
  name: string;
  /** Uncompressed size in bytes. */
  size: number;
  /** On-disk (packed) size in bytes. */
  packedSize: number;
  /** Compression method: 0 = store, 1..=5. */
  method: number;
  isDir: boolean;
  /** Modification time as Unix seconds (0 when unknown). */
  mtime: number;
}

/** Options for [`extractWithRar5`]. */
export interface ExtractRar5Options {
  /** Extract members flat (basename only, no directory tree). */
  flat?: boolean;
  /**
   * Maximum dictionary size in bytes accepted when decoding a member
   * (WinRAR-compatible default: 4 GiB; RAR7 v70 members with larger
   * dictionaries are refused). Pass 0 for no limit.
   */
  maxDictSize?: number;
}

interface CliResult {
  stdout: string;
  stderr: string;
  code: number;
}

interface RunCliOptions {
  cwd?: string;
  /** Feed this password to the bare `-p` switch through stdin. */
  password?: string;
  token?: TokenLike;
  /** Called with every stdout chunk (progress parsing). */
  onStdout?: (chunk: string) => void;
}

/**
 * Spawn the rar CLI. The caller is responsible for putting `-p` on the
 * command line when `password` is supplied; this helper only writes the
 * secret to stdin and closes it.
 */
function runRar(args: string[], options: RunCliOptions = {}): Promise<CliResult> {
  const bin = rarCliPath();
  return new Promise<CliResult>((resolve, reject) => {
    const child = spawn(bin, args, {
      cwd: options.cwd,
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
    });

    let stdout = "";
    let stderr = "";
    let aborted = false;
    let killTimer: NodeJS.Timeout | undefined;

    const onAbort = () => {
      aborted = true;
      try {
        child.kill();
      } catch {
        // Already exited.
      }
      // A stuck child must not outlive the cancellation.
      killTimer = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {
          // Already exited.
        }
      }, 2000);
      killTimer.unref?.();
    };

    const disposable = options.token?.onCancellationRequested?.(onAbort);
    if (options.token?.isCancellationRequested) onAbort();

    child.stdout.on("data", (chunk: Buffer) => {
      const text = chunk.toString("utf8");
      stdout += text;
      options.onStdout?.(text);
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    child.on("error", (err) => {
      if (killTimer) clearTimeout(killTimer);
      disposable?.dispose();
      reject(
        new Error(
          `failed to start rar5 CLI at ${bin}: ${err.message} — ` +
            "run `npm run stage:natives` (or set SA_RAR_CLI)",
          { cause: err },
        ),
      );
    });
    child.on("close", (code) => {
      if (killTimer) clearTimeout(killTimer);
      disposable?.dispose();
      if (aborted && options.token?.isCancellationRequested) {
        reject(new CancelledError());
        return;
      }
      resolve({ stdout, stderr, code: code ?? -1 });
    });

    // Ignore EPIPE when the CLI exits before reading (e.g. bad arguments).
    child.stdin.on("error", () => {});
    child.stdin.end(options.password === undefined ? undefined : `${options.password}\n`);
  });
}

/** Turn a non-zero CLI result into an actionable error without echoing secrets. */
function cliFailure(operation: string, result: CliResult): Error {
  const detail = `${result.stderr}\n${result.stdout}`
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .slice(-6)
    .join(" | ");
  return new Error(`rar ${operation} failed (exit ${result.code})` + (detail ? `: ${detail}` : ""));
}

/** Collect disk entries with exclusion filtering applied at every level. */
interface CollectedEntry {
  kind: "file" | "dir";
  path: string;
  name: string;
}

function collectEntries(
  targets: readonly { fsPath: string }[],
  excludePatterns: string[],
): CollectedEntry[] {
  const entries: CollectedEntry[] = [];
  const exclusions = prepareExclusions(excludePatterns);

  for (const target of targets) {
    if (excludePatterns.length > 0 && isTargetExcluded(target.fsPath, exclusions)) {
      logger.info({ event: "rar5.excludedTarget", path: target.fsPath });
      continue;
    }
    const name = path.basename(target.fsPath);
    if (!fs.existsSync(target.fsPath)) {
      throw new Error(`Target does not exist: ${target.fsPath}`);
    }
    const stat = fs.statSync(target.fsPath); // follows symlinks
    if (stat.isFile()) {
      entries.push({ kind: "file", path: target.fsPath, name });
    } else if (stat.isDirectory()) {
      entries.push({ kind: "dir", path: target.fsPath, name });
      const stack: Array<{ dir: string; rel: string }> = [{ dir: target.fsPath, rel: name }];
      // Real-path guard: symlinked directories (followed via realpath) must
      // not loop back into an ancestor.
      const visited = new Set<string>();
      while (stack.length > 0) {
        const { dir, rel } = stack.pop()!;
        let children: fs.Dirent[];
        try {
          children = fs.readdirSync(dir, { withFileTypes: true });
        } catch {
          continue;
        }
        for (const child of children) {
          const childRel = `${rel}/${child.name}`;
          if (isPathExcluded(childRel, exclusions)) continue;
          const childFull = path.join(dir, child.name);
          if (child.isDirectory()) {
            entries.push({ kind: "dir", path: childFull, name: childRel });
            stack.push({ dir: childFull, rel: childRel });
          } else if (child.isFile()) {
            entries.push({ kind: "file", path: childFull, name: childRel });
          } else if (child.isSymbolicLink()) {
            // The CLI follows symlinks by default (same behaviour as 7-Zip's
            // regular-file treatment); mirror that in the progress count.
            try {
              const real = fs.realpathSync(childFull);
              if (visited.has(real)) continue;
              const rstat = fs.statSync(real);
              if (rstat.isDirectory()) {
                visited.add(real);
                entries.push({ kind: "dir", path: real, name: childRel });
                stack.push({ dir: real, rel: childRel });
              } else if (rstat.isFile()) {
                entries.push({ kind: "file", path: real, name: childRel });
              }
            } catch {
              // dangling or looping symlink — skip
            }
          }
        }
      }
    }
  }
  return entries;
}

function totalBytes(entries: CollectedEntry[]): number {
  let total = 0;
  for (const e of entries) {
    try {
      total += fs.statSync(e.path).size;
    } catch {
      // Vanished between listing and stat; the CLI reports it.
    }
  }
  return total;
}

/**
 * Translate the extension's exclusion patterns to WinRAR `-x` masks.
 *
 * Exact names exclude any path segment (a directory mask prunes the whole
 * subtree). Glob patterns keep minimatch's `matchBase` behaviour: a
 * pattern without a separator matches a basename anywhere, one with a
 * separator is prefixed with `*` because stored names start at the target
 * basename.
 */
function toRarExcludeMasks(patterns: string[]): string[] {
  const masks = new Set<string>();
  for (const raw of patterns) {
    const stripped = raw.replace(/^(\*\*\/)+/, "");
    if (!stripped) continue;
    if (!/[*?[\]{}]/.test(stripped)) {
      masks.add(`*/${stripped}`);
    } else if (stripped.includes("/")) {
      masks.add(`*${stripped}`);
    } else {
      masks.add(stripped);
    }
  }
  return [...masks];
}

/**
 * Track per-member CLI progress and fold it into one global percentage.
 * The CLI prints `Adding    name ... 5%...100% OK` on one (carriage-return)
 * line per member; small members jump straight to 100%.
 */
class ProgressMeter {
  private line = "";
  private current = 0;
  private completed = 0;
  private counted = false;
  private lastPct = -1;

  constructor(
    private readonly totalFiles: number,
    private readonly report: (pct: number) => void,
  ) {}

  push(chunk: string): void {
    this.line += chunk;
    let nl = this.line.indexOf("\n");
    while (nl >= 0) {
      this.scan(this.line.slice(0, nl));
      this.line = this.line.slice(nl + 1);
      nl = this.line.indexOf("\n");
    }
    this.scan(this.line);
  }

  private scan(line: string): void {
    const head = line.replace(/^[\s\r\b]+/, "");
    if (/^(Adding|Updating|Replacing)\s/.test(head)) {
      if (this.current > 0 || this.counted) {
        this.current = 0;
        this.counted = false;
      }
    }
    if (!/^(Adding|Updating|Replacing)\s/.test(head)) return;

    for (const match of line.matchAll(/(\d+)%/g)) {
      const pct = Math.min(100, parseInt(match[1], 10));
      if (pct <= this.current) continue;
      this.current = pct;
      this.publish();
    }
    if (this.current >= 100 && !this.counted) {
      this.counted = true;
      this.completed++;
      this.publish();
    }
  }

  private publish(): void {
    if (this.totalFiles <= 0) return;
    const fraction = (this.completed + this.current / 100) / this.totalFiles;
    const pct = Math.min(100, Math.floor(fraction * 100));
    if (pct <= 0 || pct <= this.lastPct) return;
    this.lastPct = pct;
    this.report(pct);
  }
}

/** Remove the archive and any volume/recovery files left by a failed run. */
function cleanupPartialOutput(outputPath: string): void {
  try {
    const dir = path.dirname(outputPath);
    const base = path.basename(outputPath);
    const stem = base.replace(/\.rar$/i, "").replace(/\.part\d+$/i, "");
    const re = new RegExp(
      `^${stem.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?:\\.part\\d+)?\\.(?:rar|rev|r\\d{2})$`,
      "i",
    );
    for (const f of fs.readdirSync(dir)) {
      if (!re.test(f)) continue;
      const full = path.join(dir, f);
      logger.info({ event: "rar5.cleanupPartial", path: full });
      fs.rmSync(full, { force: true });
    }
  } catch {
    // best-effort cleanup
  }
}

/** Build the WinRAR-style switches shared by create and append. */
function writeSwitches(
  options: {
    level: number;
    password?: string;
    dictSize?: string;
    solid?: boolean;
    quickOpen?: boolean;
    blake2?: boolean;
    threads?: number;
    saveCtime?: boolean;
    saveAtime?: boolean;
    timePrecisionSeconds?: boolean;
    saveOwner?: boolean;
    saveStreams?: boolean;
  },
  includeLevel = true,
): string[] {
  const args: string[] = ["-y"];
  if (includeLevel) args.push(`-m${options.level}`);
  if (options.password) args.push("-p");
  if (options.dictSize) args.push(`-md${options.dictSize}`);
  if (options.solid === true) args.push("-s");
  if (options.quickOpen === true) args.push("-qo+");
  else if (options.quickOpen === false) args.push("-qo-");
  if (options.blake2 === true) args.push("-htb");
  if (options.threads && options.threads > 0) args.push(`-mt${options.threads}`);
  if (options.saveCtime === true) args.push("-tsc");
  if (options.saveAtime === true) args.push("-tsa");
  if (options.timePrecisionSeconds === true) args.push("-ts1");
  if (options.saveOwner === true) args.push("-ow");
  if (options.saveStreams === true) args.push("-os");
  return args;
}

/** Repair a damaged RAR5 archive using its inline recovery record. */
export async function repairWithRar5(inputPath: string, outputPath: string): Promise<boolean> {
  const dir = path.dirname(inputPath);
  const name = path.basename(inputPath);
  const result = await runRar(["r", "-y", inputPath], { cwd: dir });

  const fixed = path.join(dir, `fixed.${name}`);
  const rebuilt = path.join(dir, `rebuilt.${name}`);
  const produced = fs.existsSync(fixed) ? fixed : fs.existsSync(rebuilt) ? rebuilt : null;

  if (produced) {
    fs.rmSync(outputPath, { force: true });
    fs.renameSync(produced, outputPath);
    // `r` exits 3 when the record could not save every member, even though
    // it wrote a usable reconstruction. Keep the output and report success,
    // like the previous binding's boolean result.
    return true;
  }

  if (result.code === 0) {
    // The archive is already intact (the CLI prints "All OK" and writes
    // nothing). Produce the copy the caller expects.
    fs.copyFileSync(inputPath, outputPath);
    return false;
  }

  throw cliFailure("repair", result);
}

/**
 * Rebuild missing volumes of a multi-volume RAR5 set from its `.rev`
 * recovery volumes (WinRAR `rc` / `rar rc` equivalent). `firstVolume` is the
 * path of `name.part1.rar`; returns the paths of all volumes produced.
 */
export async function rebuildMissingVolumesWithRar5(firstVolume: string): Promise<string[]> {
  const dir = path.dirname(firstVolume);
  const missing = missingVolumeNumbers(firstVolume);
  const result = await runRar(["rc", "-y", firstVolume], { cwd: dir });

  const rebuilt = missing
    .map((n) => volumePath(firstVolume, n))
    .filter((p): p is string => p !== null && fs.existsSync(p));

  if (result.code !== 0 && rebuilt.length === 0) {
    throw cliFailure("rebuild-volumes", result);
  }
  return rebuilt;
}

function volumePath(firstVolume: string, number: number): string | null {
  const dir = path.dirname(firstVolume);
  const base = path.basename(firstVolume).replace(/\.part1\.rar$/i, "");
  if (!/\.part1\.rar$/i.test(path.basename(firstVolume))) return null;
  return path.join(dir, `${base}.part${number}.rar`);
}

function missingVolumeNumbers(firstVolume: string): number[] {
  const dir = path.dirname(firstVolume);
  const base = path.basename(firstVolume).replace(/\.part1\.rar$/i, "");
  const present = new Set<number>();
  let max = 1;
  const re = new RegExp(`^${base.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\.part(\\d+)\\.rar$`, "i");
  for (const name of fs.readdirSync(dir)) {
    const m = name.match(re);
    if (!m) continue;
    const n = parseInt(m[1], 10);
    present.add(n);
    if (n > max) max = n;
  }
  const missing: number[] = [];
  for (let n = 1; n <= max; n++) if (!present.has(n)) missing.push(n);
  return missing;
}

export async function compressWithRar5(
  options: CompressOptions,
  progress?: ProgressLike,
  token?: TokenLike,
  excludePatterns?: string[],
): Promise<void> {
  const prog: ProgressLike = withStage(progress ?? { report: () => {} }, "compress");

  const singleTarget = options.targets.length === 1;
  const targetNames = new Set(options.targets.map((tg) => path.basename(tg.fsPath)));
  const filteredExcludes = (excludePatterns ?? []).filter((p) => {
    if (!singleTarget) return true;
    const stripped = p.replace(/^(\*\*\/)+/, "");
    return !targetNames.has(stripped);
  });

  const entries = collectEntries(options.targets, filteredExcludes);
  if (entries.length === 0) {
    throw new Error("No files to archive (all targets excluded)");
  }

  // Drop whole targets that the excludes cover, then add each remaining
  // target from its own parent directory so the CLI stores exactly its
  // basename (and the tree below it), matching the previous binding.
  const exclusions = prepareExclusions(filteredExcludes);
  const keptTargets = options.targets.filter(
    (tg) => filteredExcludes.length === 0 || !isTargetExcluded(tg.fsPath, exclusions),
  );
  if (keptTargets.length === 0) {
    throw new Error("No files to archive (all targets excluded)");
  }

  const total = totalBytes(entries);
  const totalFiles = entries.filter((e) => e.kind === "file").length;
  logger.info({
    event: "rar5.compress.start",
    format: options.format.label,
    files: entries.length,
    level: mapLevel(options.level),
    totalBytes: total,
    encrypted: Boolean(options.password),
    volumes: Boolean(options.volumeSize),
  });

  const volumeSize = options.volumeSize ? Math.floor(parseSize(options.volumeSize, 0)) : 0;
  // The caller may place the archive in a new folder (e.g. the volume wizard
  // saves into <workspace>/<name>/); the other engines create it, so match.
  fs.mkdirSync(path.dirname(options.outputPath), { recursive: true });

  const args = writeSwitches({
    level: mapLevel(options.level),
    password: options.password || undefined,
    dictSize: options.dictSize || undefined,
    solid: options.solid ?? undefined,
    quickOpen: options.quickOpen ?? undefined,
    blake2: options.blake2 ?? undefined,
    threads: options.threads ?? undefined,
    saveCtime: options.saveCtime ?? undefined,
    saveAtime: options.saveAtime ?? undefined,
    timePrecisionSeconds: options.timePrecisionSeconds ?? undefined,
    saveOwner: options.saveOwner ?? undefined,
    saveStreams: options.saveStreams ?? undefined,
  });
  if (options.encryptHeaders && options.password) args.push("-hp");
  if (volumeSize > 0) args.push(`-v${volumeSize}b`);
  if ((options.recoveryPercent ?? 0) > 0) args.push(`-rr${options.recoveryPercent}`);
  const excludeMasks = toRarExcludeMasks(filteredExcludes);
  for (const mask of excludeMasks) args.push(`-x${mask}`);

  cleanupPartialOutput(options.outputPath);

  let lastPct = -1;
  const reportPct = (pct: number) => {
    if (pct <= 0 || pct <= lastPct) return;
    const delta = pct - (lastPct < 0 ? 0 : lastPct);
    lastPct = pct;
    prog.report({ message: `${pct}%`, increment: delta });
  };
  const meter = new ProgressMeter(totalFiles, reportPct);

  try {
    for (const target of keptTargets) {
      const cwd = path.dirname(target.fsPath);
      const name = argName(path.basename(target.fsPath));
      const result = await runRar(["a", ...args, options.outputPath, name], {
        cwd,
        password: options.password || undefined,
        token,
        onStdout: (chunk) => meter.push(chunk),
      });
      if (result.code !== 0) throw cliFailure("compress", result);
      if (token?.isCancellationRequested) throw new CancelledError();
    }
  } catch (err) {
    cleanupPartialOutput(options.outputPath);
    throw err;
  }

  // Recovery volumes are generated after the whole set exists: the binding
  // used to cap `recoveryVolumeCount` at the data-volume count, while the CLI
  // creates the requested number even above it. Deferring also avoids
  // rebuilding the .rev files on every appended target.
  await createRecoveryVolumes(options, volumeSize);

  reportPct(100);
}

/** Count the data volumes of an archive set (`out.partN.rar`). */
function dataVolumeCount(outputPath: string): number {
  const dir = path.dirname(outputPath);
  const base = path.basename(outputPath);
  if (!/\.rar$/i.test(base)) return fs.existsSync(outputPath) ? 1 : 0;
  const stem = base.replace(/\.rar$/i, "").replace(/\.part\d+$/i, "");
  const re = new RegExp(`^${stem.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\.part(\\d+)\\.rar$`, "i");
  let max = 0;
  try {
    for (const name of fs.readdirSync(dir)) {
      const m = name.match(re);
      if (m) max = Math.max(max, parseInt(m[1], 10));
    }
  } catch {
    return 0;
  }
  if (max > 0) return max;
  return fs.existsSync(outputPath) ? 1 : 0;
}

/** Create `.rev` recovery volumes once the final data-volume set is known. */
async function createRecoveryVolumes(options: CompressOptions, volumeSize: number): Promise<void> {
  const count = options.recoveryVolumeCount ?? 0;
  const percent = options.recoveryVolumesPercent ?? 0;
  if (volumeSize <= 0 || (count <= 0 && percent <= 0)) return;
  const volumes = dataVolumeCount(options.outputPath);
  if (volumes <= 1) return;
  const spec = percent > 0 ? `${percent}%` : `${Math.min(count, volumes)}`;
  const result = await runRar(["rv", "-y", options.outputPath, spec]);
  if (result.code !== 0) throw cliFailure("recovery-volumes", result);
}

/** A leading `@` would be treated as a list file and `-` as a switch. */
function argName(base: string): string {
  return `./${base}`;
}

/** List the member names of a RAR5 archive (for directory expansion). */
export async function listRar5Entries(archivePath: string, password?: string): Promise<string[]> {
  return (await listRar5EntriesDetailed(archivePath, password)).map((e) => e.name);
}

/** List the members of a RAR5 archive with sizes and methods. */
export async function listRar5EntriesDetailed(
  archivePath: string,
  password?: string,
): Promise<Rar5EntryInfo[]> {
  // The CLI lists only the named volume unless asked; auto-volumes emits one
  // partial block per volume for members that span a boundary, so keep the
  // first record per member name on split sets.
  const multiVolume = /\.part\d+\.rar$/i.test(archivePath) || /\.r\d{2}$/i.test(archivePath);
  const args = ["lt", "-y"];
  if (multiVolume) args.push("--auto-volumes");
  if (password) args.push("-p");
  args.push(archivePath);
  const result = await runRar(args, { password: password || undefined });
  if (result.code !== 0) throw cliFailure("list", result);
  const entries = parseTechnicalListing(result.stdout);
  if (!multiVolume) return entries;
  const seen = new Set<string>();
  return entries.filter((e) => {
    if (seen.has(e.name)) return false;
    seen.add(e.name);
    return true;
  });
}

function parseTechnicalListing(text: string): Rar5EntryInfo[] {
  const entries: Rar5EntryInfo[] = [];
  let current: Rar5EntryInfo | null = null;

  const push = () => {
    if (!current) return;
    if (current.isDir) current.name = current.name.replace(/\/*$/, "/");
    entries.push(current);
    current = null;
  };

  for (const raw of text.split(/\r?\n/)) {
    const line = raw;
    const name = /^\s*Name:\s?(.*)$/.exec(line);
    if (name) {
      push();
      current = {
        name: name[1].trim().replace(/\\/g, "/"),
        size: 0,
        packedSize: 0,
        method: 0,
        isDir: false,
        mtime: 0,
      };
      continue;
    }
    if (!current) continue;
    const type = /^\s*Type:\s*(\S+)/.exec(line);
    if (type) {
      current.isDir = /^dir/i.test(type[1]);
      continue;
    }
    const size = /^\s*Size:\s*(\d+)/.exec(line);
    if (size) {
      current.size = parseInt(size[1], 10);
      continue;
    }
    const packed = /^\s*Packed size:\s*(\d+)/.exec(line);
    if (packed) {
      current.packedSize = parseInt(packed[1], 10);
      continue;
    }
    const modified = /^\s*Modified:\s*(.*)$/.exec(line);
    if (modified) {
      current.mtime = parseRarTime(modified[1].trim());
      continue;
    }
    const compression = /\s-m(\d+)(?:\s|$)/.exec(line);
    if (compression) current.method = parseInt(compression[1], 10);
  }
  push();
  return entries;
}

/** `2026-12-14 22:12:07,131592000` (local time) → Unix seconds. */
function parseRarTime(text: string): number {
  const m = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})/.exec(text);
  if (!m) return 0;
  const [, y, mo, d, h, mi, s] = m;
  const ms = new Date(
    parseInt(y, 10),
    parseInt(mo, 10) - 1,
    parseInt(d, 10),
    parseInt(h, 10),
    parseInt(mi, 10),
    parseInt(s, 10),
  ).getTime();
  return Number.isFinite(ms) ? Math.floor(ms / 1000) : 0;
}

/**
 * Extract a RAR5 archive into a directory using the rar-rs CLI (fully
 * streaming, so arbitrarily large members work; RAR7 v70 members are
 * accepted with `maxDictSize: 0`).
 */
export async function extractWithRar5(
  archivePath: string,
  destPath: string,
  password: string,
  opts: ExtractRar5Options = {},
  token?: TokenLike,
): Promise<void> {
  fs.mkdirSync(destPath, { recursive: true });
  const args = [opts.flat ? "e" : "x", "-y", "-o+", `-op${destPath}`];
  if (password) args.push("-p");
  if (opts.maxDictSize && opts.maxDictSize > 0) args.push(`-mdx${opts.maxDictSize}b`);
  args.push(archivePath);

  const result = await runRar(args, { password: password || undefined, token });
  if (result.code !== 0) throw cliFailure("extract", result);
  if (token?.isCancellationRequested) throw new CancelledError();
}

/**
 * Expand an archive-view selection into exact member names: a selected
 * directory matches itself and every member under its `dir/` prefix; a
 * selected file matches its exact member name.
 */
export function expandRarSelection(allNames: string[], selected: string[]): string[] {
  const names = new Set<string>();
  for (const sel of selected) {
    const norm = sel.replace(/\\/g, "/").replace(/^\/+/, "");
    if (norm === "") continue;
    if (names.has(norm)) continue;
    if (allNames.includes(norm)) {
      names.add(norm);
      continue;
    }
    const prefix = norm.endsWith("/") ? norm : `${norm}/`;
    let matched = 0;
    for (const n of allNames) {
      if (n.startsWith(prefix)) {
        names.add(n);
        matched++;
      }
    }
    if (matched === 0) {
      // A directory entry that carries no children is itself a member.
      names.add(norm);
    }
  }
  return [...names];
}

/**
 * Append local files/folders to an existing single-volume RAR5 archive
 * without rebuilding it. The CLI's `a` command preserves existing members
 * and rewrites only the trailing quick-open/recovery/end blocks.
 */
export async function appendWithRar5(
  archivePath: string,
  localPaths: string[],
  targetDir: string,
  password: string,
  excludePatterns: string[],
  progress?: ProgressLike,
  token?: TokenLike,
): Promise<void> {
  const prog: ProgressLike = withStage(progress ?? { report: () => {} }, "append");
  const excluded = prepareExclusions(excludePatterns);
  const kept = localPaths.filter(
    (p) => excludePatterns.length === 0 || !isTargetExcluded(p, excluded),
  );
  const entries = collectEntries(
    kept.map((p) => ({ fsPath: p })),
    excludePatterns,
  );
  if (entries.length === 0) {
    throw new Error("No files to add (all targets excluded)");
  }

  const prefix = targetDir ? targetDir.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "") : "";
  const args = writeSwitches({
    level: mapLevel(currentCompressionLevel()),
    password: password || undefined,
  });
  if (prefix) args.push(`-ap${prefix}`);
  for (const mask of toRarExcludeMasks(excludePatterns)) args.push(`-x${mask}`);

  const totalFiles = entries.filter((e) => e.kind === "file").length;
  let lastPct = -1;
  const reportPct = (pct: number) => {
    if (pct <= 0 || pct <= lastPct) return;
    const delta = pct - (lastPct < 0 ? 0 : lastPct);
    lastPct = pct;
    prog.report({ message: `${pct}%`, increment: delta });
  };
  const meter = new ProgressMeter(totalFiles, reportPct);

  for (const localPath of kept) {
    const cwd = path.dirname(localPath);
    const name = argName(path.basename(localPath));
    const result = await runRar(["a", ...args, archivePath, name], {
      cwd,
      password: password || undefined,
      token,
      onStdout: (chunk) => meter.push(chunk),
    });
    if (result.code !== 0) throw cliFailure("append", result);
    if (token?.isCancellationRequested) throw new CancelledError();
  }
  reportPct(100);
}

/**
 * Delete members from a RAR5 archive without rebuilding it. Directories in
 * the selection are expanded to all members below them via
 * {@link expandRarSelection}. Returns the number of deleted entries.
 */
export async function deleteWithRar5(
  archivePath: string,
  selectedPaths: string[],
  password: string,
): Promise<number> {
  const before = await listRar5EntriesDetailed(archivePath, password);
  const names = expandRarSelection(
    before.map((e) => e.name),
    selectedPaths,
  );
  if (names.length === 0) {
    throw new Error("No members match the selection");
  }

  const args = ["d", "-y"];
  if (password) args.push("-p");
  args.push(archivePath, ...names);
  const result = await runRar(args, { password: password || undefined });
  if (result.code !== 0) throw cliFailure("delete", result);

  const reported = /Deleted\s+(\d+)\s+file/i.exec(result.stdout);
  const deleted = reported ? parseInt(reported[1], 10) : 0;

  // WinRAR leaves the archive when only directory entries remain, but the
  // previous binding treated "no file members left" as "archive gone" — and
  // the delete-everything flow relies on that. Match the old behaviour: drop
  // the archive (and its volume/recovery tail) when no file member survives.
  let after: Rar5EntryInfo[] | null = null;
  try {
    after = await listRar5EntriesDetailed(archivePath, password);
  } catch {
    // The CLI removed the archive itself.
    return deleted || before.length;
  }
  if (after.every((e) => e.isDir)) {
    cleanupPartialOutput(archivePath);
    try {
      fs.rmSync(archivePath, { force: true });
    } catch {
      // Best effort.
    }
    return deleted || before.length;
  }
  return deleted || before.length - after.length;
}
