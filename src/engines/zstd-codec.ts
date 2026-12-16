/**
 * Zstd codec wrapper — Smart Archiver VSCode Extension
 *
 * Uses the bundled 7zz native binary (7-Zip ZS, zstd support) and falls back
 * to the WASM engine (7-Zip ZS, zstd support). No system zstd CLI and no
 * native Node addon are used: the bundled binary is fixed per extension
 * build, so its version and behaviour are predictable.
 *
 * NOTE: Node's built-in zlib zstd (v22.15+) was evaluated as a backend and
 * dropped: the API is still marked Experimental (Stability 1) on 22/24/26,
 * the documented `level` option is silently ignored by the runtime, and the
 * Electron node that VSCode actually runs builds zstd WITHOUT multithread
 * support (ZSTD_c_nbWorkers throws ERR_ZLIB_INITIALIZATION_FAILED), which
 * crashed every tar.zst creation in the real extension host.
 *
 * Decompression (in-memory) is handled by the bundled 7zz WASM engine
 * (parallel -mmt); archive-level decompression goes through 7zz as well.
 *
 * @module engines/zstd-codec
 */

import { logger } from "../utils/logger-core";
import type { ProgressLike } from "../utils/cancellation";
import { shouldUseWasmCodec, wasmCompress, wasmCompressFile, wasmDecompress } from "./js7z-codec";
import { nativeCompress, nativeCompressFile, nativeDecompress } from "./native-codec";

export async function zstdCompress(data: Uint8Array, level = 3): Promise<Uint8Array> {
  if (!shouldUseWasmCodec() && !zstdWasmForced()) {
    const nativeOut = await nativeCompress(data, "zst", level);
    if (nativeOut) {
      logger.info({ event: "zstd.compress.native" });
      return nativeOut;
    }
  }
  logger.info({ event: "zstd.compress.wasm" });
  return wasmCompress(data, "zst", level);
}

export async function zstdDecompress(data: Uint8Array): Promise<Uint8Array> {
  if (!shouldUseWasmCodec() && !zstdWasmForced()) {
    const nativeOut = await nativeDecompress(data, "zst");
    if (nativeOut) {
      logger.info({ event: "zstd.decompress.native" });
      return nativeOut;
    }
  }
  logger.info({ event: "zstd.decompress.wasm" });
  const result = await wasmDecompress(data, "zst");
  return result;
}

/** Injected config: zstdBackend setting. */
let zstdConfig: { zstdBackend?: string } = {};

/**
 * Inject the zstdBackend setting. Worker threads receive the setting at
 * init/reconfigure via engine-config.
 */
export function setZstdConfig(config: { zstdBackend?: string }): void {
  zstdConfig = config;
}

function zstdBackendSetting(): string {
  return zstdConfig.zstdBackend ?? "bundled";
}

/** True when the setting forces the WASM engine for zstd. */
function zstdWasmForced(): boolean {
  return zstdBackendSetting() === "wasm";
}

export function zstdCompressFile(
  input: string,
  output: string,
  level: number,
  progress?: ProgressLike,
): Promise<void> {
  if (shouldUseWasmCodec() || zstdWasmForced()) {
    logger.info({ event: "zstd.compress.wasm.forced" });
    return wasmCompressFile(input, output, "zst", level, progress);
  }

  logger.info({ event: "zstd.compress.native.bundled" });
  return fallbackNativeThenWasm(input, output, level, progress);
}

async function fallbackNativeThenWasm(
  input: string,
  output: string,
  level: number,
  progress?: ProgressLike,
): Promise<void> {
  if (await nativeCompressFile(input, output, "zst", level, progress)) return;
  logger.info({ event: "zstd.compress.wasm" });
  await wasmCompressFile(input, output, "zst", level, progress);
}
