/**
 * TAR writer — Smart Archiver VSCode Extension
 *
 * JS tar backend: streams a TAR archive to disk with node-tar's Pack,
 * never loading files into memory (bypasses WASM limits). Used by the
 * worker/WASM engine for wrapped formats (tar.gz / tar.zst / ...). The
 * system7z engine runs its own native backend (`7z a -ttar` with a
 * pre-walked @listfile); this module owns the shared pre-walk both
 * backends use.
 *
 * @module engines/tar-writer
 */

import * as fs from "fs";
import * as path from "path";
import * as os from "os";
import { spawn } from "child_process";
import { Pack } from "tar";
import { prepareExclusions, isPathExcluded, isTargetExcluded } from "../utils/exclude";
import { CancelledError, isCancellationError } from "../utils/cancellation";
import { logger } from "../utils/logger-core";
import { isSpecialEntry } from "../utils/security";
import { bundled7zPath } from "./bundled7z";
import { RUN7Z_TIMEOUT } from "../constants";
import type { TokenLike, ProgressLike } from "../utils/cancellation";

/**
 * Result of the cycle-safe, exclusion-aware pre-walk of one directory.
 */
export interface TarWalk {
  /** Absolute file paths (incl. symlinks-to-files), walk order. */
  files: string[];
  /** Absolute directory paths that were entered, walk order. */
  dirs: string[];
  /** Subset of dirs whose post-exclusion entries are empty. */
  emptyDirs: string[];
}

export function collectTarPaths(
  basePath: string,
  exclusions: ReturnType<typeof prepareExclusions>,
  token?: TokenLike,
): TarWalk {
  const files: string[] = [];
  const dirs: string[] = [];
  const emptyDirs: string[] = [];
  const stack = [basePath];
  // Real path of every directory we have entered, to break circular
  // symlinks (a link pointing at an ancestor) without dropping files.
  const visitedDirs = new Set<string>();
  while (stack.length > 0) {
    if (token?.isCancellationRequested) throw new CancelledError();
    const current = stack.pop()!;
    const real = fs.realpathSync(current);
    if (visitedDirs.has(real)) {
      // A symlink/junction loop closes back on an already-walked real
      // directory. Warn (like fs.maxDepth.reached): the cycle is skipped so
      // packing cannot recurse until the OS path limit.
      logger.warn({
        event: "tarWriter.cycleSkip",
        path: current,
        real,
        source: "collectTarPaths",
      });
      continue;
    }
    visitedDirs.add(real);
    const entries = fs.readdirSync(current, { withFileTypes: true });
    let sawEntry = false;
    for (const e of entries) {
      const full = path.join(current, e.name);
      const rel = path.relative(basePath, full).replace(/\\/g, "/");
      if (isPathExcluded(rel, exclusions)) continue;
      sawEntry = true;
      if (e.isDirectory()) {
        dirs.push(full);
        stack.push(full);
      } else if (e.isFile()) {
        files.push(full);
      } else if (e.isSymbolicLink()) {
        // Follow the link: a link to a directory is walked like a
        // directory, a link to a file is stored as its content. The packer
        // reads through the link, so the target's bytes land in the tar
        // while the archive stays WASM-7z compatible (no GNU type '2'
        // symlink entries). Broken links are skipped.
        let target: fs.Stats;
        try {
          target = fs.statSync(full);
        } catch {
          // Broken link — not packed. Informational: this is the expected
          // handling, not an error.
          logger.info({
            event: "tarWriter.brokenSkip",
            path: full,
            source: "collectTarPaths",
          });
          continue;
        }
        if (target.isDirectory()) {
          dirs.push(full);
          stack.push(full);
        } else if (isSpecialEntry(target)) {
          // A link to a FIFO/socket/device must not be packed: reading it
          // would block forever.
          logger.warn({
            event: "tarWriter.specialSkip",
            path: full,
            source: "collectTarPaths",
          });
        } else {
          files.push(full);
        }
      } else if (isSpecialEntry(e)) {
        logger.warn({
          event: "tarWriter.specialSkip",
          path: full,
          source: "collectTarPaths",
        });
      }
    }
    if (!sawEntry) emptyDirs.push(current);
  }
  return { files, dirs, emptyDirs };
}

/**
 * Pre-walk the inputs to estimate the tar's total on-disk byte size.
 * Mirrors the writer's semantics closely enough for progress estimation:
 * top-level entries are stat'd with symlink following (like the writer),
 * inner entries follow symlinks too (the writer dereferences them) and
 * honour the exclusion patterns.
 */
function computeTotalBytes(
  localPaths: readonly string[],
  exclusions: ReturnType<typeof prepareExclusions>,
  token?: TokenLike,
): number {
  const rootDir = path.dirname(localPaths[0]);
  let total = 0;
  for (const loc of localPaths) {
    if (token?.isCancellationRequested) throw new CancelledError();
    const st = fs.statSync(loc);
    if (!st.isDirectory()) {
      if (isSpecialEntry(st)) {
        logger.warn({ event: "tarWriter.specialSkip", path: loc, source: "computeTotalBytes" });
        continue;
      }
      total += st.size;
      continue;
    }
    const stack = [loc];
    const visitedDirs = new Set<string>();
    while (stack.length > 0) {
      const current = stack.pop()!;
      const real = fs.realpathSync(current);
      if (visitedDirs.has(real)) {
        logger.warn({
          event: "tarWriter.cycleSkip",
          path: current,
          real,
          source: "computeTotalBytes",
        });
        continue;
      }
      visitedDirs.add(real);
      const entries = fs.readdirSync(current, { withFileTypes: true });
      for (const e of entries) {
        const full = path.join(current, e.name);
        const rel = path.relative(rootDir, full).replace(/\\/g, "/");
        if (isPathExcluded(rel, exclusions)) continue;
        if (e.isDirectory()) {
          stack.push(full);
        } else if (e.isFile()) {
          total += fs.statSync(full).size;
        } else if (e.isSymbolicLink()) {
          let target: fs.Stats;
          try {
            target = fs.statSync(full);
          } catch {
            logger.info({
              event: "tarWriter.brokenSkip",
              path: full,
              source: "computeTotalBytes",
            });
            continue; // broken link — not packed
          }
          if (target.isDirectory()) {
            stack.push(full);
          } else if (isSpecialEntry(target)) {
            logger.warn({
              event: "tarWriter.specialSkip",
              path: full,
              source: "computeTotalBytes",
            });
          } else {
            total += target.size;
          }
        } else if (isSpecialEntry(e)) {
          logger.warn({
            event: "tarWriter.specialSkip",
            path: full,
            source: "computeTotalBytes",
          });
        }
      }
    }
  }
  return total;
}

function runBundled7zTar(
  binary: string,
  args: string[],
  cwd: string,
  token: TokenLike | undefined,
  onPct: (pct: number) => void,
): Promise<boolean> {
  return new Promise((resolve, reject) => {
    const proc = spawn(binary, args, {
      cwd,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let settled = false;
    let timedOut = false;
    const timeout = setTimeout(() => {
      timedOut = true;
      proc.kill();
    }, RUN7Z_TIMEOUT);
    const cancelSub = token?.onCancellationRequested?.(() => {
      proc.kill();
    });
    const handleData = (d: Buffer): void => {
      const m = d.toString("utf8").match(/(\d{1,3})%/);
      if (m) {
        const pct = parseInt(m[1], 10);
        if (pct > 0) onPct(pct);
      }
    };
    proc.stdout?.on("data", handleData);
    proc.stderr?.on("data", handleData);
    proc.on("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      cancelSub?.dispose?.();
      logger.warn({ event: "tarWriter.native7z.spawnFailed", err, binary });
      resolve(false);
    });
    proc.on("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      cancelSub?.dispose?.();
      if (token?.isCancellationRequested) {
        reject(new CancelledError());
        return;
      }
      if (timedOut) {
        logger.warn({ event: "tarWriter.native7z.timeout", timeoutMs: RUN7Z_TIMEOUT });
        resolve(false);
        return;
      }
      if (code === 0 || code === 1) {
        resolve(true);
        return;
      }
      logger.warn({ event: "tarWriter.native7z.nonzero", code });
      resolve(false);
    });
  });
}

/**
 * Create a PAX tar with the bundled native 7zz child process. Returns false
 * when the bundled binary is unavailable or fails, so callers can fall back
 * to the WASM engine. The input is pre-walked into explicit entries, keeping
 * exclusions and cycle-safe symlink handling identical to the WASM path.
 */
export async function createTarFileWithBundled7z(
  outputPath: string,
  localPaths: readonly string[],
  token?: TokenLike,
  excludePatterns: string[] = [],
  progress?: ProgressLike,
): Promise<boolean> {
  const binary = bundled7zPath();
  if (!binary) return false;
  if (localPaths.length === 0) {
    throw new Error("No files to add to TAR archive");
  }

  fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  const exclusions = prepareExclusions(excludePatterns);
  const targets =
    localPaths.length > 1
      ? localPaths.filter((loc) => !isTargetExcluded(loc, exclusions))
      : localPaths;
  if (targets.length === 0) {
    throw new Error("No files to add to TAR archive");
  }

  const groups = new Map<string, { parent: string; entries: string[] }>();
  const groupFor = (parent: string) => {
    let group = groups.get(parent);
    if (!group) {
      group = { parent, entries: [] };
      groups.set(parent, group);
    }
    return group;
  };
  for (const loc of targets) {
    if (token?.isCancellationRequested) throw new CancelledError();
    const st = fs.statSync(loc);
    if (isSpecialEntry(st)) {
      logger.warn({
        event: "tarWriter.specialSkip",
        path: loc,
        source: "createTarFileWithBundled7z",
      });
      continue;
    }
    const parent = path.dirname(loc);
    const rootName = path.basename(loc);
    if (!st.isDirectory()) {
      groupFor(parent).entries.push(rootName);
      continue;
    }
    const walk = collectTarPaths(loc, exclusions, token);
    const toRel = (p: string): string => {
      const rel = path.relative(loc, p).replace(/\\/g, "/");
      return rel ? `${rootName}/${rel}` : rootName;
    };
    const group = groupFor(parent);
    for (const d of walk.emptyDirs) group.entries.push(toRel(d));
    for (const f of walk.files) group.entries.push(toRel(f));
  }
  const tarGroups = [...groups.values()].filter((g) => g.entries.length > 0);
  if (tarGroups.length === 0) {
    throw new Error("No files to add to TAR archive");
  }

  const listDir = fs.mkdtempSync(path.join(os.tmpdir(), "sat_tarl_"));
  const totalBytes = progress ? computeTotalBytes(targets, exclusions, token) : 0;
  let reportedPct = 0;
  const reportPct = (pct: number): void => {
    if (!progress) return;
    const clamped = Math.min(99, Math.max(0, Math.floor(pct)));
    if (clamped > reportedPct) {
      progress.report({ message: `${clamped}%`, increment: clamped - reportedPct });
      reportedPct = clamped;
    }
  };
  let monitor: ReturnType<typeof setInterval> | null = null;
  try {
    if (fs.existsSync(outputPath)) fs.unlinkSync(outputPath);
    // 7z's tar step emits almost no percent lines while writing; monitor the
    // output file's growth so the pack stage still has a smooth progress bar.
    if (progress && totalBytes > 0) {
      monitor = setInterval(() => {
        try {
          const bytes = fs.statSync(outputPath).size;
          reportPct((bytes / totalBytes) * 100);
        } catch {
          // output not created yet
        }
      }, 25);
    }
    for (let i = 0; i < tarGroups.length; i++) {
      if (token?.isCancellationRequested) throw new CancelledError();
      const group = tarGroups[i];
      const listFile = path.join(listDir, `files-${i}.list`);
      fs.writeFileSync(listFile, group.entries.join("\r\n"));
      const args = ["a", "-mm=pax", "-ttar", outputPath, "@" + listFile];
      if (progress) args.splice(1, 0, "-bsp1");
      const ok = await runBundled7zTar(binary, args, group.parent, token, (pct) => {
        reportPct(((i + pct / 100) / tarGroups.length) * 100);
      });
      if (!ok) {
        try {
          fs.unlinkSync(outputPath);
        } catch {
          // best effort
        }
        return false;
      }
    }
    if (monitor) clearInterval(monitor);
    monitor = null;
    if (progress && reportedPct < 100) {
      progress.report({ message: "100%", increment: 100 - reportedPct });
    }
    return true;
  } catch (err) {
    try {
      fs.unlinkSync(outputPath);
    } catch {
      // best effort
    }
    if (isCancellationError(err)) throw err;
    logger.warn({ event: "tarWriter.native7z.failed", err });
    return false;
  } finally {
    if (monitor) clearInterval(monitor);
    try {
      fs.rmSync(listDir, { recursive: true, force: true });
    } catch {
      // best effort
    }
  }
}

export async function createTarFile(
  outputPath: string,
  localPaths: readonly string[],
  token?: TokenLike,
  excludePatterns: string[] = [],
  progress?: ProgressLike,
): Promise<void> {
  if (localPaths.length === 0) {
    throw new Error("No files to add to TAR archive");
  }

  fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  const exclusions = prepareExclusions(excludePatterns);
  // When several targets are selected, top-level entries matching an exclude
  // pattern (e.g. a co-selected node_modules folder beside src) are dropped,
  // matching the non-wrapped/system-7z paths. A single explicit target is
  // always kept even if its own name matches a pattern.
  const targets =
    localPaths.length > 1
      ? localPaths.filter((loc) => !isTargetExcluded(loc, exclusions))
      : localPaths;
  if (targets.length === 0) {
    throw new Error("No files to add to TAR archive");
  }
  const totalBytes = progress ? computeTotalBytes(targets, exclusions, token) : 0;

  // Pre-walk every target into an explicit entry list. Each target is stored
  // under its own basename (mirroring the non-wrapped engine), never relative
  // to the first target's parent — multiple workspace folders can live in
  // different parents (or even different drives), where a shared root would
  // produce "../" entries that tar/7z flatten into duplicate members.
  const entries: { sourcePath: string; archivePath: string }[] = [];
  const archiveByAbsolute = new Map<string, string>();
  const absKey = (p: string): string => {
    const abs = path.resolve(p);
    return process.platform === "win32" ? abs.replace(/\\/g, "/") : abs;
  };
  const pushEntry = (sourcePath: string, archivePath: string): void => {
    entries.push({ sourcePath, archivePath });
    archiveByAbsolute.set(absKey(sourcePath), archivePath);
  };
  for (const loc of targets) {
    if (token?.isCancellationRequested) throw new CancelledError();
    // statSync follows top-level symlinks: a link to a file is stored as
    // its content, a link to a directory is walked like a directory.
    const st = fs.statSync(loc);
    if (isSpecialEntry(st)) {
      // A top-level FIFO/socket/device has no readable content — packing
      // it would block forever. Skip it so the packer never waits on it.
      logger.warn({ event: "tarWriter.specialSkip", path: loc, source: "createTarFile" });
      continue;
    }
    const rootName = path.basename(loc);
    pushEntry(loc, rootName);
    if (st.isDirectory()) {
      const walk = collectTarPaths(loc, exclusions, token);
      const toRel = (full: string): string => {
        const rel = path.relative(loc, full).replace(/\\/g, "/");
        return rel ? `${rootName}/${rel}` : rootName;
      };
      for (const d of walk.dirs) pushEntry(d, toRel(d));
      for (const f of walk.files) pushEntry(f, toRel(f));
    }
  }

  let written = 0;
  let lastPct = 0;
  const reportProgress = () => {
    if (!progress || totalBytes <= 0) return;
    const pct = Math.min(99, Math.floor((written / totalBytes) * 100));
    if (pct > lastPct && pct > 0) {
      progress.report({ message: `${pct}%`, increment: pct - lastPct });
      lastPct = pct;
    }
  };

  const pack = new Pack({
    cwd: path.dirname(targets[0]),
    follow: true, // dereference symlinks → store the target's content
    portable: true, // omit uid/gid/uname — WASM-7z-clean headers
    noDirRecurse: true, // pack exactly the pre-walked entries
    // Absolute source paths work across parents/drives; rewrite each header
    // back to the target-relative archive path selected above.
    preservePaths: true,
    onWriteEntry: (entry) => {
      const mapped = archiveByAbsolute.get(entry.absolute);
      if (mapped === undefined) return;
      entry.path = entry.type === "Directory" ? `${mapped.replace(/\/+$/, "")}/` : mapped;
    },
  });
  // Byte-accurate progress: every streamed tar byte (headers + content).
  pack.on("data", (chunk: Buffer) => {
    written += chunk.length;
    reportProgress();
  });
  const stream = fs.createWriteStream(outputPath);
  pack.pipe(stream);
  const done = new Promise<void>((resolve, reject) => {
    stream.on("error", reject);
    stream.on("close", resolve);
    pack.on("error", reject);
  });
  const cancelSub = token?.onCancellationRequested?.(() => {
    if (!pack.destroyed) pack.destroy(new CancelledError());
  });
  try {
    for (const entry of entries) {
      if (token?.isCancellationRequested && !pack.destroyed) {
        pack.destroy(new CancelledError());
      }
      if (pack.destroyed) break;
      pack.add(entry.sourcePath);
    }
    if (!pack.destroyed) pack.end();
    await done;
  } finally {
    cancelSub?.dispose?.();
  }
}
