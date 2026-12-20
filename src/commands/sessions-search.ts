/**
 * Gateway-backed transcript search command.
 *
 * Thin renderer over the `sessions.search` Gateway method: indexing, ranking and
 * the result shape stay server-side so the Control UI, the `sessions_search`
 * agent tool and this command cannot drift apart.
 */
import { sanitizeTerminalText } from "../../packages/terminal-core/src/safe-text.js";
import { colorize, isRich, theme } from "../../packages/terminal-core/src/theme.js";
import { callGatewayFromCliWithTransport } from "../cli/gateway-rpc.js";
import { formatTimeAgo } from "../infra/format-time/format-relative.js";
import { type RuntimeEnv, writeRuntimeJson } from "../runtime.js";

/** Mirrors the Gateway schema ceiling so the CLI cannot ask for more than the method allows. */
export const SESSION_SEARCH_MAX_LIMIT = 25;
export const SESSION_SEARCH_DEFAULT_LIMIT = 10;
/** `sessionKeys` accepts up to 200 entries in the Gateway schema. */
export const SESSION_SEARCH_MAX_SESSION_KEYS = 200;

export type SessionsSearchCliOptions = {
  query?: string;
  agent?: string;
  session?: string[];
  limit?: string | number;
  json?: boolean;
  url?: string;
  token?: string;
  password?: string;
  timeout?: string | number;
};

export type SessionsSearchCliParams = {
  query: string;
  agentId?: string;
  sessionKeys?: string[];
  limit: number;
};

export type SessionsSearchHit = {
  sessionKey: string;
  sessionId: string;
  messageId: string;
  role: "user" | "assistant";
  timestamp: number;
  snippet: string;
  score: number;
};

export type SessionsSearchResult = {
  results: SessionsSearchHit[];
  indexing?: boolean;
  truncated?: boolean;
};

type SessionsSearchRpcOptions = Parameters<typeof callGatewayFromCliWithTransport>[1];

function parseLimit(raw: string | number | undefined): number {
  if (raw === undefined || raw === "") {
    return SESSION_SEARCH_DEFAULT_LIMIT;
  }
  const value = typeof raw === "number" ? raw : Number.parseInt(raw.trim(), 10);
  if (!Number.isFinite(value) || !Number.isInteger(value) || value < 1) {
    throw new Error(`--limit must be a positive integer (1-${SESSION_SEARCH_MAX_LIMIT})`);
  }
  return Math.min(value, SESSION_SEARCH_MAX_LIMIT);
}

function normalizeSessionKeys(raw: string[] | undefined): string[] | undefined {
  if (!raw || raw.length === 0) {
    return undefined;
  }
  const keys = raw
    .flatMap((entry) => entry.split(","))
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
  if (keys.length === 0) {
    return undefined;
  }
  if (keys.length > SESSION_SEARCH_MAX_SESSION_KEYS) {
    throw new Error(`--session accepts at most ${SESSION_SEARCH_MAX_SESSION_KEYS} keys`);
  }
  return keys;
}

/** Validate CLI flags into the exact `sessions.search` payload shape. */
export function resolveSessionsSearchParams(
  opts: SessionsSearchCliOptions,
): SessionsSearchCliParams {
  const query = (opts.query ?? "").trim();
  if (!query) {
    throw new Error('A search query is required: openclaw sessions search "<query>"');
  }
  const agentId = opts.agent?.trim();
  if (opts.agent !== undefined && !agentId) {
    throw new Error("--agent must not be blank");
  }
  const sessionKeys = normalizeSessionKeys(opts.session);
  return {
    query,
    ...(agentId ? { agentId } : {}),
    ...(sessionKeys ? { sessionKeys } : {}),
    limit: parseLimit(opts.limit),
  };
}

function compactLine(text: string): string {
  return sanitizeTerminalText(text.replace(/\s+/gu, " ").trim());
}

/**
 * Render hits as terminal lines. Returns lines rather than printing so tests can
 * assert on exact output without capturing stdout.
 */
export function formatSessionsSearchOutput(
  result: SessionsSearchResult,
  opts: { query: string; now?: number },
): string[] {
  const now = opts.now ?? Date.now();
  const rich = isRich();
  const hits = result.results ?? [];
  const lines: string[] = [];
  if (hits.length === 0) {
    lines.push(theme.muted(`No transcript matches for "${compactLine(opts.query)}".`));
  } else {
    const countLabel = hits.length === 1 ? "1 match" : `${hits.length} matches`;
    const truncated = result.truncated ? ", truncated" : "";
    lines.push(`Transcript matches for "${compactLine(opts.query)}" (${countLabel}${truncated}):`);
    for (const hit of hits) {
      const age = formatTimeAgo(now - hit.timestamp, { fallback: "" });
      const roleColor = hit.role === "assistant" ? theme.info : theme.success;
      const head = [
        theme.muted(age || "unknown time"),
        colorize(rich, roleColor, hit.role),
        theme.muted(hit.sessionKey),
      ]
        .filter((part) => part.length > 0)
        .join("  ");
      lines.push(`  ${head}`);
      lines.push(`    ${compactLine(hit.snippet)}`);
    }
  }
  return lines;
}

/**
 * One-line stderr notice for a partially-indexed transcript store.
 *
 * Kept out of the stdout render so `--json`-less pipelines stay byte-stable and
 * an empty match list is not silently mistaken for "the text never appeared".
 */
export function sessionsSearchIndexingNotice(result: SessionsSearchResult): string | undefined {
  return result.indexing
    ? "Transcript indexing is in progress; results may be incomplete. Re-run shortly."
    : undefined;
}

/** Run `openclaw sessions search` against the Gateway. */
export async function sessionsSearchCommand(
  opts: SessionsSearchCliOptions,
  runtime: RuntimeEnv,
): Promise<void> {
  const params = resolveSessionsSearchParams(opts);
  const rpcOptions: SessionsSearchRpcOptions = {
    url: opts.url,
    token: opts.token,
    password: opts.password,
    timeout: opts.timeout === undefined ? undefined : String(opts.timeout),
    json: opts.json,
  };
  const result = await callGatewayFromCliWithTransport<SessionsSearchResult>(
    "sessions.search",
    rpcOptions,
    params,
  );
  if (opts.json) {
    writeRuntimeJson(runtime, result);
    return;
  }
  const output = result ?? { results: [] };
  for (const line of formatSessionsSearchOutput(output, {
    query: params.query,
  })) {
    runtime.log(line);
  }
  const notice = sessionsSearchIndexingNotice(output);
  if (notice) {
    runtime.error(notice);
  }
}
