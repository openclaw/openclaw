import type { OpenClawConfig } from "../config/types.openclaw.js";
import { racePromiseWithAbortSignal } from "../infra/abort-signal.js";
import type {
  WebContentExtractionResult,
  WebContentExtractMode,
} from "../plugins/web-content-extractor-types.js";
import { resolvePluginWebContentExtractors } from "../plugins/web-content-extractors.runtime.js";

export async function extractReadableContent(params: {
  html: string;
  url: string;
  extractMode: WebContentExtractMode;
  config?: OpenClawConfig;
  signal?: AbortSignal;
}): Promise<(WebContentExtractionResult & { extractor: string }) | null> {
  let extractors: ReturnType<typeof resolvePluginWebContentExtractors>;
  try {
    extractors = resolvePluginWebContentExtractors({ config: params.config });
  } catch {
    return null;
  }

  for (const extractor of extractors) {
    let result: WebContentExtractionResult | null | undefined;
    try {
      result = await racePromiseWithAbortSignal(
        () =>
          extractor.extract({
            html: params.html,
            url: params.url,
            extractMode: params.extractMode,
            signal: params.signal,
          }),
        params.signal,
        (signal) => signal.reason,
      );
      params.signal?.throwIfAborted();
    } catch {
      params.signal?.throwIfAborted();
      continue;
    }
    if (result?.text) {
      return {
        ...result,
        extractor: extractor.id,
      };
    }
  }
  return null;
}
