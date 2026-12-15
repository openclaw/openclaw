import { listAgentIds, resolveAgentDir } from "openclaw/plugin-sdk/agent-scope-runtime";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import type { OpenClawPluginApi } from "openclaw/plugin-sdk/plugin-entry";
import { isNonSecretApiKeyMarker } from "openclaw/plugin-sdk/provider-auth-markers";
import { resolveApiKeyForProvider } from "openclaw/plugin-sdk/provider-auth-runtime";
import { readProviderJsonResponse } from "openclaw/plugin-sdk/provider-http";
import { findNormalizedProviderKey } from "openclaw/plugin-sdk/provider-model-metadata";
import { normalizeAgentIdStrict } from "openclaw/plugin-sdk/routing";
import { fetchWithSsrFGuard } from "openclaw/plugin-sdk/ssrf-runtime";
import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import { LLMMAN_DEFAULT_BASE_URL } from "./defaults.js";

const LLMMAN_SEARCH_METHOD = "llmman.search";
const LLMMAN_SEARCH_CANCEL_METHOD = "llmman.search.cancel";
const LLMMAN_PROVIDER_ID = "llmman";
const LLMMAN_LOCAL_KEY_PLACEHOLDER = "llmman-local";
const ALWAYS_BLOCKED_HOSTNAMES = new Set(["metadata.google.internal"]);

const MAX_QUERY_LENGTH = 200;
const MAX_SEARCH_ID_LENGTH = 128;
const MAX_AGENT_ID_LENGTH = 128;
const MAX_LIMIT = 64;
const MAX_ROWS = 128;
const MAX_NAME_LENGTH = 512;
const MAX_UPDATED_LENGTH = 40;
const MAX_RESPONSE_BYTES = 512 * 1024;
const SEARCH_TIMEOUT_MS = 20_000;

type LlmmanSearchRow = {
  name: string;
  registry?: "docker" | "huggingface";
  pulls?: number;
  likes?: number;
  updated?: string;
  size?: number;
  fit?: number;
};

type LlmmanSearchFailureReason =
  | "unreachable"
  | "timeout"
  | "unsupported"
  | "keyRequired"
  | "keyRejected"
  | "registry"
  | "unreadable"
  | "cancelled"
  | "failed";

type LlmmanSearchReply =
  | { status: "ok"; models: LlmmanSearchRow[] }
  | { status: "failed"; reason: LlmmanSearchFailureReason; message: string };

const UNREADABLE_MESSAGE = "llmman sent a search reply OpenClaw could not read.";

function invalid(message: string) {
  return { code: "INVALID_REQUEST", message } as const;
}

function failed(reason: LlmmanSearchFailureReason, message: string): LlmmanSearchReply {
  return { status: "failed", reason, message };
}

function readProviderBaseUrl(provider: unknown): string | undefined {
  if (!isRecord(provider)) {
    return undefined;
  }
  for (const key of ["baseUrl", "baseURL"]) {
    const value = provider[key];
    if (Object.hasOwn(provider, key) && typeof value === "string" && value.trim()) {
      return value.trim();
    }
  }
  return undefined;
}

function resolveServerRoot(configuredBaseUrl: string): string {
  return configuredBaseUrl.replace(/\/+$/, "").replace(/\/v1$/i, "");
}

function buildBaseUrlSsrFPolicy(baseUrl: string) {
  const parsed = URL.parse(baseUrl.trim());
  if (
    !parsed ||
    (parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
    ALWAYS_BLOCKED_HOSTNAMES.has(parsed.hostname)
  ) {
    return undefined;
  }
  return { hostnameAllowlist: [parsed.hostname], allowPrivateNetwork: true };
}

function resolveAgentDirForSearch(config: OpenClawConfig, requested: unknown) {
  if (requested === undefined || requested === "") {
    return { ok: true, agentDir: undefined } as const;
  }
  const normalized =
    typeof requested === "string" && requested.length <= MAX_AGENT_ID_LENGTH
      ? normalizeAgentIdStrict(requested.trim())
      : undefined;
  if (!normalized?.ok || !listAgentIds(config).includes(normalized.value)) {
    return { ok: false } as const;
  }
  return { ok: true, agentDir: resolveAgentDir(config, normalized.value) } as const;
}

async function resolveLlmmanApiKey(
  config: OpenClawConfig,
  agentDir: string | undefined,
  signal: AbortSignal,
): Promise<string | undefined> {
  try {
    const resolved = await resolveApiKeyForProvider({
      provider: LLMMAN_PROVIDER_ID,
      cfg: config,
      ...(agentDir ? { agentDir } : {}),
      signal,
    });
    const apiKey = resolved.apiKey?.trim();
    return apiKey && apiKey !== LLMMAN_LOCAL_KEY_PLACEHOLDER && !isNonSecretApiKeyMarker(apiKey)
      ? apiKey
      : undefined;
  } catch {
    return undefined;
  }
}

function count(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? Math.min(Math.floor(value), Number.MAX_SAFE_INTEGER)
    : undefined;
}

function timestamp(value: unknown): string | undefined {
  return typeof value === "string" &&
    value.length > 0 &&
    value.length <= MAX_UPDATED_LENGTH &&
    !Number.isNaN(Date.parse(value))
    ? value
    : undefined;
}

function registryOf(name: string): LlmmanSearchRow["registry"] {
  if (name.startsWith("docker.io/")) {
    return "docker";
  }
  return name.startsWith("hf.co/") ? "huggingface" : undefined;
}

function normalizeRow(raw: unknown): LlmmanSearchRow | undefined {
  if (!isRecord(raw) || typeof raw.name !== "string") {
    return undefined;
  }
  const name = raw.name.trim();
  if (!name || name.length > MAX_NAME_LENGTH || /[\s\p{Cc}]/u.test(name)) {
    return undefined;
  }
  const registry = registryOf(name);
  const pulls = count(raw.pulls);
  const likes = count(raw.likes);
  const updated = timestamp(raw.updated);
  const size = count(raw.size);
  const fit = count(raw.fit);
  return {
    name,
    ...(registry ? { registry } : {}),
    ...(pulls !== undefined ? { pulls } : {}),
    ...(likes !== undefined ? { likes } : {}),
    ...(updated ? { updated } : {}),
    ...(size !== undefined ? { size } : {}),
    ...(fit !== undefined ? { fit } : {}),
  };
}

function normalizeLlmmanSearchRows(payload: unknown): LlmmanSearchRow[] | undefined {
  if (!isRecord(payload) || !Array.isArray(payload.models)) {
    return undefined;
  }
  const rows: LlmmanSearchRow[] = [];
  const seen = new Set<string>();
  for (const raw of payload.models) {
    const row = normalizeRow(raw);
    if (row && !seen.has(row.name)) {
      seen.add(row.name);
      rows.push(row);
      if (rows.length >= MAX_ROWS) {
        break;
      }
    }
  }
  return rows;
}

export function registerLlmmanSearchGatewayMethod(api: OpenClawPluginApi) {
  // One search per connection: a newer search or an explicit cancel aborts the older one.
  const active = new Map<string, { searchId: string | undefined; controller: AbortController }>();

  api.registerGatewayMethod(
    LLMMAN_SEARCH_METHOD,
    async ({ params, client, context, signal, respond }) => {
      if (
        !isRecord(params) ||
        Object.keys(params).some(
          (key) => key !== "query" && key !== "limit" && key !== "searchId" && key !== "agentId",
        )
      ) {
        respond(
          false,
          undefined,
          invalid("Send query and optionally limit, searchId and agentId."),
        );
        return undefined;
      }
      const searchId = typeof params.searchId === "string" ? params.searchId : undefined;
      if (
        params.searchId !== undefined &&
        (searchId === undefined ||
          !searchId ||
          searchId.length > MAX_SEARCH_ID_LENGTH ||
          /[\s\p{Cc}]/u.test(searchId))
      ) {
        respond(
          false,
          undefined,
          invalid(
            `searchId must be text of at most ${MAX_SEARCH_ID_LENGTH} characters without spaces.`,
          ),
        );
        return undefined;
      }
      const query = typeof params.query === "string" ? params.query.trim() : undefined;
      if (query === undefined || query.length > MAX_QUERY_LENGTH || /\p{Cc}/u.test(query)) {
        respond(
          false,
          undefined,
          invalid(
            `query must be text of at most ${MAX_QUERY_LENGTH} characters without control characters.`,
          ),
        );
        return undefined;
      }
      const limit = params.limit;
      if (
        limit !== undefined &&
        (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1 || limit > MAX_LIMIT)
      ) {
        respond(false, undefined, invalid(`limit must be a whole number from 1 to ${MAX_LIMIT}.`));
        return undefined;
      }

      const config = context.getRuntimeConfig();
      const agent = resolveAgentDirForSearch(config, params.agentId);
      if (!agent.ok) {
        respond(false, undefined, invalid("agentId must name a configured agent."));
        return undefined;
      }

      const providers = config.models?.providers;
      const configured = readProviderBaseUrl(
        providers?.[findNormalizedProviderKey(providers, "llmman") ?? "llmman"],
      );
      const baseUrl = resolveServerRoot(configured ?? LLMMAN_DEFAULT_BASE_URL);
      const search = new URLSearchParams();
      if (query) {
        search.set("q", query);
      }
      search.set("fit", "1");
      if (limit !== undefined) {
        search.set("limit", String(limit));
      }
      const path = query ? "/llmman/search" : "/llmman/search/popular";

      const connId = client?.connId;
      const controller = new AbortController();
      const entry = { searchId, controller };
      if (connId) {
        active.get(connId)?.controller.abort();
        active.set(connId, entry);
      }
      const timeout = AbortSignal.timeout(SEARCH_TIMEOUT_MS);
      const cancelSignal = AbortSignal.any(
        [controller.signal, signal, client?.connectionSignal].filter(
          (candidate) => candidate !== undefined,
        ),
      );
      const requestSignal = AbortSignal.any([timeout, cancelSignal]);
      const interrupted = (fallback: LlmmanSearchReply): LlmmanSearchReply => {
        if (cancelSignal.aborted) {
          return failed("cancelled", "The search was cancelled.");
        }
        if (timeout.aborted) {
          return failed("timeout", "llmman did not answer the search in time. Try again.");
        }
        return fallback;
      };
      try {
        const apiKey = await resolveLlmmanApiKey(config, agent.agentDir, requestSignal);
        return await searchLlmman({
          url: `${baseUrl}${path}?${search}`,
          baseUrl,
          apiKey,
          requestSignal,
          interrupted,
        });
      } finally {
        if (connId && active.get(connId) === entry) {
          active.delete(connId);
        }
      }
    },
    { scope: "operator.admin" },
  );

  api.registerGatewayMethod(
    LLMMAN_SEARCH_CANCEL_METHOD,
    ({ params, client }) => {
      const searchId =
        isRecord(params) && typeof params.searchId === "string" ? params.searchId : "";
      const entry = client?.connId ? active.get(client.connId) : undefined;
      if (!entry || !searchId || entry.searchId !== searchId) {
        return { cancelled: false };
      }
      entry.controller.abort();
      return { cancelled: true };
    },
    { scope: "operator.admin" },
  );
}

async function searchLlmman(params: {
  url: string;
  baseUrl: string;
  apiKey: string | undefined;
  requestSignal: AbortSignal;
  interrupted: (fallback: LlmmanSearchReply) => LlmmanSearchReply;
}): Promise<LlmmanSearchReply> {
  const { baseUrl, apiKey, requestSignal, interrupted } = params;
  let guarded: Awaited<ReturnType<typeof fetchWithSsrFGuard>>;
  try {
    guarded = await fetchWithSsrFGuard({
      url: params.url,
      init: {
        headers: {
          Accept: "application/json",
          ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
        },
      },
      signal: requestSignal,
      policy: buildBaseUrlSsrFPolicy(baseUrl),
      auditContext: "llmman-search.gateway",
    });
  } catch {
    return interrupted(
      failed(
        "unreachable",
        "Could not reach the llmman server. Check that it is running and that the llmman base URL is right.",
      ),
    );
  }
  const { response, release } = guarded;
  try {
    if (!response.ok) {
      void response.body?.cancel().catch(() => undefined);
      return failureForStatus(response.status, apiKey !== undefined);
    }
    const rows = normalizeLlmmanSearchRows(
      await readProviderJsonResponse<unknown>(response, "llmman search", {
        maxBytes: MAX_RESPONSE_BYTES,
      }),
    );
    return rows
      ? ({ status: "ok", models: rows } satisfies LlmmanSearchReply)
      : failed("unreadable", UNREADABLE_MESSAGE);
  } catch {
    return interrupted(failed("unreadable", UNREADABLE_MESSAGE));
  } finally {
    await release();
  }
}

function failureForStatus(status: number, keySent: boolean): LlmmanSearchReply {
  if (status === 401 || status === 403) {
    return keySent
      ? failed(
          "keyRejected",
          "llmman rejected the configured API key. Check models.providers.llmman.apiKey.",
        )
      : failed(
          "keyRequired",
          "llmman requires an API key. Set models.providers.llmman.apiKey, or search with the llmman CLI.",
        );
  }
  if (status === 404) {
    return failed(
      "unsupported",
      "This llmman server cannot search models. Update llmman to a release that includes /llmman/search.",
    );
  }
  if (status === 502) {
    return failed(
      "registry",
      "llmman could not reach the model registries (Docker Hub and Hugging Face). Try again shortly.",
    );
  }
  return failed("failed", `llmman could not search models (HTTP ${status}).`);
}
