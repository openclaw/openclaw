import type {
  TranscriptsExportParams,
  TranscriptsGetParams,
  TranscriptsListParams,
} from "../../packages/gateway-protocol/src/schema/transcripts.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { ensureTranscriptSummary } from "./capture-summary.js";
import { resolveSourceProvider } from "./capture.js";
import { resolveTranscriptsConfig } from "./config.js";
import { exportTranscriptLibrary, getTranscriptLibrary, listTranscriptLibrary } from "./library.js";
import { readTranscriptLibraryStatus } from "./status.js";
import { createTranscriptsStore } from "./store.js";

export type TranscriptLibrary = ReturnType<typeof openTranscriptLibrary>;

export function openTranscriptLibrary({
  stateDir,
  cfg,
  assertCurrent,
}: {
  stateDir: string;
  cfg: OpenClawConfig;
  assertCurrent: () => void;
}) {
  const store = createTranscriptsStore(stateDir);
  const names = new Map<string, string | undefined>();
  const providerName = (providerId: string) => {
    if (!names.has(providerId)) {
      const provider = resolveSourceProvider(providerId, {
        config: cfg,
        stateDir,
        logger: console,
      });
      names.set(providerId, provider?.name);
    }
    return names.get(providerId);
  };
  const get = (params: TranscriptsGetParams) => getTranscriptLibrary(store, params, providerName);
  return {
    list: (params: TranscriptsListParams) => listTranscriptLibrary(store, params, providerName),
    get,
    export: (params: TranscriptsExportParams) => exportTranscriptLibrary(store, params),
    status: () => readTranscriptLibraryStatus(store, cfg),
    async summarize(params: Pick<TranscriptsGetParams, "selector">) {
      const { entry } = await store.readLibraryEntry(params);
      assertCurrent();
      if (!entry.hasSummary && entry.utteranceCount > 0) {
        await ensureTranscriptSummary({
          stateDir,
          store,
          session: entry.session,
          config: resolveTranscriptsConfig(cfg.transcripts),
          cfg,
          allowAppends: entry.session.stoppedAt === undefined,
          assertCurrent,
        });
      }
      assertCurrent();
      const result = await get(params);
      assertCurrent();
      return result;
    },
  };
}
