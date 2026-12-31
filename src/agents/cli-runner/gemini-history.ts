import { loadBundledPluginPublicArtifactModuleSync } from "../../plugins/public-surface-loader.js";

type GeminiCliHistoryRequest = {
  homeDir: string;
  cliSessionId: string;
  terminalText?: string;
  startedAt?: number;
  replyIds?: readonly string[];
  maxBytes: number;
  abortSignal?: AbortSignal;
};

type GeminiCliHistoryResult = {
  terminalMessageId?: string;
  toolResults: {
    externalId: string;
    toolCallId: string;
    toolName: string;
    text: string;
    isError: boolean;
    timestamp: number;
  }[];
};

export async function readGeminiCliNativeHistory(
  params: Omit<GeminiCliHistoryRequest, "maxBytes">,
): Promise<GeminiCliHistoryResult | undefined> {
  try {
    const surface = loadBundledPluginPublicArtifactModuleSync<{
      readGeminiCliNativeHistory: (
        params: GeminiCliHistoryRequest,
      ) => Promise<GeminiCliHistoryResult | undefined>;
    }>({ dirName: "google", artifactBasename: "runtime-api.js" });
    return await surface.readGeminiCliNativeHistory({ ...params, maxBytes: 5 * 1024 * 1024 });
  } catch {
    params.abortSignal?.throwIfAborted();
    return undefined;
  }
}
