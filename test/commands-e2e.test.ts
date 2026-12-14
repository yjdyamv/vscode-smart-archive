/**
 * Command end-to-end tests — Smart Archiver
 *
 * Drives the real command layer (compress / decompress / repair) through
 * the full seam: wizard UI on the scriptable vscode test double → real
 * engine dispatchers → in-process archive core → real WASM/binding. No
 * engine mocking here — the produced archives are verified with the
 * independent fixture oracle (raw 7zz CLI) or the bundled 7zz binary.
 */

import * as fs from "fs";
import * as path from "path";
import { randomBytes } from "crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as childProcess from "child_process";
import * as vscode from "vscode";
import {
  __quickPicks,
  __inputBoxes,
  __setSaveDialogResult,
  __setOpenDialogResult,
  __setConfig,
  __setWorkspaceFolders,
  __dialogs,
} from "./__mocks__/vscode";

import { j7zDecompress, j7zCompressDir } from "./helpers";
import { gate } from "./gates";
import { compressCommand } from "../src/commands/compress";
import { decompressCommand, decompressToCommand } from "../src/commands/decompress";
import { repairCommand } from "../src/commands/repair";
import { compressWithRar5, extractWithRar5, listRar5Entries } from "../src/engines/rar5-engine";
import { bundled7zPath } from "../src/engines/bundled7z";
import { tmpDir } from "./tmp";

interface Qp {
  items: { label: string; value?: unknown }[];
  type: (text: string) => void;
  accept: (item?: { label: string; value?: unknown }) => void;
}
function qp(nth: number): Qp {
  const pick = __quickPicks()[nth - 1] as unknown as Qp;
  expect(pick, `quick pick #${nth} not created`).toBeTruthy();
  return pick;
}

/** Answer an input box (the password/save-name prompts). */
function acceptInputBox(nth: number, value: string): void {
  const box = __inputBoxes()[nth - 1] as unknown as { accept: (v?: string) => void };
  expect(box, `input box #${nth} not created`).toBeTruthy();
  box.accept(value);
}

async function pickItem(p: Qp, item: { label: string; value?: unknown }): Promise<void> {
  p.accept(item);
  await Promise.resolve();
  await Promise.resolve();
}

async function pickByLabel(p: Qp, label: string): Promise<void> {
  const item = p.items.find((i) => i.label === label);
  expect(
    item,
    `option "${label}" not offered (got: ${p.items.map((i) => i.label).join(", ")})`,
  ).toBeTruthy();
  await pickItem(p, item!);
}

async function typeAndEnter(p: Qp, text: string): Promise<void> {
  p.type(text);
  await Promise.resolve();
  p.accept();
  await Promise.resolve();
  await Promise.resolve();
}

describe("compress command (real engine)", () => {
  let dir: string;
  beforeEach(() => {
    dir = tmpDir("sat_cmde2e-");
    fs.mkdirSync(path.join(dir, "src", "deep"), { recursive: true });
    fs.writeFileSync(path.join(dir, "src", "a.txt"), "hello command");
    fs.writeFileSync(path.join(dir, "src", "deep", "b.txt"), "nested world");
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it("compresses a folder through the wizard with the real engine", async () => {
    const outArchive = path.join(dir, "out.7z");
    __setSaveDialogResult(vscode.Uri.file(outArchive));

    const p = compressCommand(vscode.Uri.file(path.join(dir, "src")), []);
    await vi.waitFor(() => expect(__quickPicks().length).toBe(1));
    await pickByLabel(qp(1), "7z");
    await vi.waitFor(() => expect(__quickPicks().length).toBe(2));
    await pickItem(qp(2), qp(2).items[0]); // level — default
    await vi.waitFor(() => expect(__quickPicks().length).toBe(3));
    await pickItem(qp(3), qp(3).items[0]); // volume — don't split
    // step 4 is the password box itself — a blank Enter means no encryption
    await vi.waitFor(() => expect(__inputBoxes().length).toBe(1));
    acceptInputBox(1, "");

    await p;
    expect(fs.existsSync(outArchive)).toBe(true);

    const extracted = await j7zDecompress(fs.readFileSync(outArchive));
    expect(extracted["src/a.txt"]).toBe("hello command");
    expect(extracted["src/deep/b.txt"]).toBe("nested world");
  });

  it.runIf(gate("rar5Cli"))(
    "compresses a workspace folder into split RAR volumes through the wizard",
    async () => {
      const workspaceDir = path.join(dir, "ws");
      fs.mkdirSync(path.join(workspaceDir, "src"), { recursive: true });
      fs.writeFileSync(path.join(workspaceDir, "src", "random.bin"), randomBytes(100_000));
      __setWorkspaceFolders([{ uri: vscode.Uri.file(workspaceDir), name: "ws", index: 0 }]);

      const p = compressCommand(vscode.Uri.file(workspaceDir), []);
      await vi.waitFor(() => expect(__quickPicks().length).toBe(1));
      await pickByLabel(qp(1), "rar");
      await vi.waitFor(() => expect(__quickPicks().length).toBe(2));
      await pickItem(qp(2), qp(2).items[0]); // level
      await vi.waitFor(() => expect(__quickPicks().length).toBe(3));
      await typeAndEnter(qp(3), "32k");
      // password box — blank means no encryption
      await vi.waitFor(() => expect(__inputBoxes().length).toBe(1));
      acceptInputBox(1, "");
      // inline recovery record and .rev count — both default to none
      await vi.waitFor(() => expect(__quickPicks().length).toBe(4));
      await pickItem(qp(4), qp(4).items[0]);
      await vi.waitFor(() => expect(__quickPicks().length).toBe(5));
      await pickItem(qp(5), qp(5).items[0]);
      // volume save-name box
      await vi.waitFor(() => expect(__inputBoxes().length).toBe(2));
      acceptInputBox(2, "archive");

      await p;

      const folder = path.join(workspaceDir, path.basename(workspaceDir));
      expect(fs.existsSync(folder)).toBe(true);
      const volumes = fs
        .readdirSync(folder)
        .filter((n) => /\.part\d+\.rar$/i.test(n))
        .sort();
      expect(volumes.length).toBeGreaterThan(1);
      const names = await listRar5Entries(path.join(folder, volumes[0]));
      expect(names).toContain("ws/src/random.bin");
      expect(__dialogs().filter((d) => d.kind === "error")).toEqual([]);
    },
  );

  it.runIf(gate("rar5Cli"))(
    "compresses two workspace folders into split RAR volumes from empty space",
    async () => {
      const ws1 = path.join(dir, "ws1");
      const ws2 = path.join(dir, "ws2");
      const one = randomBytes(60_000);
      const two = randomBytes(60_000);
      fs.mkdirSync(path.join(ws1, "src"), { recursive: true });
      fs.mkdirSync(ws2, { recursive: true });
      fs.writeFileSync(path.join(ws1, "src", "one.bin"), one);
      fs.writeFileSync(path.join(ws2, "two.bin"), two);
      __setWorkspaceFolders([
        { uri: vscode.Uri.file(ws1), name: "ws1", index: 0 },
        { uri: vscode.Uri.file(ws2), name: "ws2", index: 1 },
      ]);

      const p = compressCommand(undefined, []);
      await vi.waitFor(() => expect(__quickPicks().length).toBe(1));
      await pickByLabel(qp(1), "rar");
      await vi.waitFor(() => expect(__quickPicks().length).toBe(2));
      await pickItem(qp(2), qp(2).items[0]);
      await vi.waitFor(() => expect(__quickPicks().length).toBe(3));
      await typeAndEnter(qp(3), "32k");
      await vi.waitFor(() => expect(__inputBoxes().length).toBe(1));
      acceptInputBox(1, "");
      await vi.waitFor(() => expect(__quickPicks().length).toBe(4));
      await pickItem(qp(4), qp(4).items[0]);
      await vi.waitFor(() => expect(__quickPicks().length).toBe(5));
      await pickItem(qp(5), qp(5).items[0]);
      await vi.waitFor(() => expect(__inputBoxes().length).toBe(2));
      acceptInputBox(2, "archive");

      await p;

      const folder = path.join(ws1, "archive");
      expect(fs.existsSync(folder)).toBe(true);
      const volumes = fs
        .readdirSync(folder)
        .filter((n) => /\.part\d+\.rar$/i.test(n))
        .sort();
      expect(volumes.length).toBeGreaterThan(1);
      const out = path.join(dir, "multi-out");
      await extractWithRar5(path.join(folder, volumes[0]), out, "");
      expect(fs.readFileSync(path.join(out, "ws1", "src", "one.bin")).equals(one)).toBe(true);
      expect(fs.readFileSync(path.join(out, "ws2", "two.bin")).equals(two)).toBe(true);
      expect(await listRar5Entries(path.join(folder, volumes[0]))).toEqual(
        expect.arrayContaining(["ws1/src/one.bin", "ws2/two.bin"]),
      );
    },
  );

  it.runIf(gate("rar5Cli"))(
    "combines workspace split volumes, header encryption and recovery volumes",
    async () => {
      const workspaceDir = path.join(dir, "secure");
      const payload = randomBytes(80_000);
      fs.mkdirSync(path.join(workspaceDir, "src"), { recursive: true });
      fs.writeFileSync(path.join(workspaceDir, "src", "random.bin"), payload);
      __setWorkspaceFolders([{ uri: vscode.Uri.file(workspaceDir), name: "secure", index: 0 }]);

      const p = compressCommand(vscode.Uri.file(workspaceDir), []);
      await vi.waitFor(() => expect(__quickPicks().length).toBe(1));
      await pickByLabel(qp(1), "rar");
      await vi.waitFor(() => expect(__quickPicks().length).toBe(2));
      await pickItem(qp(2), qp(2).items[0]);
      await vi.waitFor(() => expect(__quickPicks().length).toBe(3));
      await typeAndEnter(qp(3), "32k");
      await vi.waitFor(() => expect(__inputBoxes().length).toBe(1));
      acceptInputBox(1, "pw");
      await vi.waitFor(() => expect(__inputBoxes().length).toBe(2));
      acceptInputBox(2, "pw");
      await vi.waitFor(() => expect(__quickPicks().length).toBe(4));
      await pickItem(
        qp(4),
        qp(4).items.find((i) => i.value === 5)!,
      );
      await vi.waitFor(() => expect(__quickPicks().length).toBe(5));
      await pickItem(
        qp(5),
        qp(5).items.find((i) => i.value === 1)!,
      );
      await vi.waitFor(() => expect(__inputBoxes().length).toBe(3));
      acceptInputBox(3, "secret");

      await p;

      const folder = path.join(workspaceDir, path.basename(workspaceDir));
      const volumes = fs
        .readdirSync(folder)
        .filter((n) => /\.part\d+\.rar$/i.test(n))
        .sort();
      expect(volumes.length).toBeGreaterThan(1);
      expect(fs.readdirSync(folder).some((n) => n.endsWith(".rev"))).toBe(true);
      const first = path.join(folder, volumes[0]);
      await expect(listRar5Entries(first)).rejects.toThrow(/password|encrypted/i);
      expect(await listRar5Entries(first, "pw")).toContain("secure/src/random.bin");
      const out = path.join(dir, "secure-out");
      await extractWithRar5(first, out, "pw");
      expect(fs.readFileSync(path.join(out, "secure", "src", "random.bin")).equals(payload)).toBe(
        true,
      );
      expect(__dialogs().filter((d) => d.kind === "error")).toEqual([]);
    },
  );

  for (const format of ["7z", "zip"] as const) {
    it.runIf(gate("bundled7zz"))(
      `compresses a workspace folder into split ${format} volumes through the wizard`,
      async () => {
        const workspaceDir = path.join(dir, `ws-${format}`);
        fs.mkdirSync(path.join(workspaceDir, "src"), { recursive: true });
        fs.writeFileSync(path.join(workspaceDir, "src", "random.bin"), randomBytes(100_000));
        __setWorkspaceFolders([
          { uri: vscode.Uri.file(workspaceDir), name: `ws-${format}`, index: 0 },
        ]);

        const p = compressCommand(vscode.Uri.file(workspaceDir), []);
        await vi.waitFor(() => expect(__quickPicks().length).toBe(1));
        await pickByLabel(qp(1), format);
        await vi.waitFor(() => expect(__quickPicks().length).toBe(2));
        await pickItem(qp(2), qp(2).items[0]);
        await vi.waitFor(() => expect(__quickPicks().length).toBe(3));
        await typeAndEnter(qp(3), "32k");
        await vi.waitFor(() => expect(__inputBoxes().length).toBe(1));
        acceptInputBox(1, "");
        await vi.waitFor(() => expect(__inputBoxes().length).toBe(2));
        acceptInputBox(2, "archive");

        await p;

        const folder = path.join(workspaceDir, path.basename(workspaceDir));
        expect(fs.existsSync(folder)).toBe(true);
        const vols = fs
          .readdirSync(folder)
          .filter((n) => new RegExp(`^archive\\.${format}\\.\\d{3}$`).test(n))
          .sort();
        expect(vols.length).toBeGreaterThan(1);
        const out = childProcess.execFileSync(bundled7zPath()!, ["t", path.join(folder, vols[0])], {
          encoding: "utf8",
        });
        expect(out).toContain("Everything is Ok");
        expect(__dialogs().filter((d) => d.kind === "error")).toEqual([]);
      },
    );
  }

  for (const format of ["7z", "rar"] as const) {
    const ok = gate("bundled7zz") && (format !== "rar" || gate("rar5Cli"));
    it.runIf(ok)(`replaces an existing archive at the chosen path (${format})`, async () => {
      const targetDir = path.join(dir, `overwrite-${format}`);
      fs.mkdirSync(targetDir, { recursive: true });
      fs.writeFileSync(path.join(targetDir, "a.txt"), "fresh content");
      const existing = path.join(dir, `existing.${format}`);
      fs.writeFileSync(existing, "stale content that is not an archive");
      __setSaveDialogResult(vscode.Uri.file(existing));

      const p = compressCommand(vscode.Uri.file(targetDir), []);
      await vi.waitFor(() => expect(__quickPicks().length).toBe(1));
      await pickByLabel(qp(1), format);
      await vi.waitFor(() => expect(__quickPicks().length).toBe(2));
      await pickItem(qp(2), qp(2).items[0]);
      await vi.waitFor(() => expect(__quickPicks().length).toBe(3));
      await pickItem(qp(3), qp(3).items[0]); // don't split
      await vi.waitFor(() => expect(__inputBoxes().length).toBe(1));
      acceptInputBox(1, ""); // no password
      if (format === "rar") {
        await vi.waitFor(() => expect(__quickPicks().length).toBe(4));
        await pickItem(qp(4), qp(4).items[0]); // no recovery record
      }

      await p;

      expect(fs.readFileSync(existing).toString("latin1")).not.toContain("stale content");
      const out = childProcess.execFileSync(bundled7zPath()!, ["t", existing], {
        encoding: "utf8",
      });
      expect(out).toContain("Everything is Ok");
    });
  }

  it("reports a failed destination folder and leaves no partial archive", async () => {
    const blocker = path.join(dir, "blocker");
    fs.writeFileSync(blocker, "not a directory");
    const out = path.join(blocker, "out.7z");
    __setSaveDialogResult(vscode.Uri.file(out));

    const p = compressCommand(vscode.Uri.file(path.join(dir, "src")), []);
    await vi.waitFor(() => expect(__quickPicks().length).toBe(1));
    await pickByLabel(qp(1), "7z");
    await vi.waitFor(() => expect(__quickPicks().length).toBe(2));
    await pickItem(qp(2), qp(2).items[0]);
    await vi.waitFor(() => expect(__quickPicks().length).toBe(3));
    await pickItem(qp(3), qp(3).items[0]);
    await vi.waitFor(() => expect(__inputBoxes().length).toBe(1));
    acceptInputBox(1, "");

    await p;

    expect(__dialogs().some((d) => d.kind === "error")).toBe(true);
    expect(fs.statSync(blocker).isFile()).toBe(true);
    expect(fs.existsSync(out)).toBe(false);
  });

  it("offers only whitelisted formats in the configured order", async () => {
    __setConfig("smart-archiver", "default.formatOrder", ["zip", "tar.gz"]);
    const p = compressCommand(vscode.Uri.file(path.join(dir, "src")), []);
    await vi.waitFor(() => expect(__quickPicks().length).toBe(1));
    // default.format ("7z") is pinned to the top, then the whitelist order
    expect((qp(1).items as { label: string }[]).map((i) => i.label)).toEqual([
      "7z",
      "zip",
      "tar.gz",
    ]);
    // cancel at the format step — nothing further may be offered
    qp(1).hide();
    await p;
    expect(__quickPicks().length).toBe(1);
  });
});

describe("decompress command (real engine)", () => {
  let dir: string;
  beforeEach(() => {
    dir = tmpDir("sat_cmde2e-");
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it("extracts an archive to <name>.extracted through the command", async () => {
    const buf = await j7zCompressDir({ "/a.txt": "decompress me", "/sub/c.txt": "deep" }, "/x.7z");
    const archive = path.join(dir, "input.7z");
    fs.writeFileSync(archive, buf);

    await decompressCommand(vscode.Uri.file(archive), undefined);

    const outDir = path.join(dir, "input.extracted");
    expect(fs.readFileSync(path.join(outDir, "a.txt"), "utf8")).toBe("decompress me");
    expect(fs.readFileSync(path.join(outDir, "sub", "c.txt"), "utf8")).toBe("deep");
  });

  it("extracts an archive into a user-chosen folder via extract-to", async () => {
    const buf = await j7zCompressDir(
      { "/a.txt": "to chosen folder", "/sub/c.txt": "deep chosen" },
      "/x.7z",
    );
    const archive = path.join(dir, "input.7z");
    fs.writeFileSync(archive, buf);

    const destDir = path.join(dir, "chosen");
    __setConfig("smart-archiver", "extractTo.enabled", true);
    __setOpenDialogResult([vscode.Uri.file(destDir)]);
    await decompressToCommand(vscode.Uri.file(archive), undefined);

    expect(fs.readFileSync(path.join(destDir, "a.txt"), "utf8")).toBe("to chosen folder");
    expect(fs.readFileSync(path.join(destDir, "sub", "c.txt"), "utf8")).toBe("deep chosen");
    expect(fs.existsSync(path.join(dir, "input.extracted"))).toBe(false);
  });

  it("refuses to run extract-to while the setting is off", async () => {
    const buf = await j7zCompressDir({ "/a.txt": "nope" }, "/x.7z");
    const archive = path.join(dir, "input.7z");
    fs.writeFileSync(archive, buf);

    __setConfig("smart-archiver", "extractTo.enabled", false);
    __setOpenDialogResult([vscode.Uri.file(path.join(dir, "chosen"))]);
    await decompressToCommand(vscode.Uri.file(archive), undefined);

    const infos = __dialogs().filter((d) => d.kind === "information");
    expect(infos.some((d) => d.message.includes("disabled"))).toBe(true);
    expect(fs.existsSync(path.join(dir, "chosen"))).toBe(false);
  });

  it("asks before overwriting existing files in the chosen folder", async () => {
    const buf = await j7zCompressDir({ "/a.txt": "new content" }, "/x.7z");
    const archive = path.join(dir, "input.7z");
    fs.writeFileSync(archive, buf);

    const destDir = path.join(dir, "chosen");
    fs.mkdirSync(destDir, { recursive: true });
    fs.writeFileSync(path.join(destDir, "a.txt"), "precious data");

    __setConfig("smart-archiver", "extractTo.enabled", true);
    __setOpenDialogResult([vscode.Uri.file(destDir)]);
    // The dialog mock resolves undefined (no confirmation) → extraction aborts.
    await decompressToCommand(vscode.Uri.file(archive), undefined);

    const warnings = __dialogs().filter((d) => d.kind === "warning");
    expect(warnings.length).toBe(1);
    expect(warnings[0].message).toContain("1");
    // The existing file is untouched.
    expect(fs.readFileSync(path.join(destDir, "a.txt"), "utf8")).toBe("precious data");
  });
});

describe("repair command (real engine)", () => {
  let dir: string;
  beforeEach(() => {
    dir = tmpDir("sat_cmde2e-");
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it.runIf(gate("rar5Cli") && gate("bundled7zz"))(
    "repairs a damaged RAR5 archive via its recovery record",
    async () => {
      const proj = path.join(dir, "proj");
      fs.mkdirSync(proj, { recursive: true });
      // Incompressible payload large enough that a mid-file byte flip lands
      // inside the data block, not the trailing recovery-record region.
      const payload = require("crypto").randomBytes(300_000);
      fs.writeFileSync(path.join(proj, "big.bin"), payload);

      const archive = path.join(dir, "damaged.rar");
      await compressWithRar5(
        {
          format: { label: "rar", description: "rar", canCreate: true, supportsEncryption: true },
          outputPath: archive,
          targets: [{ fsPath: proj }],
          password: "",
          recoveryPercent: 5,
          level: 3,
        },
        undefined,
        undefined,
        [],
      );
      expect(fs.existsSync(archive)).toBe(true);

      // Corrupt a byte inside the payload region.
      const raw = fs.readFileSync(archive);
      const at = Math.floor(raw.length * 0.6);
      raw[at] = raw[at] ^ 0xff;
      fs.writeFileSync(archive, raw);

      let damagedStillOk = true;
      try {
        childProcess.execFileSync(bundled7zPath()!, ["t", archive], { encoding: "utf8" });
      } catch {
        damagedStillOk = false;
      }
      expect(damagedStillOk, "corruption must make 7zz test fail").toBe(false);

      await repairCommand(vscode.Uri.file(archive));

      const repaired = archive.replace(/\.rar$/, "_repaired.rar");
      expect(fs.existsSync(repaired)).toBe(true);
      const testOut = childProcess.execFileSync(bundled7zPath()!, ["t", repaired], {
        encoding: "utf8",
      });
      expect(testOut).toContain("Everything is Ok");
    },
  );
});
