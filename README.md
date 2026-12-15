# Smart Archiver

[![Build](https://github.com/yjdyamv/vscode-smart-archive/actions/workflows/build.yml/badge.svg)](https://github.com/yjdyamv/vscode-smart-archive/actions/workflows/build.yml)

Create, extract, and browse archives in VS Code — powered by a **bundled native 7-Zip zstd** (WASM fallback) and the **native rar-rs CLI** for RAR5 creation and modification. Works out of the box, nothing to install.

> RAR and WinRAR are registered trademarks of RARLAB; this extension is not affiliated with or endorsed by RARLAB.
>
> Renamed from `smart-archive` → ships as `yjdyamv.smart-archiver`: re-apply settings (now `smart-archiver.*`) and keybindings (command IDs now `yjdyamv.smart-archiver.*`).

## Features

- **Compress** to 7z, ZIP, RAR5, TAR, WIM, tar.gz/bz2/xz/zst/lz4/br — **extract** 40+ formats (everything 7-Zip reads)
- **AES-256 encryption** for 7z/zip/rar5 (header encryption, recovery records)
- **Archive browser** — search, multi-select, add/delete/rename in place, preview, copy/paste
- **Multi-volume** — RAR `.r00`/`.partN`, split 7z/zip `.001`
- **Big files** — archives beyond 2 GiB
- **Secure** — zip-slip, size-limit, and decompression-bomb protection
- **Smart exclude** (skips `node_modules`, `.git`, …)
- **Trilingual UI** — English / 简体中文 / 繁體中文; right-click anywhere

## Usage

| Action | How |
| --- | --- |
| Compress | Right-click file(s)/folder(s) → `Smart Archiver: Compress` → format → optional password |
| Extract | Right-click archive → `Smart Archiver: Extract` → extracts to `<name>.extracted/` |
| Extract to… | Right-click archive → pick a folder (opt-in: `smart-archiver.extractTo.enabled`) |
| Browse | Right-click archive → `Smart Archiver: Browse Contents`, or double-click it |

Browser keys: `↑↓`/`PgUp`/`PgDn`/`Home`/`End` move · `Space` toggle · `Enter` extract · `Delete` remove · `F2` rename · `Ctrl+A` select all · `Ctrl+C` copy · `Esc` clear.

## Engines

- **7-Zip ZS native** (`7zip-zstd-native`) — default engine for non-RAR5 formats and RAR extraction; ships the `7zz` binary for each supported platform.
- **7-Zip ZS WASM** (`7zip-zstd-wasm`) — fallback when the bundled native binary cannot load or run.
- **rar-rs native CLI** (`vendor/rar5/<triple>/rar`) — RAR5 creation, in-place modify/delete, recovery records, and split volumes, driven with WinRAR-style switches (`a`, `x`, `lt`, `d`, `r`, `rc`, `-m`, `-p`, `-v`, `-rr`, `-rv`, …). `unrar` is staged only for the test suite; 7-Zip handles RAR extraction and the VSIX ships only `rar`.

## Packaging

Node 24 (what CI uses); `npm ci` in the repo root also installs `webview-ui`. Both commands below restore `.vscodeignore` when they finish.

- `npm run package:cross` — one universal `.vsix` bundling every platform's native 7zz/rar-rs CLI binaries (~27 MB). CI attaches it to each GitHub release for manual/offline installs; it is **not** the package published to the marketplaces.
- `npm run package:targets` — one `.vsix` per VS Code target (`win32-x64`, `win32-arm64`, `linux-x64`, `linux-arm64`, `darwin-arm64`, `darwin-x64`), each keeping only its own native binaries (~5-7 MB). Append target names to build a subset: `node scripts/package-target.mjs win32-x64 darwin-arm64`.

CI builds both forms, verifies them with `npm run verify:targets` (per-target contents only, WASM fallback present, size trim, `TargetPlatform` in the manifest, `.vscodeignore` restored), then publishes the per-target VSIXes to the VS Code Marketplace and Open VSX with one matrix job per target. Both CLIs read the target from the VSIX manifest, and `--skip-duplicate` makes a re-run heal a partially published release. The Marketplace/Open VSX install path therefore downloads only the binaries for the user's platform, while a single universal VSIX remains available from GitHub Releases.

## Contributing

Bug reports and pull requests are welcome. Contributions are accepted under
the project license via the [CLA](CLA.md); human contributors sign their own
commits (see [AGENTS.md](AGENTS.md) for the trailer rules).

## License

Apache License 2.0 — see [LICENSE](LICENSE) and [NOTICE](NOTICE). Bundled
libraries and binaries keep their own licenses (see
[ThirdPartyNotices.md](ThirdPartyNotices.md)); in particular the 7-Zip ZS
builds (shipped as the `7zip-zstd-native` / `7zip-zstd-wasm` npm packages) are
LGPL-2.1+ with the unRAR restriction, and their source is published at
[yjdyamv/7-Zip-zstd-native](https://github.com/yjdyamv/7-Zip-zstd-native)
and [yjdyamv/7-Zip-zstd-wasm](https://github.com/yjdyamv/7-Zip-zstd-wasm).

Versions published before this change (up to and including 2.7.1) remain under
the license they shipped with; the terms above apply from the next release on.

This is an independent project, unaffiliated with any similarly named product;
only builds published from this repository are official releases.

## Acknowledge

Thanks for [7-Zip](https://www.7-zip.org/index.html), [7-Zip-zstd](https://github.com/mcmilk/7-Zip-zstd), [rars](https://github.com/bitplane/rars) and so on
Thanks for [Linux.do](https://linux.do), friendly community.
