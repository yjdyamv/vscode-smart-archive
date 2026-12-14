/**
 * snappy backend selection — Smart Archiver
 *
 * The snappy codec can run on the native Node binding or the WASM engine.
 * `smart-archiver.backend.snappy` (auto / native / wasm) is injected via
 * applyEngineConfig (the single config interface shared by host and worker);
 * the legacy env override (NAPI_RS_FORCE_WASI) still wins.
 * The integration case verifies the setting alone can force the WASM engine.
 */

import { afterEach, describe, expect, it } from "vitest";
import {
  resolveSnappyBackend,
  resetSnappyBindingCache,
  snappyCompress,
  snappyDecompress,
  type SnappyBackend,
} from "../src/engines/snappy-codec";
import { zstdCompress, zstdDecompress } from "../src/engines/zstd-codec";
import { lz4Compress, lz4Decompress } from "../src/engines/lz4-codec";
import { brotliCompress, brotliDecompress } from "../src/engines/brotli-codec";
import { applyEngineConfig, DEFAULT_ENGINE_CONFIG } from "../src/engines/engine-config";
import type { EngineConfig } from "../src/engines/worker/types";
import { gate } from "./gates";

const NOOP_WARN = { warn: () => {} };

function applyBackends(config: Partial<EngineConfig>): void {
  applyEngineConfig({ ...DEFAULT_ENGINE_CONFIG, ...config }, NOOP_WARN);
}

afterEach(async () => {
  applyBackends({});
  // Terminate the WASI worker threads the settings-change reset spawned:
  // a forgotten binding's emnapi workers throw an unhandled
  // `memory access out of bounds` after this file finishes (vitest then
  // exits 1 even though every test passed).
  await resetSnappyBindingCache();
  delete process.env.NAPI_RS_FORCE_WASI;
});

describe("snappy backend selection", () => {
  it("defaults to auto", () => {
    applyBackends({});
    expect(resolveSnappyBackend()).toBe("auto");
  });

  it("prefers NAPI_RS_FORCE_WASI over the setting", () => {
    applyBackends({ snappyBackend: "native" });
    process.env.NAPI_RS_FORCE_WASI = "error";
    expect(resolveSnappyBackend()).toBe("wasm");
  });

  it("honours the injected setting", () => {
    applyBackends({ snappyBackend: "native" });
    expect(resolveSnappyBackend()).toBe("native");
    applyBackends({ snappyBackend: "wasm" });
    expect(resolveSnappyBackend()).toBe("wasm");
    applyBackends({ snappyBackend: "bogus" as unknown as SnappyBackend });
    expect(resolveSnappyBackend()).toBe("auto");
  });
});

describe("backend integration", () => {
  it.runIf(gate("snappyWasm"))("snappy WASM backend round-trips via the setting", async () => {
    applyBackends({ snappyBackend: "wasm" });
    const data = Buffer.from("backend wasm ".repeat(64));
    const compressed = await snappyCompress(data);
    expect(compressed.length).toBeGreaterThan(0);
    const restored = await snappyDecompress(compressed);
    expect(Buffer.from(restored).equals(data)).toBe(true);
  });
});

describe("unified backend settings (sevenZ/zstd/brotli/lz4)", () => {
  const DATA = Buffer.from("unified backend ".repeat(64));

  it("zstdBackend 'wasm' round-trips (WASM forced, system + native skipped)", async () => {
    applyBackends({ zstdBackend: "wasm" });
    const compressed = await zstdCompress(DATA, 3);
    const restored = Buffer.from(await zstdDecompress(compressed));
    expect(restored).toEqual(DATA);
  });

  it("zstdBackend 'bundled' round-trips (system CLI skipped)", async () => {
    applyBackends({ zstdBackend: "bundled" });
    const compressed = await zstdCompress(DATA, 3);
    const restored = Buffer.from(await zstdDecompress(compressed));
    expect(restored).toEqual(DATA);
  });

  it("zstdBackend 'native' round-trips (system CLI forced)", async () => {
    applyBackends({ zstdBackend: "native" });
    const compressed = await zstdCompress(DATA, 3);
    const restored = Buffer.from(await zstdDecompress(compressed));
    expect(restored).toEqual(DATA);
  });

  it("lz4Backend 'wasm' round-trips (native skipped)", async () => {
    applyBackends({ lz4Backend: "wasm" });
    const compressed = await lz4Compress(DATA);
    const restored = Buffer.from(await lz4Decompress(compressed));
    expect(restored).toEqual(DATA);
  });

  it("brotliBackend 'wasm' round-trips", async () => {
    applyBackends({ brotliBackend: "wasm" });
    const compressed = await brotliCompress(DATA, 5);
    const restored = Buffer.from(await brotliDecompress(compressed));
    expect(restored).toEqual(DATA);
  });

  it("brotliBackend 'auto' round-trips via node:zlib", async () => {
    applyBackends({ brotliBackend: "auto" });
    const compressed = await brotliCompress(DATA, 5);
    const restored = Buffer.from(await brotliDecompress(compressed));
    expect(restored).toEqual(DATA);
  });
});
