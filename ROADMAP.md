# Roadmap

Maintainer planning doc. Baseline: **v3.1.0** — mature extension with bundled
7-Zip ZS native + WASM fallback, native rar-rs CLI for RAR5
creation/modification, archive browser (in-place add/delete/rename, preview,
copy/paste), AES-256, multi-volume support and a trilingual UI. Shipping is in
place: per-target VSIXes publish to VS Code Marketplace and Open VSX on `v*`
tags via OIDC trusted publishing, a universal VSIX is attached to GitHub
Releases, and release notes are generated from commits in CI. Core features are
complete — remaining work is polish, hardening, and closing small gaps.

Legend — **Pri:** 🔴 high · 🟡 medium · 🟢 nice-to-have. **Effort:** S ≤1d · M 2–4d · L 1–2w.

## Phase 1 — Distribution polish

Publishing and per-target packaging are done. What remains is the storefront
and release ergonomics.

| # | Item | Pri | Effort |
|---|------|-----|--------|
| 1.1 | README/Marketplace polish: hero GIF, browser screenshots, listing badges | 🟡 | M |
| 1.2 | Pre-release channel (`vsce publish --pre-release` + matching Open VSX flow) | 🟢 | S |

**Exit:** marketplace listings have visuals and a way to opt into pre-releases.

## Phase 2 — Performance & robustness

Compress/extract already runs off the host thread and the bundled 7-Zip
backend has a WASM fallback; remaining work is benchmarking, observability, and
edge-case robustness.

| # | Item | Pri | Effort |
|---|------|-----|--------|
| 2.1 | Large-file benchmark suite (generated 1/5/10 GB fixtures, not committed) | 🟡 | M |
| 2.2 | Opt-in error reporting via `TelemetryLogger` (classified error codes only, never paths) | 🟡 | M |

**Exit:** compressing/extracting a 5 GB archive keeps the VS Code UI responsive
and both native/WASM paths are benchmarked.

## Phase 3 — Feature gaps

Grounded additions the current architecture supports, ordered by user value.

| # | Item | Pri | Effort |
|---|------|-----|--------|
| 3.1 | Edit-and-save-back of file contents into an archive (in-place add/delete/rename and preview already ship) | 🔴 | L |
| 3.2 | Drag files from OS / Explorer into the browser | 🟡 | M |
| 3.3 | "Extract Here" quick action (the opt-in "Extract to…" folder picker already ships) | 🟡 | S |
| 3.4 | Archive compare / diff (two archives, or archive vs folder) | 🟢 | L |
| 3.5 | Nested archive browse (archive-within-archive) | 🟢 | M |
| 3.6 | Advanced compression tuning UI (dictionary size, threads; level and solid mode already exist) | 🟢 | M |

**Exit:** save-back ships tested; "Extract Here" and drag-in feel native.

## Phase 4 — Engineering quality

| # | Item | Pri | Effort |
|---|------|-----|--------|
| 4.1 | VS Code integration/E2E tests with `@vscode/test-electron` (unit tests mock `vscode`; the real custom-editor lifecycle is not exercised) | 🔴 | L |
| 4.2 | `CONTRIBUTING.md` + architecture note (`engines → services → providers → webview`; `CONTEXT.md` and `TESTING-STANDARDS.md` already exist) | 🟡 | S |
| 4.3 | Include test-side TypeScript (`test/tsconfig.json`) in `npm run check` (today only `src/` is typechecked) | 🟡 | M |
| 4.4 | Coverage reporting in CI (non-blocking) | 🟢 | S |

**Exit:** a PR runs unit + E2E tests on all three OSes; contributors have a
codebase map and every TS surface is typechecked.

## Sequencing

1. **Next release:** 1.1 — storefront visuals, plus any small maintenance items.
2. **Then:** 4.1 (E2E harness) — the biggest de-risker.
3. **Then:** 3.1 (edit-and-save-back) as the next flagship, backed by the E2E harness.
4. **Ongoing:** 4.3, 2.2, and 🟢 items as capacity allows.

## Out of scope (for now)

- Reintroducing system-installed 7-Zip detection or extra native codec tiers —
  v3.1.0 standardized on bundled 7-Zip ZS native + WASM fallback and the
  native rar-rs CLI.
- Engine rewrites / swapping the bundled 7-Zip ZS or rar-rs cores.
- Cloud/remote archive sources (S3, etc.) — large surface, unclear demand.
- New *creation* formats — extract already covers 40+, and new ones add
  test/maintenance cost for little gain.
