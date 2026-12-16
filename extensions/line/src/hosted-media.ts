import type { IncomingMessage, ServerResponse } from "node:http";
import { resolveExpiresAtMsFromDurationMs } from "openclaw/plugin-sdk/number-runtime";
import {
  buildHostedOutboundMediaResponseHeaders,
  createHostedOutboundMediaStore,
  type HostedOutboundMediaChunkRecord,
  type HostedOutboundMediaMetaRecord,
  type HostedOutboundMediaStore,
} from "openclaw/plugin-sdk/outbound-media";
import { safeEqualSecret } from "openclaw/plugin-sdk/security-runtime";
import { LINE_HOSTED_MEDIA_PATH } from "./media-url.js";
import { getLineRuntime } from "./runtime.js";

let hostedMediaStore: HostedOutboundMediaStore | undefined;
let hostedMediaRuntime: ReturnType<typeof getLineRuntime> | undefined;

function getHostedMediaStore(): HostedOutboundMediaStore {
  const runtime = getLineRuntime();
  if (hostedMediaStore && hostedMediaRuntime === runtime) {
    return hostedMediaStore;
  }
  hostedMediaStore = createHostedOutboundMediaStore({
    metadataStore: runtime.state.openKeyedStore<HostedOutboundMediaMetaRecord>({
      namespace: "hosted-outbound-media",
      maxEntries: 64,
      overflowPolicy: "reject-new",
    }),
    chunkStore: runtime.state.openKeyedStore<HostedOutboundMediaChunkRecord>({
      namespace: "hosted-outbound-media-chunks",
      maxEntries: 2048,
      overflowPolicy: "reject-new",
    }),
    ttlMs: 10 * 60_000,
    maxEntries: 64,
    maxChunkRows: 2048,
    maxTotalBytes: 64 * 1024 * 1024,
    overflowPolicy: "reject-new",
    resolveExpiresAtMs: resolveExpiresAtMsFromDurationMs,
  });
  hostedMediaRuntime = runtime;
  return hostedMediaStore;
}

export async function prepareHostedLineMedia(
  params: Omit<Parameters<HostedOutboundMediaStore["prepareUrl"]>[0], "routePath">,
): Promise<string> {
  return await getHostedMediaStore().prepareUrl({ ...params, routePath: LINE_HOSTED_MEDIA_PATH });
}

export async function handleHostedLineMediaRequest(
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const url = new URL(req.url ?? "/", "http://localhost");
  const id = url.pathname.slice(LINE_HOSTED_MEDIA_PATH.length);
  if (!url.pathname.startsWith(LINE_HOSTED_MEDIA_PATH) || !/^[a-f0-9]{24}$/.test(id)) {
    res.writeHead(404).end("Not Found");
    return;
  }
  if (req.method !== "GET" && req.method !== "HEAD") {
    res.writeHead(405, { Allow: "GET, HEAD" }).end("Method Not Allowed");
    return;
  }
  const store = getHostedMediaStore();
  const now = Date.now();
  const metadata = await store.readMetadata(id, now);
  if (
    !metadata ||
    metadata.routePath !== LINE_HOSTED_MEDIA_PATH ||
    !safeEqualSecret(url.searchParams.get("token"), metadata.token)
  ) {
    res.writeHead(404).end("Not Found");
    return;
  }
  const entry = req.method === "GET" ? await store.read(id, now) : undefined;
  if (req.method === "GET" && !entry) {
    res.writeHead(404).end("Not Found");
    return;
  }
  res.writeHead(200, buildHostedOutboundMediaResponseHeaders(metadata));
  res.end(entry?.buffer);
  // LINE may fetch the original and preview separately, so reads do not consume the URL.
}
