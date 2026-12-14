/**
 * check-updates.mjs unit tests — Smart Archiver
 *
 * Exercises the comparison/status logic with an injected fetchJson, so no
 * network is touched: a registry/API outage must never make these tests
 * flaky, and the "unavailable" degradation is itself asserted.
 *
 * The npm engines (7zip-zstd-native, snappy, 7zip-zstd-wasm) are read from
 * the installed tree, which the fixtures below materialise in a temp dir — the
 * same `<nodeModulesDir>/<pkg>/package.json` layout the real run uses. The
 * rar-rs CLI pin lives in scripts/lib/releases.mjs and is compared against its
 * GitHub release tag.
 *
 * @module test/check-updates
 */

import { describe, it, expect } from "vitest";
import * as fs from "fs";
import * as path from "path";
import { checkUpdates, hasUpdate } from "../scripts/check-updates.mjs";
import { RAR5_VERSION } from "../scripts/lib/releases.mjs";
import { tmpDir } from "./tmp";

/** Fetch stub: url prefix → value (or Error to simulate failure). */
function makeFetchJson(stubs: Record<string, unknown>) {
  return async (url: string) => {
    for (const [prefix, value] of Object.entries(stubs)) {
      if (url.startsWith(prefix)) {
        if (value instanceof Error) throw value;
        return value;
      }
    }
    throw new Error(`unexpected url: ${url}`);
  };
}

const githubUpstream = `https://api.github.com/repos/mcmilk/7-Zip-zstd/releases/latest`;
const npm7zNative = `https://registry.npmjs.org/7zip-zstd-native/latest`;
const npmSnappy = `https://registry.npmjs.org/snappy/latest`;
const npm7zz = `https://registry.npmjs.org/7zip-zstd-wasm/latest`;
const githubRar = `https://api.github.com/repos/yjdyamv/rar-rs/releases/latest`;

/** Upstream 7-Zip ZS tag the fixture package records in its `7zip` field. */
const UPSTREAM_TAG = "v26.05-v1.5.7-R1";

/** Versions the fixtures install unless a test overrides them. */
const INSTALLED = {
  "7zip-zstd-native": "26.5.0",
  snappy: "7.3.3",
  "7zip-zstd-wasm": "26.5.0",
};

/** Materialise a fake node_modules tree and return its path. */
function installedTree(versions: Record<string, string> = INSTALLED): string {
  const dir = tmpDir("checkupd-");
  for (const [pkg, version] of Object.entries(versions)) {
    const pkgDir = path.join(dir, ...pkg.split("/"));
    fs.mkdirSync(pkgDir, { recursive: true });
    const manifest: Record<string, unknown> = { name: pkg, version };
    // 7zip-zstd-native records the upstream source it was built from.
    if (pkg === "7zip-zstd-native") manifest["7zip"] = { upstreamTag: UPSTREAM_TAG };
    fs.writeFileSync(path.join(pkgDir, "package.json"), JSON.stringify(manifest));
  }
  return dir;
}

/** Every npm engine reports the fixture versions. */
function registryStubs({
  sevenZipNative = "26.5.0",
  snappy = "7.3.3",
  sevenZipWasm = "26.5.0",
  rar = `v${RAR5_VERSION}`,
} = {}) {
  return {
    [npm7zNative]: { version: sevenZipNative },
    [npmSnappy]: { version: snappy },
    [npm7zz]: { version: sevenZipWasm },
    [githubRar]: { tag_name: rar },
  };
}

describe("checkUpdates", () => {
  it("reports up-to-date when every pin matches its upstream", async () => {
    const fetchJson = makeFetchJson({
      [githubUpstream]: { tag_name: UPSTREAM_TAG },
      ...registryStubs(),
    });
    const results = await checkUpdates({ fetchJson, nodeModulesDir: installedTree() });
    expect(results.map((r) => r.key)).toEqual(["7-Zip ZS", "7zz", "rar5", "snappy"]);
    expect(results.map((r) => r.status)).toEqual(Array(4).fill("up-to-date"));
    expect(hasUpdate(results)).toBe(false);
  });

  it("flags a newer 7-Zip ZS native package", async () => {
    const fetchJson = makeFetchJson({ ...registryStubs({ sevenZipNative: "26.6.0" }) });
    const results = await checkUpdates({ fetchJson, nodeModulesDir: installedTree() });
    const seven = results.find((r) => r.key === "7-Zip ZS")!;
    expect(seven.status).toBe("update-available");
    expect(seven.current).toBe("26.5.0");
    expect(seven.latest).toBe("26.6.0");
    expect(seven.url).toBe("https://www.npmjs.com/package/7zip-zstd-native");
    expect(hasUpdate(results)).toBe(true);
  });

  it("warns when the native build's upstream source lags mcmilk/7-Zip-zstd", async () => {
    const fetchJson = makeFetchJson({
      [githubUpstream]: { tag_name: "v26.99" },
      ...registryStubs(),
    });
    const results = await checkUpdates({ fetchJson, nodeModulesDir: installedTree() });
    const seven = results.find((r) => r.key === "7-Zip ZS")!;
    expect(seven.status).toBe("mirror-behind-upstream");
    expect(hasUpdate(results)).toBe(true);
  });

  it("stays up-to-date when the upstream lag check is unreachable", async () => {
    const fetchJson = makeFetchJson({
      [githubUpstream]: new Error("network down"),
      ...registryStubs(),
    });
    const results = await checkUpdates({ fetchJson, nodeModulesDir: installedTree() });
    expect(results.find((r) => r.key === "7-Zip ZS")!.status).toBe("up-to-date");
  });

  it("flags a newer 7-Zip ZS WASM package", async () => {
    const fetchJson = makeFetchJson({ ...registryStubs({ sevenZipWasm: "26.6.0" }) });
    const results = await checkUpdates({ fetchJson, nodeModulesDir: installedTree() });
    const wasm = results.find((r) => r.key === "7zz")!;
    expect(wasm.status).toBe("update-available");
    expect(wasm.current).toBe("26.5.0");
    expect(wasm.latest).toBe("26.6.0");
    expect(wasm.url).toBe("https://www.npmjs.com/package/7zip-zstd-wasm");
  });

  it("flags a newer rar-rs CLI release", async () => {
    const fetchJson = makeFetchJson({ ...registryStubs({ rar: "v0.23.0" }) });
    const results = await checkUpdates({ fetchJson, nodeModulesDir: installedTree() });
    const rar5 = results.find((r) => r.key === "rar5")!;
    expect(rar5.status).toBe("update-available");
    expect(rar5.current).toBe(RAR5_VERSION);
    expect(rar5.latest).toBe("0.23.0");
    expect(rar5.url).toBe("https://github.com/yjdyamv/rar-rs/releases/tag/v0.23.0");
  });

  it("flags a newer snappy release against the installed version", async () => {
    const fetchJson = makeFetchJson({ ...registryStubs({ snappy: "7.5.0" }) });
    const results = await checkUpdates({ fetchJson, nodeModulesDir: installedTree() });
    const snappy = results.find((r) => r.key === "snappy")!;
    expect(snappy.status).toBe("update-available");
    expect(snappy.current).toBe("7.3.3");
    expect(snappy.latest).toBe("7.5.0");
  });

  it("reports a blocked snappy release (7.4.0) as blocked, not an update", async () => {
    const fetchJson = makeFetchJson({ ...registryStubs({ snappy: "7.4.0" }) });
    const results = await checkUpdates({ fetchJson, nodeModulesDir: installedTree() });
    const snappy = results.find((r) => r.key === "snappy")!;
    expect(snappy.status).toBe("blocked");
    expect(snappy.latest).toBe("7.4.0");
    expect(snappy.reason).toMatch(/snappy-wasm32-wasi/);
    expect(hasUpdate(results)).toBe(false);
  });

  it("degrades to unavailable per-check on network errors, without throwing", async () => {
    const fetchJson = makeFetchJson({
      [npm7zNative]: new Error("network down"),
      [npmSnappy]: new Error("network down"),
      [npm7zz]: new Error("network down"),
      [githubRar]: new Error("network down"),
    });
    const results = await checkUpdates({ fetchJson, nodeModulesDir: installedTree() });
    expect(results).toHaveLength(4);
    for (const r of results) expect(r.status).toBe("unavailable");
    expect(hasUpdate(results)).toBe(false);
  });

  it("tolerates a missing installed tree (npm engines report unavailable)", async () => {
    const fetchJson = makeFetchJson({ ...registryStubs() });
    const results = await checkUpdates({
      fetchJson,
      nodeModulesDir: path.join(tmpDir("checkupd-"), "does-not-exist"),
    });
    for (const key of ["7-Zip ZS", "7zz", "snappy"]) {
      expect(results.find((r) => r.key === key)!.status, key).toBe("unavailable");
    }
    // The rar-rs CLI pin does not depend on node_modules.
    expect(results.find((r) => r.key === "rar5")!.status).toBe("up-to-date");
  });
});
