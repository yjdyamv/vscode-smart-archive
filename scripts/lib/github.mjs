import { httpGet, httpGetRetry, httpGetMirrored } from "./http.mjs";
import { sha256 } from "./hash-pins.mjs";

const API_HEADERS = {
  "User-Agent": "smart-archiver-vscode",
  Accept: "application/vnd.github+json",
};

// Remember unreachable direct GitHub hosts for this process so each asset
// does not pay the connect timeout again before using the fallbacks.
let standardBlocked = false;
let apiBlocked = false;

/**
 * Resolve an asset from a GitHub release, trying in order:
 *   1. the standard release URL (fast on unrestricted networks),
 *   2. mirror prefixes (gh-proxy.com etc., when github.com is unreachable),
 *   3. the GitHub assets API as a final network fallback.
 * Callers still verify SHA-256 afterwards, so neither the API fallback nor
 * mirrors can inject binaries.
 */
async function fetchReleaseAsset({ repo, tag, assetName, expectedSha256 }) {
  const standardUrl = `https://github.com/${repo}/releases/download/${tag}/${assetName}`;
  const attempts = [];
  if (!standardBlocked) {
    attempts.push([
      "standard",
      async () => {
        try {
          return await httpGetRetry(standardUrl, { timeoutMs: 5000, retries: 1 });
        } catch (err) {
          standardBlocked = true;
          throw err;
        }
      },
    ]);
  }
  attempts.push([
    "mirror",
    () =>
      httpGetMirrored(standardUrl, { timeoutMs: 120000, retries: 1, skipDirect: standardBlocked }),
  ]);
  if (!apiBlocked) {
    attempts.push([
      "assets-api",
      async () => {
        try {
          return await fetchViaAssetsApi(repo, tag, assetName);
        } catch (err) {
          apiBlocked = true;
          throw err;
        }
      },
    ]);
  }

  let lastErr;
  for (const [label, fn] of attempts) {
    try {
      const buf = await fn();
      if (buf && buf.length > 0) {
        // A middlebox/proxy can return an HTTP 200 page instead of the asset.
        // Verify per strategy so a wrong body falls through to the next
        // source; downloadWithCache still re-checks before writing.
        if (expectedSha256 && sha256(buf) !== expectedSha256) {
          lastErr = new Error(
            `SHA-256 mismatch via ${label}: expected ${expectedSha256}, got ${sha256(buf)}`,
          );
          console.warn(`[github] ${assetName} ${label} failed: ${lastErr.message}`);
          continue;
        }
        console.log(`[github] ${assetName} fetched via ${label} (${buf.length} bytes)`);
        return buf;
      }
      lastErr = new Error(`${label}: empty response`);
    } catch (err) {
      lastErr = err;
      console.warn(
        `[github] ${assetName} ${label} failed: ${err && err.message ? err.message : err}`,
      );
    }
  }
  throw lastErr || new Error(`no fetch strategy succeeded for ${assetName}`);
}

/**
 * GitHub assets API: resolve the asset id for a release tag, then download
 * with `Accept: application/octet-stream`. api.github.com redirects (302)
 * straight to objects.githubusercontent.com, which is reachable even where
 * github.com HTML downloads stall. Big files can be slow — generous timeout.
 */
async function fetchViaAssetsApi(repo, tag, assetName) {
  const apiBase = `https://api.github.com/repos/${repo}`;
  const rel = await httpGet(`${apiBase}/releases/tags/${tag}`, 5, 5000, API_HEADERS);
  const assets = JSON.parse(rel.toString("utf8")).assets || [];
  const asset = assets.find((a) => a.name === assetName);
  if (!asset || !asset.id) {
    throw new Error(`asset "${assetName}" not found in release ${tag} (assets API)`);
  }
  const buf = await httpGetRetry(`${apiBase}/releases/assets/${asset.id}`, {
    timeoutMs: 300000,
    retries: 2,
    // API_HEADERS first: its Accept is intentionally overridden below, so
    // the request asks GitHub for the binary (302 to objects.githubusercontent.com)
    // instead of the asset metadata JSON.
    headers: { ...API_HEADERS, Accept: "application/octet-stream" },
  });
  if (
    buf.length > 0 &&
    buf[0] === 0x7b && // '{'
    buf.length < 4096 &&
    buf.toString("utf8", 0, 200).includes('"url":')
  ) {
    throw new Error(`assets API returned metadata JSON instead of the binary for ${assetName}`);
  }
  return buf;
}

export { fetchReleaseAsset };
