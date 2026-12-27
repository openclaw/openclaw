import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { resolveTimeoutMs } from "openclaw/plugin-sdk/number-runtime";
import { readProviderJsonResponse } from "openclaw/plugin-sdk/provider-http";
import { fetchWithSsrFGuard } from "openclaw/plugin-sdk/ssrf-runtime";
import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import { normalizeModelRef } from "./model-ref.js";
import { buildOllamaBaseUrlSsrFPolicy } from "./provider-models.js";

const SEARCH_TIMEOUT_MS = 15_000;
const MAX_RESPONSE_BYTES = 512 * 1024;
const SEARCH_LIMIT = 30;
const MAX_ROWS = 100;
const UNREADABLE_MESSAGE = "llmman sent a search reply OpenClaw could not read.";

type LlmmanSearchRow = { name: string; pulls?: number; size?: number; fit?: number };

type LlmmanSearchResult = { ok: true; models: LlmmanSearchRow[] } | { ok: false; message: string };

function count(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? Math.floor(value)
    : undefined;
}

function normalizeRows(payload: unknown): LlmmanSearchRow[] | undefined {
  if (!isRecord(payload) || !Array.isArray(payload.models)) {
    return undefined;
  }
  return payload.models.slice(0, MAX_ROWS).flatMap((raw) => {
    const name = isRecord(raw) ? normalizeModelRef(raw.name) : undefined;
    if (!isRecord(raw) || !name) {
      return [];
    }
    return [{ name, pulls: count(raw.pulls), size: count(raw.size), fit: count(raw.fit) }];
  });
}

function failureForStatus(status: number): string {
  if (status === 401 || status === 403) {
    return "llmman requires an API key, which the pull card does not send. Find models with llmman search in a terminal.";
  }
  if (status === 404) {
    return "Search isn't available on this llmman server. You can still type a model reference below and press Pull.";
  }
  return status === 502
    ? "llmman could not reach the model registries. Try again shortly."
    : `llmman could not search models (HTTP ${status}).`;
}

export async function searchLlmmanModels(params: {
  baseUrl: string;
  config?: OpenClawConfig;
  query: string;
  signal: AbortSignal;
}): Promise<LlmmanSearchResult> {
  const timeoutMs = resolveTimeoutMs("plugin.ollama.pull-search", SEARCH_TIMEOUT_MS, params.config);
  const timeout = AbortSignal.timeout(timeoutMs);
  const signal = AbortSignal.any([timeout, params.signal]);
  const search = new URLSearchParams({ q: params.query, limit: String(SEARCH_LIMIT), fit: "1" });
  let release: (() => Promise<void>) | undefined;
  try {
    const guarded = await fetchWithSsrFGuard({
      url: `${params.baseUrl}/llmman/search?${search}`,
      init: { headers: { Accept: "application/json" } },
      signal,
      streamTimeoutMs: timeoutMs,
      policy: buildOllamaBaseUrlSsrFPolicy(params.baseUrl),
      auditContext: "ollama-pull.search",
    });
    release = guarded.release;
    if (!guarded.response.ok) {
      return { ok: false, message: failureForStatus(guarded.response.status) };
    }
    const models = normalizeRows(
      await readProviderJsonResponse<unknown>(guarded.response, "llmman search", {
        maxBytes: MAX_RESPONSE_BYTES,
        chunkTimeoutMs: timeoutMs,
        signal,
      }),
    );
    return models ? { ok: true, models } : { ok: false, message: UNREADABLE_MESSAGE };
  } catch {
    return {
      ok: false,
      message: timeout.aborted
        ? "llmman did not answer the search in time. Try again."
        : release
          ? UNREADABLE_MESSAGE
          : "Could not reach the llmman server. Check that it is running and that the llmman base URL is right.",
    };
  } finally {
    await release?.();
  }
}
