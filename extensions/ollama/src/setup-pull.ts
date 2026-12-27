import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { formatErrorMessage, toErrorObject } from "openclaw/plugin-sdk/error-runtime";
import { resolveTimeoutMs } from "openclaw/plugin-sdk/number-runtime";
import type { RuntimeEnv } from "openclaw/plugin-sdk/runtime";
import type { WizardPrompter } from "openclaw/plugin-sdk/setup";
import { fetchWithSsrFGuard } from "openclaw/plugin-sdk/ssrf-runtime";
import { raceWithTimeout } from "openclaw/plugin-sdk/time-runtime";
import { buildOllamaBaseUrlSsrFPolicy, resolveOllamaApiBase } from "./provider-models.js";
import { normalizeOllamaModelName } from "./setup-model-selection.js";
import { readOllamaNdjsonLines } from "./stream-ndjson.js";

const OLLAMA_PULL_RESPONSE_TIMEOUT_MS = 30_000;
const OLLAMA_PULL_STREAM_IDLE_TIMEOUT_MS = 300_000;

type OllamaPullChunk = {
  status?: string;
  notice?: string;
  total?: number;
  completed?: number;
  error?: string;
};

export type OllamaPullProgress = {
  status?: string;
  notice?: string;
  total?: number;
  completed?: number;
};

export type OllamaPullResult = { ok: true } | { ok: false; message: string };

function formatOllamaPullStatus(status: string): { text: string; hidePercent: boolean } {
  const trimmed = status.trim();
  const partStatusMatch = trimmed.match(/^([a-z-]+)\s+(?:sha256:)?[a-f0-9]{8,}$/i);
  if (partStatusMatch) {
    return { text: `${partStatusMatch[1]} part`, hidePercent: false };
  }
  const hidePercent = /^verifying\b.*\bdigest\b/i.test(trimmed);
  return { text: hidePercent ? "verifying digest" : trimmed, hidePercent };
}

async function readOllamaPullChunkWithIdleTimeout(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  serverLabel: string,
  idleTimeoutMs: number,
): Promise<ReadableStreamReadResult<Uint8Array>> {
  return await raceWithTimeout(
    () =>
      reader.read().catch((error: unknown) => {
        throw toErrorObject(error, "Non-Error rejection");
      }),
    idleTimeoutMs,
    () => {
      void reader.cancel().catch(() => undefined);
      throw new Error(
        `${serverLabel} pull stalled: no data received for ${Math.round(idleTimeoutMs / 1000)}s`,
      );
    },
  );
}

export async function pullOllamaModelCore(params: {
  baseUrl: string;
  modelName: string;
  config?: OpenClawConfig;
  onStatus?: (status: string, percent: number | null) => void;
  onProgress?: (progress: OllamaPullProgress) => void;
  signal?: AbortSignal;
  requestStream?: boolean;
  serverLabel?: string;
  auditContext?: string;
}): Promise<OllamaPullResult> {
  const serverLabel = params.serverLabel ?? "Ollama";
  const baseUrl = resolveOllamaApiBase(params.baseUrl);
  const modelName = normalizeOllamaModelName(params.modelName) ?? params.modelName.trim();
  const responseController = new AbortController();
  const idleTimeoutMs = resolveTimeoutMs(
    "plugin.ollama.pull-idle",
    OLLAMA_PULL_STREAM_IDLE_TIMEOUT_MS,
    params.config,
  );
  const responseTimeoutMs = resolveTimeoutMs(
    "plugin.ollama.pull-response",
    OLLAMA_PULL_RESPONSE_TIMEOUT_MS,
    params.config,
  );
  const responseTimeout = setTimeout(
    responseController.abort.bind(responseController),
    responseTimeoutMs,
  );
  try {
    params.signal?.throwIfAborted();
    const { response, release } = await fetchWithSsrFGuard({
      url: `${baseUrl}/api/pull`,
      init: {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(
          params.requestStream ? { model: modelName, stream: true } : { model: modelName },
        ),
      },
      signal: params.signal
        ? AbortSignal.any([responseController.signal, params.signal])
        : responseController.signal,
      streamTimeoutMs: Math.max(responseTimeoutMs, idleTimeoutMs),
      policy: buildOllamaBaseUrlSsrFPolicy(baseUrl),
      auditContext: params.auditContext ?? "ollama-setup.pull",
    });
    clearTimeout(responseTimeout);
    try {
      if (!response.ok) {
        void response.body?.cancel().catch(() => undefined);
        return { ok: false, message: `Failed to download ${modelName} (HTTP ${response.status})` };
      }
      if (!response.body) {
        return { ok: false, message: `Failed to download ${modelName} (no response body)` };
      }

      const reader = response.body.getReader();
      const layers = new Map<string, { total: number; completed: number }>();

      for await (const line of readOllamaNdjsonLines(reader, {
        decoder: new TextDecoder(),
        read: () => readOllamaPullChunkWithIdleTimeout(reader, serverLabel, idleTimeoutMs),
      })) {
        let chunk: OllamaPullChunk | null;
        try {
          chunk = JSON.parse(line) as OllamaPullChunk | null;
        } catch {
          continue;
        }
        if (!chunk) {
          continue;
        }
        if (chunk.error) {
          return { ok: false, message: `Download failed: ${chunk.error}` };
        }
        if (!chunk.status) {
          if (chunk.notice) {
            params.onProgress?.({ notice: chunk.notice });
          }
          continue;
        }
        if (chunk.status === "success") {
          return { ok: true };
        }
        if (chunk.total && chunk.completed !== undefined) {
          layers.set(chunk.status, { total: chunk.total, completed: chunk.completed });
          const totals = { total: 0, completed: 0 };
          for (const layer of layers.values()) {
            totals.total += layer.total;
            totals.completed += layer.completed;
          }
          params.onStatus?.(
            chunk.status,
            totals.total > 0 ? Math.round((totals.completed / totals.total) * 100) : null,
          );
          params.onProgress?.({ status: chunk.status, ...totals });
        } else {
          params.onStatus?.(chunk.status, null);
          params.onProgress?.({ status: chunk.status });
        }
      }
      throw new Error("pull stream ended before success");
    } finally {
      await release();
    }
  } catch (err) {
    return { ok: false, message: `Failed to download ${modelName}: ${formatErrorMessage(err)}` };
  } finally {
    clearTimeout(responseTimeout);
  }
}

export async function pullOllamaModel(
  baseUrl: string,
  modelName: string,
  prompter: WizardPrompter,
  signal?: AbortSignal,
  config?: OpenClawConfig,
): Promise<boolean> {
  const spinner = prompter.progress(`Downloading ${modelName}...`);
  const result = await pullOllamaModelCore({
    baseUrl,
    modelName,
    config,
    ...(signal ? { signal } : {}),
    onStatus: (status, percent) => {
      const displayStatus = formatOllamaPullStatus(status);
      const progress = displayStatus.hidePercent ? "" : ` - ${percent ?? 0}%`;
      spinner.update(`Downloading ${modelName} - ${displayStatus.text}${progress}`);
    },
  });
  spinner.stop(result.ok ? `Downloaded ${modelName}` : result.message);
  return result.ok;
}

export async function pullOllamaModelNonInteractive(
  baseUrl: string,
  modelName: string,
  runtime: RuntimeEnv,
  config?: OpenClawConfig,
): Promise<boolean> {
  runtime.log(`Downloading ${modelName}...`);
  const result = await pullOllamaModelCore({ baseUrl, modelName, config });
  if (result.ok) {
    runtime.log(`Downloaded ${modelName}`);
  } else {
    runtime.error(result.message);
  }
  return result.ok;
}
