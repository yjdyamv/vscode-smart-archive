/**
 * Pinned rar-rs release facts — Smart Archiver
 *
 * The RAR engine is the native `rar` + `unrar` CLI built by the rar-rs
 * project (a WinRAR-compatible command line). It is downloaded from that
 * project's GitHub release by scripts/install-rar5-platforms.mjs; the npm
 * binding/WASI packages are no longer used.
 *
 * @module scripts/lib/releases
 */

/** GitHub repository that publishes the CLI assets. */
export const RAR5_REPO = "yjdyamv/rar-rs";

/** Release tag the installer pins (keep the assets map in sync). */
export const RAR5_VERSION = "0.22.0";
