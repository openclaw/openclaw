import type { Command } from "commander";
import { getAsyncWorkSignal } from "openclaw/plugin-sdk/concurrency-runtime";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import {
  addGatewayClientOptions,
  callGatewayFromCli,
  type GatewayRpcOpts,
} from "openclaw/plugin-sdk/gateway-runtime";
import { resolveTimeoutMs } from "openclaw/plugin-sdk/number-runtime";
import { normalizeAgentId } from "openclaw/plugin-sdk/routing";
import type {
  SessionCatalogHost as CodexSessionCatalogHost,
  SessionCatalogSession as CodexSessionCatalogSession,
  SessionsCatalogListParams,
} from "openclaw/plugin-sdk/session-catalog";
import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import { shellEscape, truncateWithMarker } from "openclaw/plugin-sdk/string-normalization-runtime";
import { sanitizeTerminalText } from "openclaw/plugin-sdk/text-chunking";
import {
  CODEX_LOCAL_SESSION_HOST_ID,
  CODEX_SESSION_CATALOG_MAX_PAGE_LIMIT,
} from "./session-catalog-parsing.js";

type CodexGatewayOptions = GatewayRpcOpts & {
  agent?: string;
  json?: boolean;
};

type CodexSessionsCliOptions = CodexGatewayOptions & {
  search?: string;
  host?: string;
  limit?: string;
  cursor?: string;
};

type CodexArchiveCliOptions = CodexGatewayOptions & {
  host?: string;
  confirmNoOtherRunner?: boolean;
};

const CODEX_SESSION_CATALOG_CLI_TIMEOUT_MS = 75_000;

function requestedAgentId(options: CodexGatewayOptions): string | undefined {
  const agentId = options.agent?.trim();
  return agentId ? normalizeAgentId(agentId) : undefined;
}

function writeLine(value = ""): void {
  process.stdout.write(`${value}\n`);
}

function writeJson(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

function gatewayOptions(options: CodexGatewayOptions): GatewayRpcOpts {
  return {
    ...(options.url ? { url: options.url } : {}),
    ...(options.token ? { token: options.token } : {}),
    ...(options.timeout !== undefined ? { timeout: options.timeout } : {}),
    json: options.json === true,
  };
}

function parsePageLimit(value: string | undefined): number | undefined {
  if (value === undefined) {
    return undefined;
  }
  const trimmed = value.trim();
  const parsed = Number(trimmed);
  if (
    !/^\d+$/.test(trimmed) ||
    !Number.isSafeInteger(parsed) ||
    parsed < 1 ||
    parsed > CODEX_SESSION_CATALOG_MAX_PAGE_LIMIT
  ) {
    throw new Error(
      `--limit must be an integer between 1 and ${CODEX_SESSION_CATALOG_MAX_PAGE_LIMIT}`,
    );
  }
  return parsed;
}

function formatTimestamp(session: CodexSessionCatalogSession): string {
  const value = session.recencyAt ?? session.updatedAt ?? session.createdAt;
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return "-";
  }
  const date = new Date(Math.abs(value) < 1_000_000_000_000 ? value * 1000 : value);
  return Number.isNaN(date.getTime())
    ? "-"
    : `${date.toISOString().replace("T", " ").slice(0, 16)}Z`;
}

function singleLineTerminalText(value: string): string {
  return sanitizeTerminalText(value).replace(/\s+/g, " ").trim();
}

function truncate(value: string, maxLength: number): string {
  return truncateWithMarker(value, maxLength, { marker: "…", reserve: 1, trimEnd: false });
}

function sessionTitle(session: CodexSessionCatalogSession): string {
  const name = typeof session.name === "string" ? singleLineTerminalText(session.name) : "";
  return truncate(name || singleLineTerminalText(session.threadId) || "(untitled)", 72);
}

function sessionStatus(session: CodexSessionCatalogSession): string {
  return session.status === "notLoaded"
    ? "stored / activity unknown"
    : singleLineTerminalText(session.status) || "unknown";
}

function quoteShellArgument(value: string): string {
  return shellEscape(singleLineTerminalText(value));
}

function formatHostIdentity(host: CodexSessionCatalogHost): string {
  const identifiers = [host.kind, singleLineTerminalText(host.hostId)];
  if (host.nodeId && host.nodeId !== host.hostId) {
    identifiers.push(singleLineTerminalText(host.nodeId));
  }
  return identifiers.join(" · ");
}

function writeHost(host: CodexSessionCatalogHost): void {
  const connection = host.connected ? "connected" : "offline";
  const count = `${host.sessions.length} session${host.sessions.length === 1 ? "" : "s"}`;
  writeLine(
    `${singleLineTerminalText(host.label)} (${formatHostIdentity(host)}) — ${connection} — ${count}`,
  );
  if (host.error) {
    writeLine(
      `  Error [${singleLineTerminalText(host.error.code)}]: ${singleLineTerminalText(host.error.message)}`,
    );
  }
  if (host.sessions.length === 0 && !host.error) {
    writeLine("  No sessions.");
  }
  for (const session of host.sessions) {
    writeLine(
      `  ${formatTimestamp(session)}  ${sessionStatus(session)}  ${singleLineTerminalText(session.threadId)}  ${sessionTitle(session)}`,
    );
    const details = [
      session.cwd ? singleLineTerminalText(session.cwd) : undefined,
      session.gitBranch ? `branch ${singleLineTerminalText(session.gitBranch)}` : undefined,
      session.source ? `source ${singleLineTerminalText(session.source)}` : undefined,
      session.modelProvider
        ? `provider ${singleLineTerminalText(session.modelProvider)}`
        : undefined,
    ].filter((entry): entry is string => Boolean(entry));
    if (details.length > 0) {
      writeLine(`    ${details.join(" · ")}`);
    }
  }
  if (host.nextCursor) {
    writeLine(
      `  More sessions: repeat the same filters with --host ${quoteShellArgument(host.hostId)} --cursor ${quoteShellArgument(host.nextCursor)}`,
    );
  }
}

async function listCodexSessions(options: CodexSessionsCliOptions): Promise<void> {
  const agentId = requestedAgentId(options);
  const host = options.host?.trim() || undefined;
  const cursor = options.cursor?.trim() || undefined;
  if (cursor && !host) {
    throw new Error("--cursor requires --host so the cursor is routed to one Codex host");
  }
  const search = options.search?.trim() || undefined;
  const limitPerHost = parsePageLimit(options.limit);
  const params: SessionsCatalogListParams = {
    catalogId: "codex",
    ...(agentId ? { agentId } : {}),
    ...(search ? { search } : {}),
    ...(limitPerHost !== undefined ? { limitPerHost } : {}),
    ...(host ? { hostIds: [host] } : {}),
    ...(cursor && host ? { cursors: { [host]: cursor } } : {}),
  };
  const signal = getAsyncWorkSignal();
  const raw = await callGatewayFromCli("sessions.catalog.list", gatewayOptions(options), params, {
    mode: "cli",
    scopes: ["operator.write"],
    signal,
  }).catch((error: unknown) => {
    if (!signal?.aborted) {
      throw error;
    }
  });
  if (signal?.aborted) {
    return;
  }
  if (!isRecord(raw) || !Array.isArray(raw.catalogs)) {
    throw new Error("Codex session catalog returned an invalid result");
  }
  const catalog = raw.catalogs.find(
    (candidate) =>
      isRecord(candidate) && candidate.id === "codex" && Array.isArray(candidate.hosts),
  );
  if (!isRecord(catalog)) {
    throw new Error("Codex session catalog is unavailable on this Gateway");
  }
  const hosts = catalog.hosts as CodexSessionCatalogHost[];
  const result = { hosts: host ? hosts.filter((entry) => entry.hostId === host) : hosts };
  if (options.json) {
    writeJson(result);
    return;
  }
  if (result.hosts.length === 0) {
    writeLine(
      host
        ? `No Codex session host matched "${singleLineTerminalText(host)}".`
        : "No Codex session hosts found.",
    );
    return;
  }
  result.hosts.forEach((catalogHost, index) => {
    if (index > 0) {
      writeLine();
    }
    writeHost(catalogHost);
  });
}

async function runCodexSessionAction(
  action: "continue" | "archive",
  threadIdValue: string,
  options: CodexArchiveCliOptions,
): Promise<void> {
  const threadId = threadIdValue.trim();
  if (!threadId) {
    throw new Error("Codex thread id must not be empty");
  }
  const agentId = requestedAgentId(options);
  const hostId = options.host?.trim() || CODEX_LOCAL_SESSION_HOST_ID;
  if (action === "archive" && options.confirmNoOtherRunner !== true) {
    throw new Error(
      "--confirm-no-other-runner is required because Codex client and runner activity is process-local",
    );
  }
  const raw = await callGatewayFromCli(
    `sessions.catalog.${action}`,
    gatewayOptions(options),
    {
      catalogId: "codex",
      hostId,
      threadId,
      ...(agentId ? { agentId } : {}),
      ...(action === "archive" ? { confirmNoOtherRunner: true } : {}),
    },
    { mode: "cli", scopes: ["operator.write"] },
  );
  let result: { sessionKey: string } | { ok: true };
  if (action === "continue") {
    if (!isRecord(raw) || typeof raw.sessionKey !== "string" || !raw.sessionKey.trim()) {
      throw new Error("Codex session continue returned an invalid session key");
    }
    result = { sessionKey: raw.sessionKey };
  } else if (!isRecord(raw) || raw.ok !== true) {
    throw new Error("Codex session archive returned an invalid result");
  } else {
    result = { ok: true };
  }
  if (options.json) {
    writeJson(result);
    return;
  }
  writeLine(
    "sessionKey" in result
      ? `OpenClaw session: ${singleLineTerminalText(result.sessionKey)}`
      : `Archived Codex thread ${singleLineTerminalText(threadId)}.`,
  );
}

export function registerCodexSessionCli(program: Command, config?: OpenClawConfig): void {
  const codex = program
    .command("codex")
    .description("Inspect and branch from Codex sessions through the Gateway");

  addGatewayClientOptions(
    codex
      .command("sessions")
      .description("List non-archived Codex app-server sessions across connected hosts")
      .option("--agent <id>", "Agent id that owns the Codex sessions")
      .option("--search <text>", "Search session titles (case-insensitive)")
      .option("--host <id>", "Filter by stable host id")
      .option("--limit <count>", "Maximum sessions returned per host")
      .option("--cursor <cursor>", "Continue one host page (requires --host)")
      .option("--json", "Print the structured catalog response", false),
    { timeoutMs: CODEX_SESSION_CATALOG_CLI_TIMEOUT_MS },
  ).action((options: CodexSessionsCliOptions, command: Command) =>
    listCodexSessions(
      command.getOptionValueSource("timeout") === "default"
        ? {
            ...options,
            timeout: String(
              resolveTimeoutMs(
                "plugin.codex.catalog.cli-list",
                CODEX_SESSION_CATALOG_CLI_TIMEOUT_MS,
                config,
              ),
            ),
          }
        : options,
    ),
  );

  for (const [action, description] of [
    ["continue", "Continue a Gateway-local Codex thread as an OpenClaw branch"],
    ["archive", "Archive a stored or idle Gateway-local Codex thread"],
  ] as const) {
    const command = codex
      .command(`${action} <thread-id>`)
      .description(description)
      .option("--agent <id>", "Agent id that owns the Codex session")
      .option("--host <id>", "Stable local host id from codex sessions");
    if (action === "archive") {
      command.option(
        "--confirm-no-other-runner",
        "Confirm no other Codex client or OpenClaw runner is using this thread",
        false,
      );
    }
    addGatewayClientOptions(
      command.option("--json", "Print the structured response", false),
    ).action((threadId: string, options: CodexArchiveCliOptions) =>
      runCodexSessionAction(action, threadId, options),
    );
  }
}
