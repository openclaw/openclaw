import fs from "node:fs/promises";
import {
  collectNestedErrorCandidates,
  extractErrorCode,
} from "@openclaw/normalization-core/error-coercion";
import { resolveTimeoutMs } from "../../config/timeout-defaults.js";
import { isAbortError } from "../../infra/abort-signal.js";
import { readHostFreeMemoryBytes } from "../../infra/host-memory.js";
import { readResponseWithLimit } from "../../infra/http-response-body.js";
import { fetchWithSsrFGuard } from "../../infra/net/fetch-guard.js";
import { compareOpenClawReleaseVersions } from "../../infra/semver.js";
import { verifyMacGatewayArchive } from "./mac-gateway-archive.js";

const feed = "https://raw.githubusercontent.com/openclaw/openclaw/main/appcast.xml";
const sparkleKey = "AGCY8w5vHirVfGGDGc8Szc5iuOqupZSh9pMj/Qs67XI=";

export class TemporaryMacDownloadError extends Error {}

export class MacArchiveDeferredError extends Error {}

const temporaryCodes = new Set([
  "ECONNRESET",
  "ETIMEDOUT",
  "EAI_AGAIN",
  "ENETUNREACH",
  "EHOSTUNREACH",
  "ENETDOWN",
  "UND_ERR_SOCKET",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
]);

function transferFailure(error: unknown): never {
  if (
    !isAbortError(error) &&
    collectNestedErrorCandidates(error).some(
      (cause) =>
        (cause instanceof Error && cause.name === "TimeoutError") ||
        temporaryCodes.has(extractErrorCode(cause) ?? ""),
    )
  ) {
    throw new TemporaryMacDownloadError();
  }
  throw error;
}

function unavailable(status: number): never {
  if ([408, 502, 503, 504].includes(status)) {
    throw new TemporaryMacDownloadError();
  }
  throw new Error("Mac release unavailable");
}

async function* boundedArchive(reader: ReadableStreamDefaultReader<Uint8Array>, size: number) {
  let remaining = size;
  try {
    for (;;) {
      const { value, done } = await reader.read().catch(transferFailure);
      if (done) {
        if (remaining !== 0) {
          throw new Error("Truncated Mac release");
        }
        return;
      }
      remaining -= value.byteLength;
      if (remaining < 0) {
        throw new Error("Oversized Mac release");
      }
      yield value;
    }
  } finally {
    reader.releaseLock();
  }
}

export class PendingMacReleaseError extends Error {}

function archiveMetadata(entry: string) {
  const signature = entry.match(/\ssparkle:edSignature="([A-Za-z0-9+/]{86}==)"/u)?.[1];
  const size = Number(entry.match(/\slength="([0-9]{1,10})"/u)?.[1]);
  return signature && Number.isSafeInteger(size) && size > 0 && size <= 768 * 1024 * 1024
    ? { signature, size }
    : undefined;
}

function releaseUrl(version: string) {
  return `https://github.com/openclaw/openclaw/releases/download/v${version}/OpenClaw-${version}.zip`;
}

function isLaggingFeed(entries: string[], version: string) {
  const seen = new Set<string>();
  for (const entry of entries) {
    const older = entry.match(/\/OpenClaw-([\w.-]+)\.zip"/u)?.[1];
    if (
      !older ||
      !entry.includes(` url="${releaseUrl(older)}"`) ||
      seen.has(older) ||
      (compareOpenClawReleaseVersions(older, version) ?? 0) >= 0 ||
      !archiveMetadata(entry)
    ) {
      return false;
    }
    seen.add(older);
  }
  return seen.size > 0;
}

export async function downloadMacGatewayRelease(
  version: string,
  destination: string,
  signal: AbortSignal,
  assertCurrent: () => void,
  automatic: boolean,
): Promise<void> {
  const url = releaseUrl(version);
  const guard = {
    signal,
    requireHttps: true,
    capture: false as const,
    beforeRequest: () => {
      signal.throwIfAborted();
      assertCurrent();
    },
  };
  const appcast = await fetchWithSsrFGuard({
    ...guard,
    url: feed,
    maxRedirects: 0,
    timeoutMs: resolveTimeoutMs("desktop.mac-feed", 15_000),
  }).catch(transferFailure);
  let xml: string;
  try {
    if (!appcast.response.ok) {
      unavailable(appcast.response.status);
    }
    xml = (
      await readResponseWithLimit(appcast.response, 4 * 1024 * 1024, { signal }).catch(
        transferFailure,
      )
    ).toString("utf8");
  } finally {
    await appcast.release();
  }
  const entries = Array.from(xml.matchAll(/<enclosure\s[^<>]*>/gu), (match) => match[0]);
  const matches = entries.filter((entry) => entry.includes(` url="${url}"`));
  if (automatic && matches.length === 0 && isLaggingFeed(entries, version)) {
    throw new PendingMacReleaseError();
  }
  const metadata = matches.length === 1 && matches[0] ? archiveMetadata(matches[0]) : undefined;
  if (!metadata) {
    throw new Error("No matching signed Mac release");
  }
  const { signature, size } = metadata;
  const checkHeadroom = () => {
    if (automatic) {
      const available = readHostFreeMemoryBytes();
      if (available > 0 && available < size) {
        throw new MacArchiveDeferredError();
      }
    }
  };
  checkHeadroom();
  const archive = await fetchWithSsrFGuard({
    ...guard,
    url,
    policy: { hostnameAllowlist: ["github.com", "release-assets.githubusercontent.com"] },
    maxRedirects: 2,
    timeoutMs: resolveTimeoutMs("desktop.mac-download", 300_000),
  }).catch(transferFailure);
  try {
    const reader = archive.response.body?.getReader();
    if (archive.response.status !== 200 || !reader) {
      unavailable(archive.response.status);
    }
    guard.beforeRequest();
    await fs.writeFile(destination, boundedArchive(reader, size), {
      signal,
      mode: 0o600,
      flag: "wx",
    });
  } finally {
    await archive.release();
  }
  guard.beforeRequest();
  checkHeadroom();
  const verified = await verifyMacGatewayArchive(
    { path: destination, size, publicKey: sparkleKey, signatureBase64Url: signature },
    signal,
  );
  guard.beforeRequest();
  if (!verified) {
    throw new Error("Invalid Mac release signature or length");
  }
}
