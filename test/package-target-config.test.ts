/**
 * Config sanity for per-target packaging: the target table must cover all six
 * desktop targets with a native 7zz dir and a rar-rs CLI triple, and the
 * generated `.vscodeignore` for a target must drop the blanket 7zz re-include
 * and exclude every other target's binaries while keeping the WASM fallback.
 * The CI build runs `scripts/verify-targets.mjs` on the real VSIXes; these
 * checks catch a target-table typo without building anything.
 */
import { describe, it, expect } from "vitest";
import * as fs from "fs";
import * as path from "path";
import {
  RAR5_TRIPLES,
  TARGETS,
  TARGET_NAMES,
  buildTargetIgnore,
} from "../scripts/package-target.mjs";
import { TARGET_ASSETS } from "../scripts/install-rar5-platforms.mjs";

const ROOT = path.join(__dirname, "..");
const IGNORE = fs.readFileSync(path.join(ROOT, ".vscodeignore"), "utf8");

describe("package-target target table", () => {
  it("covers every desktop VS Code target", () => {
    expect([...TARGET_NAMES].sort()).toEqual(
      ["win32-x64", "win32-arm64", "linux-x64", "linux-arm64", "darwin-arm64", "darwin-x64"].sort(),
    );
  });

  it("maps each target to its own 7zz dir and a published rar5 triple", () => {
    for (const name of TARGET_NAMES) {
      const target = TARGETS[name];
      expect(target.sevenZip, `${name} 7zz dir`).toBe(name);
      expect(target.rar5).toHaveLength(1);
      const triple = target.rar5[0];
      expect(TARGET_ASSETS[triple], `${name} rar5 triple ${triple}`).toBeTruthy();
      expect(RAR5_TRIPLES).toContain(triple);
    }
  });
});

describe("package-target .vscodeignore generation", () => {
  it("keeps only the requested target's 7zz and rar5 binaries plus WASM", () => {
    for (const name of TARGET_NAMES) {
      const target = TARGETS[name];
      const generated = buildTargetIgnore(IGNORE, target);

      // The blanket re-include would ship all six 7zz binaries.
      expect(generated).not.toContain("\n!node_modules/7zip-zstd-native/**\n");
      expect(generated).toContain(`# ── per-target build: ${name} 7zz ──`);
      expect(generated).toContain(
        `!node_modules/7zip-zstd-native/bin/${name}/7zz${name.startsWith("win32-") ? ".exe" : ""}`,
      );
      for (const other of TARGET_NAMES.filter((t) => t !== name)) {
        expect(generated).not.toContain(`/bin/${other}/`);
      }

      for (const triple of RAR5_TRIPLES) {
        const line = `vendor/rar5/${triple}/**`;
        if (target.rar5.includes(triple)) {
          expect(generated).not.toContain(line);
        } else {
          expect(generated).toContain(line);
        }
      }

      // WASM fallback and the universal license re-include survive the rewrite.
      expect(generated).toContain("!node_modules/7zip-zstd-wasm/**");
      expect(generated).toContain("!node_modules/7zip-zstd-native");
      expect(generated).toContain("!node_modules/@vscode/codicons");
    }
  });
});
