/**
 * Brotli codec wrapper — Smart Archiver VSCode Extension
 *
 * Uses the bundled 7zz native binary (7-Zip ZS) and falls back to the WASM
 * engine when the bundled binary is unavailable or fails. Backend is
 * configurable via `smart-archiver.backend.brotli`:
 * - bundled (default): bundled native 7zz, WASM fallback
 * - wasm: always the WASM engine
 *
 * @module engines/brotli-codec
 */

import type { ProgressLike } from "../utils/cancellation";
import { DEFAULT_COMPRESSION_LEVEL } from "../constants";
import { logger } from "../utils/logger-core";
import {
  shouldUseWasmCodec,
  wasmCompress,
  wasmCompressFile,
  wasmDecompress,
  wasmDecompressFile,
} from "./js7z-codec";
import {
  nativeCompress,
  nativeCompressFile,
  nativeDecompress,
  nativeDecompressFile,
} from "./native-codec";

/** Injected config: brotliBackend setting. */
let brotliConfig: { backend?: string } = {};

/**
 * Inject the brotliBackend setting. Worker threads receive the setting at
 * init/reconfigure via engine-config.
 */
export function setBrotliConfig(config: { backend?: string }): void {
  brotliConfig = config;
}

function brotliWasmForced(): boolean {
  return shouldUseWasmCodec() || brotliConfig.backend === "wasm";
}

export async function brotliCompress(
  data: Uint8Array,
  level = DEFAULT_COMPRESSION_LEVEL,
): Promise<Uint8Array> {
  if (!brotliWasmForced()) {
    const nativeOut = await nativeCompress(data, "br", level);
    if (nativeOut) {
      logger.info({ event: "brotli.compress.native" });
      return nativeOut;
    }
  }
  logger.info({ event: "brotli.compress.wasm" });
  return wasmCompress(data, "br", level);
}

export async function brotliDecompress(data: Uint8Array): Promise<Uint8Array> {
  if (!brotliWasmForced()) {
    const nativeOut = await nativeDecompress(data, "br");
    if (nativeOut) {
      logger.info({ event: "brotli.decompress.native" });
      return nativeOut;
    }
  }
  logger.info({ event: "brotli.decompress.wasm" });
  return wasmDecompress(data, "br");
}

export async function brotliCompressFile(
  input: string,
  output: string,
  level: number,
  progress?: ProgressLike,
): Promise<void> {
  if (brotliWasmForced()) {
    logger.info({ event: "brotli.compress.wasm.forced" });
    await wasmCompressFile(input, output, "br", level, progress);
    return;
  }
  if (await nativeCompressFile(input, output, "br", level, progress)) {
    logger.info({ event: "brotli.compress.native.bundled" });
    return;
  }
  logger.info({ event: "brotli.compress.wasm" });
  await wasmCompressFile(input, output, "br", level, progress);
}

export async function brotliDecompressFile(input: string, output: string): Promise<void> {
  if (brotliWasmForced()) {
    logger.info({ event: "brotli.decompress.wasm.forced" });
    await wasmDecompressFile(input, output, "br");
    return;
  }
  if (await nativeDecompressFile(input, output, "br")) {
    logger.info({ event: "brotli.decompress.native.bundled" });
    return;
  }
  logger.info({ event: "brotli.decompress.wasm" });
  await wasmDecompressFile(input, output, "br");
}
