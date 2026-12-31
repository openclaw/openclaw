import { loadBundledPluginPublicArtifactModuleSync } from "../../plugins/public-surface-loader.js";

type GeminiCliHistoryRequest = {
  homeDir: string;
  cliSessionId: string;
  terminalText?: string;
  startedAt?: number;
  replyIds?: readonly string[];
  maxChars: number;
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
  params: Omit<GeminiCliHistoryRequest, "maxChars">,
): Promise<GeminiCliHistoryResult | undefined> {
  try {
    const surface = loadBundledPluginPublicArtifactModuleSync<{
      readGeminiCliNativeHistory: (
        params: GeminiCliHistoryRequest,
      ) => Promise<GeminiCliHistoryResult | undefined>;
    }>({ dirName: "google", artifactBasename: "runtime-api.js" });
    return await surface.readGeminiCliNativeHistory({ ...params, maxChars: 256 * 1024 });
  } catch {
    params.abortSignal?.throwIfAborted();
    return undefined;
  }
}
