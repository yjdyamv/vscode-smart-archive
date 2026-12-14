/**
 * Webview split handler tests — Smart Archiver VSCode Extension
 *
 * Pins the split flow: volume-size + RAR5 recovery-volume prompts are
 * driven through the real handler, and the produced split set carries
 * `.rev` recovery volumes that WinRAR/7-Zip conventions require.
 * Gated on the rar-rs CLI and bundled 7zz.
 */

import { describe, expect, it, vi } from "vitest";
import * as vscode from "vscode";
import * as fs from "fs";
import * as path from "path";
import * as childProcess from "child_process";
import type { HandlerState } from "../src/providers/webview/state";
import { handleSplit } from "../src/providers/webview/handlers/split";
import { __quickPicks } from "./__mocks__/vscode";
import { compressWithRar5 } from "../src/engines/rar5-engine";
import { compress } from "../src/api/compress";
import { bundled7zPath } from "../src/engines/bundled7z";
import { verifyArchivePassword } from "../src/providers/webview/handlers/shared";
import { gate } from "./gates";
import { tmpDir } from "./tmp";

const RAR5_FORMAT = {
  label: "rar",
  description: "RAR5",
  canCreate: true,
  supportsEncryption: true,
};

function haveGates(): boolean {
  return gate("rar5Cli") && gate("bundled7zz");
}

describe("webview split handler", () => {
  it.runIf(haveGates())("produces .rev recovery volumes when requested", async () => {
    const td = tmpDir("sat_sprev_");
    try {
      const proj = path.join(td, "proj");
      fs.mkdirSync(proj, { recursive: true });
      fs.writeFileSync(path.join(proj, "big.bin"), require("crypto").randomBytes(150000));
      const src = path.join(td, "src.rar");
      await compressWithRar5({
        format: RAR5_FORMAT,
        outputPath: src,
        targets: [{ fsPath: proj }],
        password: "",
        level: 3,
      });

      const postMessage = vi.fn();
      const webview = { postMessage } as unknown as vscode.Webview;
      const state: HandlerState = {
        archiveUri: vscode.Uri.file(src),
        archiveName: "src.rar",
        filePath: src,
        password: undefined,
        entries: [],
        entryIndex: new Map(),
        isEncrypted: false,
        cancelSource: null,
      };

      // 1. volume size (free-text picker), 2. recovery volume count (QuickPick)
      const qpSpy = vi
        .spyOn(vscode.window, "showQuickPick")
        .mockResolvedValueOnce({ label: "2", value: 2 } as never);

      const run = handleSplit({ webview, state, msg: { c: "split" } });
      // Volume size is typed into the picker itself — no "Custom…" row.
      await vi.waitFor(() => expect(__quickPicks().length).toBe(1));
      const volQp = __quickPicks()[0] as unknown as {
        type: (text: string) => void;
        accept: (item?: { label: string; value?: unknown }) => void;
      };
      volQp.type("32k");
      volQp.accept();
      await run;

      expect(qpSpy, "only the .rev count still asks through showQuickPick").toHaveBeenCalledTimes(
        1,
      );
      const outDir = path.join(td, "src");
      const vols = fs.readdirSync(outDir).filter((n) => /\.part\d+\.rar$/i.test(n));
      const revs = fs.readdirSync(outDir).filter((n) => /\.part\d+\.rev$/i.test(n));
      expect(vols.length).toBeGreaterThanOrEqual(2);
      expect(revs.length).toBeGreaterThanOrEqual(1);
      // The split set (with recovery volumes) must pass 7-Zip integrity.
      expect(await verifyArchivePassword(path.join(outDir, "src.part1.rar"), "")).toBe(true);
      // Success toast posted.
      expect(postMessage.mock.calls.map((c) => c[0])).toContainEqual({
        c: "ok",
        t: expect.any(String),
      });
    } finally {
      fs.rmSync(td, { recursive: true, force: true });
    }
  });

  for (const format of ["7z", "zip"] as const) {
    it.runIf(gate("bundled7zz"))(`splits a ${format} archive into volumes`, async () => {
      const td = tmpDir("sat_splitfmt_");
      try {
        const proj = path.join(td, "proj");
        fs.mkdirSync(proj, { recursive: true });
        fs.writeFileSync(path.join(proj, "big.bin"), require("crypto").randomBytes(150_000));
        const src = path.join(td, `src.${format}`);
        await compress({ targets: [proj], format, outputPath: src, level: 3 });

        const postMessage = vi.fn();
        const webview = { postMessage } as unknown as vscode.Webview;
        const state: HandlerState = {
          archiveUri: vscode.Uri.file(src),
          archiveName: `src.${format}`,
          filePath: src,
          password: undefined,
          entries: [],
          entryIndex: new Map(),
          isEncrypted: false,
          cancelSource: null,
        };

        const run = handleSplit({ webview, state, msg: { c: "split" } });
        await vi.waitFor(() => expect(__quickPicks().length).toBe(1));
        const volQp = __quickPicks()[0] as unknown as {
          type: (text: string) => void;
          accept: (item?: { label: string; value?: unknown }) => void;
        };
        volQp.type("32k");
        volQp.accept();
        await run;

        const outDir = path.join(td, "src");
        const vols = fs
          .readdirSync(outDir)
          .filter((n) => new RegExp(`^src\\.${format}\\.\\d{3}$`).test(n))
          .sort();
        expect(vols.length).toBeGreaterThan(1);
        const out = childProcess.execFileSync(bundled7zPath()!, ["t", path.join(outDir, vols[0])], {
          encoding: "utf8",
        });
        expect(out).toContain("Everything is Ok");
        expect(postMessage.mock.calls.map((c) => c[0])).toContainEqual({
          c: "ok",
          t: expect.any(String),
        });
      } finally {
        fs.rmSync(td, { recursive: true, force: true });
      }
    });
  }
});
