/**
 * Archive provider E2E tests — Smart Archiver
 *
 * Drives the host-provider dispatchers for RAR mutation (`addToArchive` /
 * `deleteFromArchive`) against the real rar-rs CLI: header-encrypted append,
 * multi-volume encrypted delete, and byte-level extraction checks.
 */

import * as fs from "fs";
import * as path from "path";
import { describe, expect, it } from "vitest";
import { addToArchive } from "../src/providers/archive/add";
import { deleteFromArchive } from "../src/providers/archive/delete";
import { compressWithRar5, extractWithRar5, listRar5Entries } from "../src/engines/rar5-engine";
import { gate } from "./gates";
import { tmpDir } from "./tmp";

const FORMAT = {
  label: "rar",
  description: "RAR5",
  canCreate: true,
  supportsEncryption: true,
};

describe.runIf(gate("rar5Cli"))("archive provider RAR operations (real CLI)", () => {
  it("appends into a header-encrypted archive and preserves encryption", async () => {
    const dir = tmpDir("sat_provadd-");
    try {
      const proj = path.join(dir, "proj");
      fs.mkdirSync(proj, { recursive: true });
      fs.writeFileSync(path.join(proj, "a.txt"), "original");
      const archive = path.join(dir, "enc.rar");
      await compressWithRar5({
        format: FORMAT,
        outputPath: archive,
        targets: [{ fsPath: proj }],
        password: "pw",
        encryptHeaders: true,
        level: 3,
      });

      const extra = path.join(dir, "extra");
      fs.mkdirSync(extra, { recursive: true });
      fs.writeFileSync(path.join(extra, "n.txt"), "appended");
      await addToArchive(archive, [extra], "proj", "pw");

      await expect(listRar5Entries(archive)).rejects.toThrow(/password|encrypted/i);
      const names = await listRar5Entries(archive, "pw");
      expect(names).toEqual(expect.arrayContaining(["proj/a.txt", "proj/extra/n.txt"]));

      const out = path.join(dir, "out");
      await extractWithRar5(archive, out, "pw");
      expect(fs.readFileSync(path.join(out, "proj", "a.txt"), "utf8")).toBe("original");
      expect(fs.readFileSync(path.join(out, "proj", "extra", "n.txt"), "utf8")).toBe("appended");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("deletes a folder from a header-encrypted multi-volume set", async () => {
    const dir = tmpDir("sat_provdel-");
    try {
      const proj = path.join(dir, "proj");
      fs.mkdirSync(path.join(proj, "keep"), { recursive: true });
      fs.mkdirSync(path.join(proj, "drop"), { recursive: true });
      fs.writeFileSync(path.join(proj, "keep", "a.txt"), "keep me");
      fs.writeFileSync(path.join(proj, "drop", "b.txt"), "drop me");
      fs.writeFileSync(path.join(proj, "big.bin"), require("crypto").randomBytes(100_000));
      const archive = path.join(dir, "vol.rar");
      await compressWithRar5({
        format: FORMAT,
        outputPath: archive,
        targets: [{ fsPath: proj }],
        password: "pw",
        encryptHeaders: true,
        level: 3,
        volumeSize: "32k",
      });
      const first = path.join(dir, "vol.part1.rar");
      expect(fs.existsSync(first)).toBe(true);
      expect(fs.readdirSync(dir).some((n) => /^vol\.part\d+\.rar$/i.test(n))).toBe(true);

      await deleteFromArchive(first, ["proj/drop"], "pw");

      const names = await listRar5Entries(first, "pw");
      expect(names).not.toContain("proj/drop/b.txt");
      expect(names).toContain("proj/keep/a.txt");

      const out = path.join(dir, "out");
      await extractWithRar5(first, out, "pw");
      expect(fs.readFileSync(path.join(out, "proj", "keep", "a.txt"), "utf8")).toBe("keep me");
      expect(fs.existsSync(path.join(out, "proj", "drop", "b.txt"))).toBe(false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
