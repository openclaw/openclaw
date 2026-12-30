import { saveResponseMedia } from "openclaw/plugin-sdk/media-runtime";
import { resolveMSTeamsMediaKind } from "./html.js";
import type { MSTeamsInboundMedia } from "./types.js";

export async function downloadAndStoreMSTeamsRemoteMedia(params: {
  url: string;
  filePathHint: string;
  fetchImpl: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
  maxBytes: number;
  contentTypeHint?: string;
  kind?: MSTeamsInboundMedia["kind"];
}): Promise<MSTeamsInboundMedia> {
  const response = await params.fetchImpl(params.url, { redirect: "follow" });
  try {
    const saved = await saveResponseMedia(response, {
      sourceUrl: params.url,
      filePathHint: params.filePathHint,
      maxBytes: params.maxBytes,
      fallbackContentType: params.contentTypeHint,
    });
    return {
      path: saved.path,
      contentType: saved.contentType,
      kind:
        params.kind ??
        resolveMSTeamsMediaKind({
          contentType: saved.contentType,
          fileName: params.filePathHint,
        }),
    };
  } finally {
    await response.body?.cancel().catch(() => undefined);
  }
}
