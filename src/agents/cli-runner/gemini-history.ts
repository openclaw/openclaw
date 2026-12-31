import { loadBundledPluginPublicArtifactModuleSync } from "../../plugins/public-surface-loader.js";

type GeminiCliTurnStart = { file?: string; position: number };

type GeminiCliHistoryRequest = {
  homeDir: string;
  cliSessionId: string;
  terminalText?: string;
  startedAt?: number;
  replyIds?: readonly string[];
  maxChars: number;
  abortSignal?: AbortSignal;
  start?: GeminiCliTurnStart;
};

type GeminiCliTurnRequest = Pick<GeminiCliHistoryRequest, "homeDir" | "abortSignal"> & {
  cliSessionId?: string;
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

function historySurface() {
  return loadBundledPluginPublicArtifactModuleSync<{
    readGeminiCliNativeHistory: (
      params: GeminiCliHistoryRequest,
    ) => Promise<GeminiCliHistoryResult | undefined>;
    captureGeminiCliNativeTurn: (
      params: GeminiCliTurnRequest,
    ) => Promise<GeminiCliTurnStart | undefined>;
  }>({ dirName: "google", artifactBasename: "runtime-api.js" });
}

export async function captureGeminiCliNativeTurn(
  params: GeminiCliTurnRequest,
): Promise<GeminiCliTurnStart | undefined> {
  if (!params.cliSessionId) {
    return { position: 0 };
  }
  try {
    return await historySurface().captureGeminiCliNativeTurn(params);
  } catch {
    params.abortSignal?.throwIfAborted();
    return undefined;
  }
}

export async function readGeminiCliNativeHistory(
  params: Omit<GeminiCliHistoryRequest, "maxChars">,
): Promise<GeminiCliHistoryResult | undefined> {
  try {
    return await historySurface().readGeminiCliNativeHistory({ ...params, maxChars: 256 * 1024 });
  } catch {
    params.abortSignal?.throwIfAborted();
    return undefined;
  }
}
