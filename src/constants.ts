/**
 * Constants — Smart Archiver VSCode Extension
 *
 * Single source of truth for all archive format metadata.
 * Every supported format is defined as one row in FORMAT_TABLE;
 * all derived exports (lists, sets, patterns) are computed from it.
 * To add or change a format, modify only FORMAT_TABLE.
 *
 * @module constants
 */

import type { FormatInfo } from "./types";
import * as path from "path";
import * as fs from "fs";

// ════════════════════════════════════════════════════════════════════
// Format table — one row per supported archive format
// ════════════════════════════════════════════════════════════════════

export interface FormatMeta {
  /** All file extensions mapped to this format (compound-first) */
  exts: string[];
  /** Display label for UI */
  label: string;
  /** Human-readable description */
  description: string;
  /** Can create (compress) this format */
  canCreate: boolean;
  /** Supports AES-256 encryption */
  supportsEncryption: boolean;
  /** Category: direct, wrapped (tar.zst, etc.), or special (WIM/RAR) */
  category: "direct" | "wrapped" | "stream" | "special";
  /** 7z callMain supports selective extraction with file paths */
  j7zSelective: boolean;
  /** Whether the format wraps a tar (tar.gz, .tgz etc.); requires two-step creation */
  wrapsTar: boolean;
  /** Inner tar compression extension when creating wrapped formats; null for non-wrapped */
  wrapCompression: string | null;
  /** Short-form aliases of `tar.<compression>` (e.g. .tgz = tar.gz) */
  shortAliases: Record<string, string>;
}

export const FORMAT_TABLE: FormatMeta[] = [
  {
    exts: [".7z"],
    label: "7z",
    description: "7-Zip — best compression ratio, AES-256 encryption, solid archive",
    canCreate: true,
    supportsEncryption: true,
    category: "direct",
    j7zSelective: true,
    wrapsTar: false,
    wrapCompression: null,
    shortAliases: {},
  },
  {
    exts: [".zip"],
    label: "zip",
    description: "ZIP — universal compatibility, AES-256 encryption",
    canCreate: true,
    supportsEncryption: true,
    category: "direct",
    j7zSelective: true,
    wrapsTar: false,
    wrapCompression: null,
    shortAliases: {},
  },
  {
    exts: [".tar"],
    label: "tar",
    description: "TAR — archive only, no compression (typically paired with gz/xz)",
    canCreate: true,
    supportsEncryption: false,
    category: "direct",
    j7zSelective: true,
    wrapsTar: false,
    wrapCompression: null,
    shortAliases: {},
  },
  {
    exts: [".gz"],
    label: "gz",
    description: "GZip — single-file compression (auto-wraps in TAR for folders)",
    canCreate: false,
    supportsEncryption: false,
    category: "stream",
    j7zSelective: true,
    wrapsTar: false,
    wrapCompression: null,
    shortAliases: {},
  },
  {
    exts: [".bz2"],
    label: "bz2",
    description: "BZip2 — high compression for single files (auto-wraps in TAR for folders)",
    canCreate: false,
    supportsEncryption: false,
    category: "stream",
    j7zSelective: true,
    wrapsTar: false,
    wrapCompression: null,
    shortAliases: {},
  },
  {
    exts: [".xz"],
    label: "xz",
    description: "XZ — high compression for single files (auto-wraps in TAR for folders)",
    canCreate: false,
    supportsEncryption: false,
    category: "stream",
    j7zSelective: true,
    wrapsTar: false,
    wrapCompression: null,
    shortAliases: {},
  },
  {
    exts: [".zst"],
    label: "zst",
    description: "Zstandard — single-file stream (extraction only)",
    canCreate: false,
    supportsEncryption: false,
    category: "stream",
    j7zSelective: true,
    wrapsTar: false,
    wrapCompression: null,
    shortAliases: {},
  },
  {
    exts: [".lz4"],
    label: "lz4",
    description: "LZ4 — single-file stream (extraction only)",
    canCreate: false,
    supportsEncryption: false,
    category: "stream",
    j7zSelective: true,
    wrapsTar: false,
    wrapCompression: null,
    shortAliases: {},
  },
  {
    exts: [".br"],
    label: "br",
    description: "Brotli — single-file stream (extraction only)",
    canCreate: false,
    supportsEncryption: false,
    category: "stream",
    j7zSelective: true,
    wrapsTar: false,
    wrapCompression: null,
    shortAliases: {},
  },
  {
    exts: [".lzma"],
    label: "lzma",
    description: "LZMA — single-file stream (extraction only)",
    canCreate: false,
    supportsEncryption: false,
    category: "stream",
    j7zSelective: true,
    wrapsTar: false,
    wrapCompression: null,
    shortAliases: {},
  },
  {
    exts: [".lz"],
    label: "lz",
    description: "Lzip — single-file stream (extraction only)",
    canCreate: false,
    supportsEncryption: false,
    category: "stream",
    j7zSelective: true,
    wrapsTar: false,
    wrapCompression: null,
    shortAliases: {},
  },
  {
    exts: [".tar.gz", ".tgz"],
    label: "tar.gz",
    description: "TAR + GZip — compressed archive with directory structure",
    canCreate: true,
    supportsEncryption: false,
    category: "wrapped",
    j7zSelective: false,
    wrapsTar: true,
    wrapCompression: "gz",
    shortAliases: { ".tgz": "tar.gz" },
  },
  {
    exts: [".tar.bz2", ".tbz2", ".tbz"],
    label: "tar.bz2",
    description: "TAR + BZip2 — high compression with directory structure",
    canCreate: true,
    supportsEncryption: false,
    category: "wrapped",
    j7zSelective: false,
    wrapsTar: true,
    wrapCompression: "bz2",
    shortAliases: { ".tbz2": "tar.bz2", ".tbz": "tar.bz2" },
  },
  {
    exts: [".tar.xz", ".txz"],
    label: "tar.xz",
    description: "TAR + XZ — best compression with directory structure",
    canCreate: true,
    supportsEncryption: false,
    category: "wrapped",
    j7zSelective: false,
    wrapsTar: true,
    wrapCompression: "xz",
    shortAliases: { ".txz": "tar.xz" },
  },
  {
    exts: [".tar.zst", ".tzst"],
    label: "tar.zst",
    description: "TAR + Zstandard — fast compression with directory structure",
    canCreate: true,
    supportsEncryption: false,
    category: "wrapped",
    j7zSelective: false,
    wrapsTar: true,
    wrapCompression: "zst",
    shortAliases: { ".tzst": "tar.zst" },
  },
  {
    exts: [".tar.lz", ".tlz"],
    label: "tar.lz",
    description: "TAR + Lzip — extraction only (creation unavailable in WASM)",
    canCreate: false,
    supportsEncryption: false,
    category: "wrapped",
    j7zSelective: false,
    wrapsTar: true,
    wrapCompression: "lz",
    shortAliases: { ".tlz": "tar.lz" },
  },
  {
    exts: [".tar.lzma"],
    label: "tar.lzma",
    description: "TAR + LZMA — extraction only (creation unavailable in WASM)",
    canCreate: false,
    supportsEncryption: false,
    category: "wrapped",
    j7zSelective: false,
    wrapsTar: true,
    wrapCompression: "lzma",
    shortAliases: {},
  },
  {
    exts: [".tar.lz4", ".tlz4"],
    label: "tar.lz4",
    description: "TAR + LZ4 — fast compression with directory structure",
    canCreate: true,
    supportsEncryption: false,
    category: "wrapped",
    j7zSelective: false,
    wrapsTar: true,
    wrapCompression: "lz4",
    shortAliases: { ".tlz4": "tar.lz4" },
  },
  {
    exts: [".tar.br", ".tbr"],
    label: "tar.br",
    description: "TAR + Brotli — high compression ratio with directory structure",
    canCreate: true,
    supportsEncryption: false,
    category: "wrapped",
    j7zSelective: false,
    wrapsTar: true,
    wrapCompression: "br",
    shortAliases: { ".tbr": "tar.br" },
  },
  {
    exts: [".rar"],
    label: "rar",
    description: "RAR5 — native creation with AES-256 encryption (no external tools)",
    canCreate: true,
    supportsEncryption: true,
    category: "special",
    j7zSelective: false,
    wrapsTar: false,
    wrapCompression: null,
    shortAliases: {},
  },
  {
    exts: [".wim"],
    label: "wim",
    description: "WIM — Windows Imaging Format",
    canCreate: true,
    supportsEncryption: false,
    category: "special",
    j7zSelective: true,
    wrapsTar: false,
    wrapCompression: null,
    shortAliases: {},
  },
  // ── Extraction-only formats (7z can read but not create) ──
  ...(
    [
      [".cab"],
      [".arj"],
      [".lzh"],
      [".chm"],
      [".msi"],
      [".vsix"],
      [".jar"],
      [".war"],
      [".ear"],
      [".apk"],
      [".aar"],
      [".whl"],
      [".nupkg"],
      [".xpi"],
      [".crx"],
      [".ipa"],
      [".z"],
      [".cpio"],
      [".rpm"],
      [".deb"],
      [".uha"],
      [".xar"],
      [".iso"],
      [".vhd"],
      [".vmdk"],
      [".fat"],
      [".ntfs"],
      [".squashfs"],
      [".dmg"],
      [".hfs"],
      [".apm"],
      [".mbr"],
      [".elf"],
      [".macho"],
      [".swf"],
      [".flv"],
    ] as const
  ).map(([ext]) => ({
    exts: [ext],
    label: ext.slice(1),
    description: `${ext} — extraction only`,
    canCreate: false,
    supportsEncryption: false,
    category: "special" as const,
    j7zSelective: false,
    wrapsTar: false,
    wrapCompression: null,
    shortAliases: {},
  })),
];

// ════════════════════════════════════════════════════════════════════
// Derived exports (backward-compatible with existing code)
// ════════════════════════════════════════════════════════════════════

/** All extensions that the extension can read/extract */
export const DECOMPRESS_EXTENSIONS: readonly string[] = FORMAT_TABLE.flatMap((f) => f.exts);

/** Compression wizard display order — most commonly used formats first. */
const COMPRESS_FORMAT_ORDER: readonly string[] = [
  "7z",
  "zip",
  "rar",
  "tar.zst",
  "tar.gz",
  "tar.xz",
  "tar",
  "gz",
  "xz",
  "bz2",
  "tar.bz2",
  "tar.lz4",
  "tar.br",
  "tar.lz",
  "tar.lzma",
  "wim",
];

/** Formats available for compression (canCreate === true) */
export const COMPRESS_FORMATS: FormatInfo[] = FORMAT_TABLE.filter((f) => f.canCreate)
  .map((f): FormatInfo => ({
    label: f.label,
    description: f.description,
    canCreate: f.canCreate,
    supportsEncryption: f.supportsEncryption,
  }))
  .sort((a, b) => {
    const ia = COMPRESS_FORMAT_ORDER.indexOf(a.label);
    const ib = COMPRESS_FORMAT_ORDER.indexOf(b.label);
    return (
      (ia < 0 ? COMPRESS_FORMAT_ORDER.length : ia) - (ib < 0 ? COMPRESS_FORMAT_ORDER.length : ib)
    );
  });

/**
 * Look up a creatable format by its label (e.g. "7z", "tar.gz").
 * Throws if the format is unknown or not creatable.
 */
export function lookupFormat(label: string): FormatInfo {
  const found = COMPRESS_FORMATS.find((f) => f.label === label);
  if (!found) {
    throw new Error(
      `Unknown or non-creatable format: "${label}". ` +
        `Available: ${COMPRESS_FORMATS.map((f) => f.label).join(", ")}`,
    );
  }
  return {
    label: found.label,
    description: found.description,
    canCreate: found.canCreate,
    supportsEncryption: found.supportsEncryption,
  };
}

/** Regex for RAR-family extensions (including multi-volume .r00–.r99) */
export { isRarExt } from "./utils/rar";

/**
 * Resolve the format list shown in the compress wizard.
 *
 * `order` is the user-configured whitelist (labels in display order);
 * unknown labels are ignored. An empty/undefined order falls back to the
 * default table order. The configured default format is always included
 * and pinned to the top, so it can never become unselectable.
 */
export function resolveCompressFormats(
  order: readonly string[] | undefined,
  defaultFormat: string,
  formats: readonly FormatInfo[] = COMPRESS_FORMATS,
): FormatInfo[] {
  const base =
    order && order.length > 0
      ? order
          .map((label) => formats.find((f) => f.label === label))
          .filter((f): f is FormatInfo => f !== undefined)
      : [...formats];
  const idx = base.findIndex((f) => f.label === defaultFormat);
  if (idx > 0) {
    const [def] = base.splice(idx, 1);
    base.unshift(def);
  } else if (idx < 0) {
    const def = formats.find((f) => f.label === defaultFormat);
    if (def) base.unshift(def);
  }
  return base;
}

/** Extensions that may contain encrypted data (7z/ZIP/RAR) */
export const ENCRYPTABLE_EXTS: readonly string[] = FORMAT_TABLE.filter(
  (f) => f.supportsEncryption,
).flatMap((f) => f.exts);

/** Compound extensions that take priority over simple path.extname() (long forms before short) */
export const COMPOUND_EXTS: readonly string[] = FORMAT_TABLE.filter((f) => f.wrapsTar).flatMap(
  (f) => f.exts,
);

/** Set of extensions where 7z supports selective extraction */
export const J7Z_SELECTIVE_EXTS: ReadonlySet<string> = new Set(
  FORMAT_TABLE.filter((f) => f.j7zSelective).flatMap((f) => f.exts),
);

/** Map short-form extension to canonical long-form (e.g. .tgz → .tar.gz) */
export const SHORT_EXT_MAP: ReadonlyMap<string, string> = new Map(
  FORMAT_TABLE.flatMap((f) => Object.entries(f.shortAliases)),
);

// ════════════════════════════════════════════════════════════════════
// Convenience lookups (pre-built for O(1) access)
// ════════════════════════════════════════════════════════════════════

const FORMAT_MAP = new Map<string, FormatMeta>();
for (const f of FORMAT_TABLE) {
  for (const ext of f.exts) {
    FORMAT_MAP.set(ext, f);
  }
}

const ENCRYPTABLE_EXTS_SET = new Set(ENCRYPTABLE_EXTS);

export function getFormatByExt(ext: string): FormatMeta | undefined {
  return FORMAT_MAP.get(ext.toLowerCase());
}

export function getFullExt(filePath: string): string {
  const lower = filePath.toLowerCase();

  // Split volumes: archive.7z.001 → .7z, archive.zip.002 → .zip
  const volMatch = lower.match(/\.(7z|zip|wim)\.\d+$/);
  if (volMatch) return volMatch[0].replace(/\.\d+$/, "");

  for (const ext of COMPOUND_EXTS) {
    if (lower.endsWith(ext)) return ext;
  }
  return path.extname(filePath).toLowerCase();
}

export function isSplitVolume(filePath: string): boolean {
  return (
    /\.(7z|zip|wim)\.\d+$/i.test(filePath) ||
    /\.part\d+\.rar$/i.test(filePath) ||
    /\.r\d{2}$/i.test(filePath)
  );
}

/**
 * For a split volume file like "archive.7z.001", returns the base archive
 * name "archive.7z". Returns null if not a recognised split-volume pattern.
 */
export function getSplitVolumeBase(fileName: string): string | null {
  // Standard split volumes: archive.7z.001, archive.zip.001, archive.wim.001
  const m = fileName.match(/(.+\.(?:7z|zip|wim))\.\d+$/i);
  if (m) return m[1];
  // RAR split volumes: archive.part1.rar
  const rarPart = fileName.match(/^(.+)\.part\d+\.rar$/i);
  if (rarPart) return rarPart[1];
  // RAR old-style: archive.r00
  const rarOld = fileName.match(/^(.+)\.r\d{2}$/i);
  if (rarOld) return rarOld[1];
  return null;
}

/**
 * Strip the split-volume number suffix (e.g. "archive.7z.001" → "archive.7z").
 * Returns the original path unchanged if no volume suffix is detected.
 */
export function removeVolumeSuffix(filePath: string): string {
  return filePath.replace(/\.\d+$/, "");
}

/**
 * For a 7z/zip/wim split volume like archive.7z.002, locates the first
 * volume (archive.7z.001) if it exists in the same directory.
 * Returns null if the .001 file does not exist.
 */
export function resolveSplitVolume(filePath: string): string | null {
  const base = getSplitVolumeBase(path.basename(filePath));
  if (!base) return null;
  const dir = path.dirname(filePath);
  const target = path.join(dir, base + ".001");
  return fs.existsSync(target) ? target : null;
}

/**
 * All data-volume files of an archive's multi-volume set, including the
 * given file; a one-element list for a plain single-file archive. Only the
 * data volumes are returned — `.rev` recovery volumes are never included.
 */
export function listArchiveVolumeFiles(filePath: string): string[] {
  const fileName = path.basename(filePath);
  const dir = path.dirname(filePath);
  const collect = (pattern: RegExp): string[] =>
    fs
      .readdirSync(dir)
      .filter((f) => pattern.test(f))
      .map((f) => path.join(dir, f));

  if (isSplitVolume(filePath)) {
    const base = getSplitVolumeBase(fileName);
    if (!base) return [filePath];

    const escapedBase = base.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

    if (/\.(7z|zip|wim)\.\d+$/i.test(fileName))
      return collect(new RegExp(`^${escapedBase}\\.\\d+$`));
    if (/\.part\d+\.rar$/i.test(fileName))
      return collect(new RegExp(`^${escapedBase}\\.part\\d+\\.rar$`, "i"));
    if (/\.r\d{2}$/i.test(fileName)) return collect(new RegExp(`^${escapedBase}\\.r\\d{2}$`, "i"));
    return [filePath];
  }

  // RAR main file (.rar) may have old-style .rNN continuation volumes
  if (/\.rar$/i.test(filePath)) {
    const base = path.basename(filePath, ".rar");
    const escapedBase = base.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const rnnVols = collect(new RegExp(`^${escapedBase}\\.r\\d{2}$`, "i"));
    if (rnnVols.length > 0) return [filePath, ...rnnVols];
    const partVols = collect(new RegExp(`^${escapedBase}\\.part\\d+\\.rar$`, "i"));
    if (partVols.length > 0) return [filePath, ...partVols];
  }

  return [filePath];
}

export function isWrappedFormat(ext: string): boolean {
  const f = getFormatByExt(ext);
  return f?.wrapsTar ?? false;
}

export function getWrapExtension(ext: string): string {
  const f = getFormatByExt(ext);
  return f?.wrapCompression ?? "";
}

export function isEncryptableExt(ext: string): boolean {
  return ENCRYPTABLE_EXTS_SET.has(ext.toLowerCase());
}

// ── Noisy directory patterns (collapsed by default in preview) ─────

export const NOISY_DIR_PATTERNS = [
  // JavaScript / Node
  "node_modules",
  ".npm",
  ".yarn",
  // Python
  ".venv",
  "venv",
  "__pycache__",
  ".pytest_cache",
  ".mypy_cache",
  ".tox",
  ".eggs",
  "site-packages",
  // VCS
  ".git",
  ".svn",
  ".hg",
  // Build outputs
  "dist",
  "build",
  "target",
  "out",
  "output",
  ".next",
  ".nuxt",
  ".output",
  ".svelte-kit",
  // IDE / editors
  ".idea",
  ".vscode",
  ".vs",
  // Coverage / testing
  "coverage",
  ".nyc_output",
  // Cache
  ".cache",
  ".turbo",
  ".parcel-cache",
  // Other dependency dirs
  "vendor",
  "bower_components",
  // Infrastructure
  ".terraform",
];

// ── Default compression exclude patterns ────────────────────────────

export const COMPRESS_EXCLUDE_DEFAULTS = NOISY_DIR_PATTERNS;

// ── Shared operational constants ────────────────────────────────────

/** Codec compression/decompression chunk size (50 MB) */
export const CODEC_CHUNK = 50 * 1024 * 1024;
/** VFS I/O chunk size (100 MB) */
export const VFS_CHUNK = 100 * 1024 * 1024;
/** Max collision resolution retries for unique path generation */
export const MAX_COLLISION_RETRIES = 999;
/** spawnSync timeout for binary detection (ms) */
export const BINARY_DETECT_TIMEOUT = 5000;
/** default spawnCapture timeout (ms) */
export const SPAWN_CAPTURE_TIMEOUT = 30_000;
/** default run7z timeout (ms) — compression / extraction */
export const RUN7Z_TIMEOUT = 600_000;
/** Hard cap on child-process stdout/stderr capture (system 7z) */
export const CHILD_CAPTURE_MAX_BYTES = 500 * 1024 * 1024;
/** spawnSync maxBuffer for codec CLI probing (zstd) */
export const CODEC_SPAWN_MAX_BUFFER = 512 * 1024 * 1024;
/** spawnSync timeout for codec CLI probing (zstd) */
export const CODEC_SPAWN_TIMEOUT_MS = 120_000;
/** Timeout for the system-7z archive test used to verify a password */
export const PASSWORD_VERIFY_TIMEOUT_MS = 15_000;
/** Worker: time to wait for a freshly spawned worker to report ready */
export const WORKER_READY_TIMEOUT_MS = 30_000;
/** Worker: JS-heap cap backstop (WASM memory is guarded separately) */
export const WORKER_JS_HEAP_CAP_MB = 4096;
/** Worker: delay before force-terminating after dispose/shutdown */
export const WORKER_TERMINATE_DELAY_MS = 1000;
/** Worker: default pool size and hard cap (single worker = serialized) */
export const WORKER_POOL_SIZE_DEFAULT = 1;
export const WORKER_POOL_SIZE_MAX = 2;

// ── Shared size/time limits (single source of truth) ───────────────

/** Default archive-file size limit (1 GiB) — matches package.json maxArchiveSize */
export const DEFAULT_MAX_ARCHIVE_SIZE = 1024 * 1024 * 1024;
/** Default extracted-total limit (10 GiB) — matches package.json maxExtractTotalSize */
export const DEFAULT_MAX_EXTRACT_TOTAL_SIZE = 10 * 1024 * 1024 * 1024;
/** Default worker RSS memory guard (MiB) — matches workerMemoryMb. Covers
 *  default-config extraction of multi-GB archives (the VFS holds the whole
 *  archive in worker RSS); raise it for near-maxExtractTotalSize extractions. */
export const WORKER_MEMORY_LIMIT_DEFAULT_MB = 8192;
/** Default compression level (0-9) — matches defaultCompressionLevel.
 *  Single source for EngineConfig and all engine-side fallbacks. */
export const DEFAULT_COMPRESSION_LEVEL = 5;
/** Default log-history byte budget (1 MiB ≈ thousands of records) — matches
 *  the logHistoryBytes setting. Bounds replay memory while keeping enough
 *  history to rebuild the output panel after a level change. */
export const DEFAULT_LOG_HISTORY_BYTES = 1024 * 1024;
/** Clamp bounds for the logHistoryBytes setting (64 KiB – 16 MiB) */
export const MIN_LOG_HISTORY_BYTES = 64 * 1024;
export const MAX_LOG_HISTORY_BYTES = 16 * 1024 * 1024;
/** Hard size cap for previewing a single archive entry (100 MB) */
export const MAX_PREVIEW_FILE_SIZE = 100 * 1024 * 1024;

// ── Persistent caches (preview + listing) ──────────────────────────

/** Hash algorithm for all cache keying / content indexing */
export const CACHE_HASH_ALGO = "sha256";
/** Staging suffix for atomic cache writes; leftovers are swept */
export const CACHE_TMP_EXT = ".tmp";
/** Entry-file suffix of listing snapshots (sweep filter) */
export const LISTING_CACHE_FILE_EXT = ".json";
/** Cache directory names inside globalStorage */
export const LISTING_CACHE_DIR = "listing-cache";
export const PREVIEW_CACHE_DIR = "preview-cache";
/** How often the caches are swept in a long-lived session */
export const DAILY_CACHE_SWEEP_MS = 24 * 60 * 60 * 1000;
/** Command palette ID for cache clearing (package.json contributes) */
export const CLEAR_CACHES_COMMAND = "yjdyamv.smart-archiver.clearCaches";
/** Settings section + keys for the preview-cache disk budget */
export const CONFIG_SECTION = "smart-archiver";
export const CONFIG_MAX_PREVIEW_MB = "cache.maxPreviewMB";
export const CONFIG_TTL_DAYS = "cache.ttlDays";
export const CONFIG_MAX_MB = "cache.maxMB";
export const CONFIG_MAX_FILES = "cache.maxFiles";
/** globalState key remembering the version that last wrote the caches */
export const CACHE_VERSION_KEY = "smartArchiveCacheVersion";
/** Grace period for cache teardown after deactivate: a live extension host
 *  within this window means disable/uninstall (clear caches); host exit
 *  (window close) or a re-activate (update/re-enable) keeps them. */
export const CACHE_TEARDOWN_DELAY_MS = 60 * 1000;
/** Worker RSS guard sampling: every Nth 7z print tick */
export const MEMORY_CHECK_EVERY_PRINT = 10;
/** Worker RSS guard sampling: every Nth VFS chunk copy */
export const MEMORY_CHECK_EVERY_CHUNKS = 32;
/** Inner-tar unwrap: max nesting depth */
export const UNWRAP_MAX_DEPTH = 3;
/** Inner-tar unwrap: max total tar files processed */
export const UNWRAP_MAX_TAR_FILES = 100;
/** TAR writer read/write buffer size (1 MB) */
export const TAR_IO_BUFFER = 1024 * 1024;

/**
 * File extensions treated as inner tars by the unwrap / preview paths.
 * Union of the per-module lists (decompress and modify previously
 * drifted: decompress lacked .tar.br/.tbr).
 */
export const TAR_INNER_PATTERNS = [
  ".tar",
  ".tar.gz",
  ".tar.bz2",
  ".tar.xz",
  ".tar.zst",
  ".tar.lz",
  ".tar.lzma",
  ".tar.lz4",
  ".tar.br",
  ".tgz",
  ".tbz2",
  ".tbz",
  ".txz",
  ".tzst",
  ".tlz",
  ".tlz4",
  ".tbr",
] as const;

// ── JS7z virtual-FS work directories ───────────────────────────────
// Single source of truth for the VFS paths the WASM engine uses as
// scratch space. All internal — never surfaced to the user.

/** Outer-layer extraction scratch dir (extract-selected, wrapped) */
export const VFS_TMP_X1 = "/_x1";
/** Inner-tar extraction scratch dir (extract-selected, wrapped) */
export const VFS_TMP_X2 = "/_x2";
/** Tar-extraction scratch dir (list wrapped / preview inner tar) */
export const VFS_TMP_LX = "/_lx";
/** Archive-extraction scratch dir (list wrapped) */
export const VFS_TMP_LS = "/_ls";
/** Preview extraction scratch dir */
export const VFS_TMP_PV = "/_pv";
/** Nested-archive unwrap scratch dir (preview) */
export const VFS_TMP_PV2 = "/_pv2";
/** Wrapped-format mutation scratch dir (extract outer layer) */
export const VFS_TMP_WRAP1 = "/_wrap1";
/** Inner-tar unwrap scratch dir (decompress) */
export const VFS_TMP_INNER_OUT = "/_inner_out";
/** Inner .tar file name used by wrapped-format mutations */
export const VFS_INNER_TAR = "/inner.tar";
