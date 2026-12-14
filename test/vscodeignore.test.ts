/**
 * VSIX packaging whitelist tests — Smart Archiver VSCode Extension
 *
 * Verifies the VSIX packaging whitelist — the external runtime require chain
 * (7zz native/WASM, codicons) must stay re-included even though the rest of
 * node_modules is excluded.
 */

import { describe, it, expect } from "vitest";
import { readFileSync } from "fs";
import { resolve } from "path";

const ignore = readFileSync(resolve(__dirname, "../.vscodeignore"), "utf8");

const RUNTIME_REQUIRE_CHAIN = [
  "node_modules/7zip-zstd-wasm",
  "node_modules/7zip-zstd-native",
  "node_modules/@vscode/codicons",
];

describe(".vscodeignore runtime whitelist", () => {
  it("re-includes every module in the external runtime require chain", () => {
    for (const module of RUNTIME_REQUIRE_CHAIN) {
      expect(ignore, `missing whitelist entry for ${module}`).toContain(`!${module}`);
    }
  });

  it("still excludes the rest of node_modules", () => {
    expect(ignore).toContain("node_modules/");
  });
});
