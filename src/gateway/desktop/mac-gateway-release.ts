import { verifyEd25519SignatureBytes } from "../../infra/ed25519-signature.js";
import { readResponseWithLimit } from "../../infra/http-response-body.js";
import { fetchWithSsrFGuard } from "../../infra/net/fetch-guard.js";

const feed = "https://raw.githubusercontent.com/openclaw/openclaw/main/appcast.xml";
const sparkleKey = "AGCY8w5vHirVfGGDGc8Szc5iuOqupZSh9pMj/Qs67XI=";

export async function downloadMacGatewayRelease(
  version: string,
  signal: AbortSignal,
  assertCurrent: () => void,
): Promise<Buffer> {
  const url = `https://github.com/openclaw/openclaw/releases/download/v${version}/OpenClaw-${version}.zip`;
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
    timeoutMs: 15000,
  });
  let xml: string;
  try {
    if (!appcast.response.ok) {
      throw new Error("Mac release feed unavailable");
    }
    xml = (await readResponseWithLimit(appcast.response, 4 * 1024 * 1024, { signal })).toString(
      "utf8",
    );
  } finally {
    await appcast.release();
  }
  const entries = Array.from(xml.matchAll(/<enclosure\s[^<>]*>/gu), (match) => match[0]).filter(
    (entry) => entry.includes(` url="${url}"`),
  );
  const entry = entries.length === 1 ? entries[0] : undefined;
  const signature = entry?.match(/\ssparkle:edSignature="([A-Za-z0-9+/]{86}==)"/u)?.[1];
  const size = Number(entry?.match(/\slength="([0-9]{1,10})"/u)?.[1]);
  if (!signature || !Number.isSafeInteger(size) || size < 1 || size > 768 * 1024 * 1024) {
    throw new Error("No matching signed Mac release");
  }
  const archive = await fetchWithSsrFGuard({
    ...guard,
    url,
    policy: { hostnameAllowlist: ["github.com", "release-assets.githubusercontent.com"] },
    maxRedirects: 2,
    timeoutMs: 300000,
  });
  try {
    const reader = archive.response.body?.getReader();
    if (archive.response.status !== 200 || !reader) {
      throw new Error("Mac release unavailable");
    }
    const payload = Buffer.alloc(size);
    let offset = 0;
    for (;;) {
      const { value, done } = await reader.read();
      if (done) {
        break;
      }
      if (value.length > size - offset) {
        await reader.cancel();
        throw new Error("Oversized Mac release");
      }
      payload.set(value, offset);
      offset += value.length;
    }
    guard.beforeRequest();
    if (
      offset !== size ||
      !verifyEd25519SignatureBytes({
        publicKey: sparkleKey,
        payload,
        signatureBase64Url: signature,
      })
    ) {
      throw new Error("Invalid Mac release signature or length");
    }
    return payload;
  } finally {
    await archive.release();
  }
}
