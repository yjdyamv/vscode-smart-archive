/**
 * TAR-family end-to-end tests — Smart Archiver
 *
 * Real command layer + real engines for every creatable tar.xx format:
 * wizard creation, command extraction, aliases, complex payloads, exclusion
 * patterns, multi-root workspaces, modified archives, and failure paths.
 */

import * as fs from "fs";
import * as path from "path";
import { randomBytes } from "crypto";
import * as childProcess from "child_process";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as vscode from "vscode";
import {
  __quickPicks,
  __setSaveDialogResult,
  __setWorkspaceFolders,
  __setConfig,
  __dialogs,
} from "./__mocks__/vscode";
import { compress } from "../src/api/compress";
import { decompress } from "../src/api/decompress";
import { compressCommand } from "../src/commands/compress";
import { decompressCommand } from "../src/commands/decompress";
import { addToArchive } from "../src/providers/archive/add";
import { deleteFromArchive } from "../src/providers/archive/delete";
import { setupWebview } from "../src/providers/webview/setup";
import { bundled7zPath } from "../src/engines/bundled7z";
import { setTarBackend } from "../src/engines/js7z-compress-core";
import { gate } from "./gates";
import { tmpDir } from "./tmp";

const CREATABLE = ["tar", "tar.gz", "tar.bz2", "tar.xz", "tar.zst", "tar.lz4", "tar.br"] as const;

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
async function pickByLabel(p: Qp, label: string): Promise<void> {
  const item = p.items.find((i) => i.label === label);
  expect(
    item,
    `option "${label}" not offered (got: ${p.items.map((i) => i.label).join(", ")})`,
  ).toBeTruthy();
  p.accept(item);
  await Promise.resolve();
  await Promise.resolve();
}
async function pickItem(p: Qp, item: { label: string; value?: unknown }): Promise<void> {
  p.accept(item);
  await Promise.resolve();
  await Promise.resolve();
}

function run7zzTest(archive: string): string {
  const bin = bundled7zPath();
  expect(bin, "bundled 7zz binary required").toBeTruthy();
  return childProcess.execFileSync(bin!, ["t", archive], { encoding: "utf8" });
}

describe.runIf(gate("bundled7zz"))("tar.xx command end-to-end (real engines)", () => {
  let dir: string;
  beforeEach(() => {
    dir = tmpDir("sat_tare2e-");
  });
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it.each(CREATABLE)(
    "compresses a folder into .%s through the wizard and extracts it through the command",
    async (format) => {
      const src = path.join(dir, "src");
      fs.mkdirSync(path.join(src, "nested", "empty"), { recursive: true });
      fs.writeFileSync(path.join(src, "a.txt"), "hello tar world");
      fs.writeFileSync(path.join(src, "nested", "b.bin"), randomBytes(20_000));

      const out = path.join(dir, `out.${format}`);
      __setSaveDialogResult(vscode.Uri.file(out));

      const p = compressCommand(vscode.Uri.file(src), []);
      await vi.waitFor(() => expect(__quickPicks().length).toBe(1));
      await pickByLabel(qp(1), format);
      // tar.lz4 is single-speed: the wizard skips the level step.
      if (format !== "tar.lz4") {
        await vi.waitFor(() => expect(__quickPicks().length).toBe(2));
        await pickItem(qp(2), qp(2).items[0]);
      }
      await p;

      expect(fs.existsSync(out)).toBe(true);
      expect(fs.statSync(out).size).toBeGreaterThan(0);
      expect(__dialogs().filter((d) => d.kind === "error")).toEqual([]);
      // No password/volume prompts for formats without encryption/splitting.
      expect(__quickPicks().length).toBe(format === "tar.lz4" ? 1 : 2);
      expect(run7zzTest(out)).toContain("Everything is Ok");

      await decompressCommand(vscode.Uri.file(out), undefined);
      const extracted = path.join(dir, "out.extracted");
      expect(fs.readFileSync(path.join(extracted, "src", "a.txt"), "utf8")).toBe("hello tar world");
      expect(fs.readFileSync(path.join(extracted, "src", "nested", "b.bin")).length).toBe(20_000);
      expect(fs.statSync(path.join(extracted, "src", "nested", "empty")).isDirectory()).toBe(true);
      expect(__dialogs().filter((d) => d.kind === "error")).toEqual([]);
    },
  );

  const envelope: [string, string][] = [
    ["tar.gz", "tgz"],
    ["tar.bz2", "tbz2"],
    ["tar.bz2", "tbz"],
    ["tar.xz", "txz"],
    ["tar.zst", "tzst"],
    ["tar.lz4", "tlz4"],
    ["tar.br", "tbr"],
  ];
  it.each(envelope)("decompresses .%s under the short alias .%s", async (format, alias) => {
    const proj = path.join(dir, `proj-${alias}`);
    fs.mkdirSync(path.join(proj, "sub"), { recursive: true });
    fs.writeFileSync(path.join(proj, "sub", "alias.txt"), `alias ${alias}`);

    const canonical = path.join(dir, `archive.${format}`);
    await compress({ targets: [proj], format, outputPath: canonical, level: 1 });
    const aliased = path.join(dir, `archive.${alias}`);
    fs.copyFileSync(canonical, aliased);

    await decompressCommand(vscode.Uri.file(aliased), undefined);
    const extracted = path.join(dir, "archive.extracted");
    expect(fs.readFileSync(path.join(extracted, `proj-${alias}`, "sub", "alias.txt"), "utf8")).toBe(
      `alias ${alias}`,
    );
    expect(__dialogs().filter((d) => d.kind === "error")).toEqual([]);
  });

  it.each(["tar.gz", "tar.zst"] as const)(
    "preserves nested, unicode, long-name, empty-dir and multi-target layout (%s)",
    async (format) => {
      const root = path.join(dir, "root");
      const proj = path.join(root, "proj");
      const longName = `file_${"x".repeat(140)}.txt`;
      fs.mkdirSync(path.join(proj, "深 层", "empty"), { recursive: true });
      fs.mkdirSync(path.join(proj, "node_modules", "dep"), { recursive: true });
      fs.mkdirSync(path.join(proj, ".git"), { recursive: true });
      fs.writeFileSync(path.join(proj, "中文 空格.txt"), "unicode content");
      fs.writeFileSync(path.join(proj, "深 层", longName), "long name content");
      fs.writeFileSync(path.join(proj, "zero.bin"), Buffer.alloc(0));
      fs.writeFileSync(path.join(proj, "big.bin"), randomBytes(120_000));
      fs.writeFileSync(path.join(proj, "node_modules", "dep", "index.js"), "excluded");
      fs.writeFileSync(path.join(proj, ".git", "HEAD"), "excluded");
      fs.writeFileSync(path.join(proj, "debug.log"), "excluded log");
      const standalone = path.join(root, "standalone.txt");
      fs.writeFileSync(standalone, "standalone");

      const out = path.join(dir, `complex.${format}`);
      await compress({
        targets: [proj, standalone],
        format,
        outputPath: out,
        level: 1,
        excludePatterns: ["node_modules", ".git", "*.log"],
      });

      const extracted = await decompress({ inputPath: out, outputDir: path.join(dir, "out") });
      expect(fs.readFileSync(path.join(extracted, "proj", "中文 空格.txt"), "utf8")).toBe(
        "unicode content",
      );
      expect(fs.readFileSync(path.join(extracted, "proj", "深 层", longName), "utf8")).toBe(
        "long name content",
      );
      expect(fs.statSync(path.join(extracted, "proj", "zero.bin")).size).toBe(0);
      expect(fs.statSync(path.join(extracted, "proj", "big.bin")).size).toBe(120_000);
      expect(fs.statSync(path.join(extracted, "proj", "深 层", "empty")).isDirectory()).toBe(true);
      expect(fs.readFileSync(path.join(extracted, "standalone.txt"), "utf8")).toBe("standalone");
      expect(fs.existsSync(path.join(extracted, "proj", "node_modules"))).toBe(false);
      expect(fs.existsSync(path.join(extracted, "proj", ".git"))).toBe(false);
      expect(fs.existsSync(path.join(extracted, "proj", "debug.log"))).toBe(false);
    },
  );

  it.each(["tar.gz", "tar.zst"] as const)(
    "honours configured exclusion patterns through the wizard (%s)",
    async (format) => {
      const proj = path.join(dir, "proj");
      fs.mkdirSync(path.join(proj, "node_modules", "dep"), { recursive: true });
      fs.mkdirSync(path.join(proj, "src"), { recursive: true });
      fs.writeFileSync(path.join(proj, "src", "app.ts"), "export const x = 1;");
      fs.writeFileSync(path.join(proj, "node_modules", "dep", "index.js"), "noise");
      fs.writeFileSync(path.join(proj, "trace.log"), "noise");
      __setConfig("smart-archiver", "patterns.compressExclude", ["node_modules", "*.log"]);

      const out = path.join(dir, `excl.${format}`);
      __setSaveDialogResult(vscode.Uri.file(out));
      const p = compressCommand(vscode.Uri.file(proj), []);
      await vi.waitFor(() => expect(__quickPicks().length).toBe(1));
      await pickByLabel(qp(1), format);
      await vi.waitFor(() => expect(__quickPicks().length).toBe(2));
      await pickItem(qp(2), qp(2).items[0]);
      await p;

      const extracted = await decompress({ inputPath: out, outputDir: path.join(dir, "out") });
      expect(fs.readFileSync(path.join(extracted, "proj", "src", "app.ts"), "utf8")).toBe(
        "export const x = 1;",
      );
      expect(fs.existsSync(path.join(extracted, "proj", "node_modules"))).toBe(false);
      expect(fs.existsSync(path.join(extracted, "proj", "trace.log"))).toBe(false);
    },
  );

  it.each(["tar.gz", "tar.zst"] as const)(
    "compresses multiple workspace folders from different parents (%s)",
    async (format) => {
      const wsA = path.join(dir, "a", "wsA");
      const wsB = path.join(dir, "b", "deep", "wsB");
      fs.mkdirSync(path.join(wsA, "src"), { recursive: true });
      fs.mkdirSync(path.join(wsB, "lib"), { recursive: true });
      fs.writeFileSync(path.join(wsA, "src", "one.txt"), "one");
      fs.writeFileSync(path.join(wsB, "lib", "two.txt"), "two");
      __setWorkspaceFolders([
        { uri: vscode.Uri.file(wsA), name: "wsA", index: 0 },
        { uri: vscode.Uri.file(wsB), name: "wsB", index: 1 },
      ]);

      const out = path.join(dir, `multi.${format}`);
      __setSaveDialogResult(vscode.Uri.file(out));
      const p = compressCommand(undefined, []);
      await vi.waitFor(() => expect(__quickPicks().length).toBe(1));
      await pickByLabel(qp(1), format);
      await vi.waitFor(() => expect(__quickPicks().length).toBe(2));
      await pickItem(qp(2), qp(2).items[0]);
      await p;

      expect(__dialogs().filter((d) => d.kind === "error")).toEqual([]);
      const extracted = await decompress({ inputPath: out, outputDir: path.join(dir, "out") });
      expect(fs.readFileSync(path.join(extracted, "wsA", "src", "one.txt"), "utf8")).toBe("one");
      expect(fs.readFileSync(path.join(extracted, "wsB", "lib", "two.txt"), "utf8")).toBe("two");
    },
  );

  it("compresses multiple workspace folders from different parents with the WASM tar backend", async () => {
    const wsA = path.join(dir, "a", "wsA");
    const wsB = path.join(dir, "b", "deep", "wsB");
    fs.mkdirSync(path.join(wsA, "src"), { recursive: true });
    fs.mkdirSync(path.join(wsB, "lib"), { recursive: true });
    fs.writeFileSync(path.join(wsA, "src", "one.txt"), "one");
    fs.writeFileSync(path.join(wsB, "lib", "two.txt"), "two");

    const out = path.join(dir, "multi.tar.zst");
    setTarBackend("wasm");
    try {
      await compress({
        targets: [wsA, wsB],
        format: "tar.zst",
        outputPath: out,
        level: 1,
        excludePatterns: [],
      });
    } finally {
      setTarBackend("bundled");
    }

    const extracted = await decompress({ inputPath: out, outputDir: path.join(dir, "out") });
    expect(fs.readFileSync(path.join(extracted, "wsA", "src", "one.txt"), "utf8")).toBe("one");
    expect(fs.readFileSync(path.join(extracted, "wsB", "lib", "two.txt"), "utf8")).toBe("two");
  });

  it.each(["tar.gz", "tar.zst"] as const)(
    "excludes a co-selected noisy target but keeps an explicitly chosen same-named target (%s)",
    async (format) => {
      const root = path.join(dir, "root");
      const good = path.join(root, "src");
      const noisy = path.join(root, "node_modules");
      fs.mkdirSync(good, { recursive: true });
      fs.mkdirSync(path.join(noisy, "dep"), { recursive: true });
      fs.writeFileSync(path.join(good, "app.ts"), "app");
      fs.writeFileSync(path.join(noisy, "dep", "index.js"), "noise");

      const multi = path.join(dir, `multi.${format}`);
      await compress({
        targets: [good, noisy],
        format,
        outputPath: multi,
        level: 1,
        excludePatterns: ["node_modules"],
      });
      const multiOut = await decompress({
        inputPath: multi,
        outputDir: path.join(dir, "multi-out"),
      });
      expect(fs.readFileSync(path.join(multiOut, "src", "app.ts"), "utf8")).toBe("app");
      expect(fs.existsSync(path.join(multiOut, "node_modules"))).toBe(false);

      const single = path.join(dir, `single.${format}`);
      await compress({
        targets: [noisy],
        format,
        outputPath: single,
        level: 1,
        excludePatterns: ["node_modules"],
      });
      const singleOut = await decompress({
        inputPath: single,
        outputDir: path.join(dir, "single-out"),
      });
      expect(fs.readFileSync(path.join(singleOut, "node_modules", "dep", "index.js"), "utf8")).toBe(
        "noise",
      );
    },
  );

  it.each(["tar.gz", "tar.zst"] as const)(
    "adds and deletes entries in a wrapped archive through the provider layer (%s)",
    async (format) => {
      const proj = path.join(dir, "proj");
      fs.mkdirSync(path.join(proj, "keep"), { recursive: true });
      fs.mkdirSync(path.join(proj, "drop"), { recursive: true });
      fs.writeFileSync(path.join(proj, "keep", "a.txt"), "keep me");
      fs.writeFileSync(path.join(proj, "drop", "b.txt"), "drop me");

      const archive = path.join(dir, `modified.${format}`);
      await compress({ targets: [proj], format, outputPath: archive, level: 1 });

      const extra = path.join(dir, "extra");
      fs.mkdirSync(path.join(extra, "node_modules", "dep"), { recursive: true });
      fs.writeFileSync(path.join(extra, "new.txt"), "new content");
      fs.writeFileSync(path.join(extra, "node_modules", "dep", "noise.js"), "noise");
      const note = path.join(dir, "note.txt");
      fs.writeFileSync(note, "note content");
      __setConfig("smart-archiver", "patterns.compressExclude", ["node_modules"]);

      await addToArchive(archive, [extra, note], "proj");

      await deleteFromArchive(archive, ["proj/drop", "proj/drop/b.txt"]);

      const out = await decompress({ inputPath: archive, outputDir: path.join(dir, "out") });
      expect(fs.readFileSync(path.join(out, "proj", "keep", "a.txt"), "utf8")).toBe("keep me");
      expect(fs.readFileSync(path.join(out, "proj", "extra", "new.txt"), "utf8")).toBe(
        "new content",
      );
      expect(fs.readFileSync(path.join(out, "proj", "note.txt"), "utf8")).toBe("note content");
      expect(fs.existsSync(path.join(out, "proj", "drop", "b.txt"))).toBe(false);
      expect(fs.existsSync(path.join(out, "proj", "extra", "node_modules"))).toBe(false);
      expect(run7zzTest(archive)).toContain("Everything is Ok");
    },
  );

  it.each(["tar.gz", "tar.zst"] as const)(
    "a cancelled wrapped mutation leaves the archive byte-identical (%s)",
    async (format) => {
      const proj = path.join(dir, "proj");
      fs.mkdirSync(proj, { recursive: true });
      fs.writeFileSync(path.join(proj, "a.txt"), "original");
      const archive = path.join(dir, `atomic.${format}`);
      await compress({ targets: [proj], format, outputPath: archive, level: 1 });
      const before = fs.readFileSync(archive);

      const cancelled = {
        isCancellationRequested: true,
        onCancellationRequested: () => ({ dispose: () => {} }),
      };
      await expect(
        deleteFromArchive(archive, ["proj/a.txt"], undefined, undefined, cancelled),
      ).rejects.toThrow(/Cancelled/i);
      expect(fs.readFileSync(archive).equals(before)).toBe(true);
    },
  );

  it.each(["tar.gz", "tar.zst", "tar.br"] as const)(
    "webview opening lists wrapped entries without split/encrypt/read-only flags (%s)",
    async (format) => {
      const file = path.join(dir, "listed.txt");
      fs.writeFileSync(file, "listed");
      const archive = path.join(dir, `view.${format}`);
      await compress({ targets: [file], format, outputPath: archive, level: 1 });

      const webview = {
        html: "",
        postMessage: () => {},
        onDidReceiveMessage: () => ({ dispose() {} }),
        asWebviewUri: (uri: unknown) => uri,
      } as unknown as vscode.Webview;
      await setupWebview(webview, vscode.Uri.file(archive));

      expect(webview.html).toContain("listed.txt");
      expect(webview.html).not.toContain('id="_xCanSplit">true');
      expect(webview.html).not.toContain('id="_xCanEncrypt">true');
      expect(webview.html).not.toContain('id="_xReadOnly">true');
    },
  );

  it.each(CREATABLE)(
    "an already-cancelled compression leaves no archive behind (%s)",
    async (format) => {
      const file = path.join(dir, "data.txt");
      fs.writeFileSync(file, "cancel me");
      const out = path.join(dir, `cancelled.${format}`);
      const controller = new AbortController();
      controller.abort();

      await expect(
        compress({
          targets: [file],
          format,
          outputPath: out,
          level: 1,
          excludePatterns: [],
          signal: controller.signal,
        }),
      ).rejects.toThrow();
      expect(fs.existsSync(out)).toBe(false);
    },
  );

  it("reports a corrupt tar.xx and leaves no partial output directory", async () => {
    const proj = path.join(dir, "proj");
    fs.mkdirSync(proj, { recursive: true });
    fs.writeFileSync(path.join(proj, "a.txt"), "payload ".repeat(1000));
    const good = path.join(dir, "good.tar.gz");
    await compress({ targets: [proj], format: "tar.gz", outputPath: good, level: 1 });
    const broken = path.join(dir, "broken.tar.gz");
    const raw = fs.readFileSync(good);
    fs.writeFileSync(broken, raw.subarray(0, Math.floor(raw.length / 2)));

    await decompressCommand(vscode.Uri.file(broken), undefined);

    expect(__dialogs().some((d) => d.kind === "error")).toBe(true);
    expect(fs.existsSync(path.join(dir, "broken.extracted"))).toBe(false);
  });
});
