import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { readBoundedResponseBytes } from "./bounded-response.mjs";
import { compareAscii } from "./canonical-json.mjs";
import {
  fetchNpmRegistryPackumentWithRetry,
  fetchNpmRegistryTarballWithRetry,
} from "./npm-publish-plan.mjs";

export const BROWSER_RELAY_STORE_ID = "kcdjddhmeafeomebliikmbpblkmkfoig";
const digest = (bytes) => "sha256:" + createHash("sha256").update(bytes).digest("hex");
const day = 86_400_000;
function requireValue(value, message) {
  if (!value) {
    throw new Error("Browser relay release: " + message);
  }
}
function exact(value, keys, label) {
  requireValue(
    value &&
      typeof value === "object" &&
      !Array.isArray(value) &&
      isDeepStrictEqual(Object.keys(value).toSorted(compareAscii), keys.toSorted(compareAscii)),
    "invalid " + label,
  );
}
function utc(value) {
  requireValue(
    typeof value === "string" &&
      Number.isFinite(Date.parse(value)) &&
      new Date(value).toISOString() === value,
    "expected canonical UTC timestamp",
  );
  return Date.parse(value);
}
function sha256(value) {
  requireValue(
    typeof value === "string" && /^sha256:[a-f0-9]{64}$/.test(value),
    "invalid observed artifact digest",
  );
}

export function validateBrowserRelayAvailability(record, observation) {
  exact(observation, ["observedAt", "extension", "mcporter"], "client availability observation");
  exact(
    observation.extension,
    ["id", "version", "crxSha256", "manifestSha256"],
    "Store observation",
  );
  requireValue(
    isDeepStrictEqual(observation.extension, {
      id: BROWSER_RELAY_STORE_ID,
      ...record.extension,
      manifestSha256: observation.extension.manifestSha256,
    }) && isDeepStrictEqual(observation.mcporter, { name: "mcporter", ...record.mcporter }),
    "observed clients differ from approved bytes",
  );
  sha256(observation.extension.manifestSha256);
  requireValue(
    Date.parse(record.v2ExpiresAt) >= utc(observation.observedAt) + 30 * day,
    "v2 deadline must allow 30 days after public client observation",
  );
  return observation;
}
export async function observeBrowserRelayAvailability(record, { fetchImpl = fetch } = {}) {
  requireValue(
    record.phase === "grace" && record.availabilityAdmission === undefined,
    "first availability observation requires grace",
  );
  const signal = AbortSignal.timeout(60_000);
  let url = new URL("https://clients2.google.com/service/update2/crx");
  url.search = new URLSearchParams({
    response: "redirect",
    prodversion: "131.0.6778.204",
    acceptformat: "crx3",
    x: `id=${BROWSER_RELAY_STORE_ID}&uc`,
  }).toString();
  let response;
  for (let redirects = 0; redirects <= 5; redirects++) {
    requireValue(
      url.protocol === "https:" &&
        !url.username &&
        !url.password &&
        (url.hostname === "clients2.google.com" || url.hostname.endsWith(".googleusercontent.com")),
      "Store delivery redirected outside Google",
    );
    response = await fetchImpl(url.href, {
      redirect: "manual",
      signal,
      headers: { "cache-control": "no-cache" },
    });
    if (![301, 302, 303, 307, 308].includes(response.status)) {
      break;
    }
    const location = response.headers.get("location");
    await response.body?.cancel();
    requireValue(location, "Store redirect has no location");
    url = new URL(location, url);
  }
  requireValue(response?.ok, "official Store delivery is unavailable");
  const crx = await readBoundedResponseBytes(response, "Chrome Store CRX", 32 * 1024 * 1024, {
    signal,
  });
  requireValue(
    crx.length >= 12 &&
      crx.toString("ascii", 0, 4) === "Cr24" &&
      crx.readUInt32LE(4) === 3 &&
      crx.readUInt32LE(8) <= 64 * 1024 &&
      digest(crx) === record.extension.crxSha256,
    "served CRX differs from the approved Store artifact",
  );
  const directory = mkdtempSync(join(tmpdir(), "browser-relay-crx-"));
  let manifest;
  try {
    const archive = join(directory, "extension.zip");
    writeFileSync(archive, crx.subarray(12 + crx.readUInt32LE(8)), { mode: 0o600 });
    manifest = execFileSync("unzip", ["-p", archive, "manifest.json"], {
      maxBuffer: 128 * 1024,
      timeout: 10_000,
      env: { PATH: process.env.PATH },
      stdio: ["ignore", "pipe", "pipe"],
    });
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
  const parsed = JSON.parse(manifest.toString("utf8"));
  requireValue(
    parsed?.manifest_version === 3 && parsed.version === record.extension.version,
    "served Store manifest differs from the approved client",
  );
  const registry = await fetchNpmRegistryPackumentWithRetry({
    packageName: "mcporter",
    packageUrl: "https://registry.npmjs.org/mcporter",
    exactVersion: record.mcporter.version,
    maxBytes: 16 * 1024 * 1024,
    fetchImpl,
  });
  const published = registry.packument?.versions?.[record.mcporter.version];
  requireValue(
    registry.ok &&
      registry.packument?.name === "mcporter" &&
      published?.name === "mcporter" &&
      published.version === record.mcporter.version &&
      published.dist?.integrity === record.mcporter.integrity,
    "approved MCPorter version is not public",
  );
  const tarballUrl = new URL(published.dist.tarball);
  requireValue(
    tarballUrl.origin === "https://registry.npmjs.org" &&
      !tarballUrl.username &&
      !tarballUrl.password,
    "MCPorter tarball left the canonical registry",
  );
  const tarball = await fetchNpmRegistryTarballWithRetry({
    packageName: "mcporter",
    packageUrl: tarballUrl.href,
    maxBytes: 64 * 1024 * 1024,
    fetchImpl,
  });
  requireValue(
    "sha512-" + createHash("sha512").update(tarball).digest("base64") === record.mcporter.integrity,
    "served MCPorter bytes differ from approved integrity",
  );
  return {
    extension: {
      id: BROWSER_RELAY_STORE_ID,
      ...record.extension,
      manifestSha256: digest(manifest),
    },
    mcporter: { name: "mcporter", ...record.mcporter },
  };
}
