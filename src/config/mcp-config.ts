import { isDeepStrictEqual } from "node:util";
import { expectDefined, stableStringify } from "@openclaw/normalization-core";
import { isRecord } from "../utils.js";
import { readSourceConfigSnapshot, readSourceConfigSnapshotForWrite } from "./io.js";
import { canonicalizeConfiguredMcpServer } from "./mcp-config-normalize.js";
import { replaceConfigFile } from "./mutate.js";
import { redactSensitiveArgv } from "./redact-argv.js";
import { REDACTED_SENTINEL, redactConfigObject, restoreRedactedValues } from "./redact-snapshot.js";
import { hasManagedRuntimeConfigWriteOwner } from "./runtime-snapshot.js";
import { buildConfigSchemaCore } from "./schema.js";
import type { McpServerToolFilterConfig } from "./types.mcp.js";
import type { OpenClawConfig } from "./types.openclaw.js";
import { validateConfigObjectWithPlugins } from "./validation.js";

type ConfigMcpServers = Record<string, Record<string, unknown>>;

type McpArgvRestoreResult =
  | { ok: true; server: Record<string, unknown> }
  | { ok: false; error: string };

type ConfigMcpSuccess = {
  path: string;
  config: OpenClawConfig;
  mcpServers: ConfigMcpServers;
};
type ConfigMcpReadSuccess = ConfigMcpSuccess &
  Pick<
    Awaited<ReturnType<typeof readSourceConfigSnapshot>>,
    "authoredConfig" | "runtimeConfig" | "sourceConfigBeforeMigrations"
  >;
type ConfigMcpFailure = { ok: false; path: string; error: string };
type ConfigMcpReadResult =
  | (ConfigMcpReadSuccess & { ok: true; baseHash?: string })
  | ConfigMcpFailure;
type ConfigMcpWriteResult =
  | (ConfigMcpSuccess & { ok: true; removed?: boolean; updated?: boolean })
  | ConfigMcpFailure;

type McpConfigMutation = {
  name: string;
  previous?: Record<string, unknown>;
  next?: Record<string, unknown>;
};
type McpConfigMutationHook = (mutation: McpConfigMutation) => Promise<void>;
type McpConfigWriteAuthority = {
  assertCurrent?: () => void;
  assertCurrentAsync?: () => Promise<void>;
  commit?: (change: { previous: OpenClawConfig; next: OpenClawConfig }) => Promise<unknown>;
};

function normalizeToolSelectionList(value: readonly string[] | undefined): string[] | undefined {
  if (!value) {
    return undefined;
  }
  const normalized = Array.from(
    new Set(value.map((entry) => entry.trim()).filter((entry) => entry.length > 0)),
  ).toSorted((a, b) => a.localeCompare(b));
  return normalized.length > 0 ? normalized : undefined;
}

function restoreMcpServerArgvSentinels(params: {
  incoming: Record<string, unknown>;
  original: Record<string, unknown> | undefined;
}): McpArgvRestoreResult {
  const incomingArgs = params.incoming.args;
  if (!Array.isArray(incomingArgs)) {
    return { ok: true, server: params.incoming };
  }
  const hasSentinel = incomingArgs.some(
    (arg) => typeof arg === "string" && arg.includes(REDACTED_SENTINEL),
  );
  if (!hasSentinel) {
    return { ok: true, server: params.incoming };
  }

  const originalArgs = params.original?.args;
  if (
    !Array.isArray(originalArgs) ||
    !originalArgs.every((arg) => typeof arg === "string") ||
    incomingArgs.length !== originalArgs.length
  ) {
    return {
      ok: false,
      error: `Cannot restore MCP args containing "${REDACTED_SENTINEL}" without the same original argv shape.`,
    };
  }

  const displayedArgs = redactSensitiveArgv(originalArgs, REDACTED_SENTINEL);
  if (incomingArgs.some((arg, index) => arg !== displayedArgs[index])) {
    return {
      ok: false,
      error: `Cannot restore MCP args containing "${REDACTED_SENTINEL}" after argv changed. Replace every redacted value explicitly before editing args.`,
    };
  }
  return {
    ok: true,
    server: {
      ...params.incoming,
      args: originalArgs,
    },
  };
}

function resolveConfiguredMcpServers(
  snapshot: Awaited<ReturnType<typeof readSourceConfigSnapshot>>,
): ConfigMcpReadResult {
  if (!snapshot.valid) {
    return {
      ok: false,
      path: snapshot.path,
      error: "Config file is invalid; fix it before using MCP config commands.",
    };
  }
  const sourceConfig = snapshot.sourceConfig;
  return {
    ok: true,
    path: snapshot.path,
    config: structuredClone(sourceConfig),
    mcpServers: sourceConfig.mcp?.servers ?? {},
    authoredConfig: snapshot.authoredConfig,
    runtimeConfig: snapshot.runtimeConfig,
    sourceConfigBeforeMigrations: snapshot.sourceConfigBeforeMigrations,
    baseHash: snapshot.hash,
  };
}

function redactMcpServerArgsForDisplay(server: unknown): unknown {
  if (!isRecord(server)) {
    return server;
  }
  if (!Array.isArray(server.args) || !server.args.every((arg) => typeof arg === "string")) {
    return server;
  }
  return {
    ...server,
    args: redactSensitiveArgv(server.args, REDACTED_SENTINEL),
  };
}

export function redactMcpServersForDisplay(
  servers: Record<string, unknown>,
): Record<string, unknown> {
  const argvRedacted = Object.fromEntries(
    Object.entries(servers).map(([name, server]) => [name, redactMcpServerArgsForDisplay(server)]),
  );
  const redactedRoot = redactConfigObject(
    { mcp: { servers: argvRedacted } },
    buildConfigSchemaCore().uiHints,
  );
  return redactedRoot.mcp.servers;
}

export async function listConfiguredMcpServers(options?: {
  observe?: boolean;
}): Promise<ConfigMcpReadResult> {
  return resolveConfiguredMcpServers(await readSourceConfigSnapshot(options));
}

type McpServerMutationRequest =
  | ({ kind: "set"; server: Record<string, unknown> } & Omit<
      Parameters<typeof setConfiguredMcpServer>[0],
      "server"
    >)
  | ({ kind: "unset" } & Parameters<typeof unsetConfiguredMcpServer>[0])
  | ({ kind: "update"; errorLabel: string } & Parameters<typeof updateConfiguredMcpServer>[0]);

async function mutateConfiguredMcpServer(
  params: McpServerMutationRequest,
  onCommitted?: McpConfigMutationHook,
): Promise<ConfigMcpWriteResult> {
  const name = params.name.trim();
  if (!name) {
    return { ok: false, path: "", error: "MCP server name is required." };
  }
  const { snapshot, writeOptions } = await readSourceConfigSnapshotForWrite();
  const loaded = resolveConfiguredMcpServers(snapshot);
  if (!loaded.ok) {
    return loaded;
  }
  const exists = Object.hasOwn(loaded.mcpServers, name);
  const successKey = params.kind === "unset" ? "removed" : "updated";
  if (params.kind !== "set" && !exists) {
    const { baseHash: _baseHash, ...unchanged } = loaded;
    return { ...unchanged, [successKey]: false };
  }
  if (params.kind === "set" && params.createOnly && exists) {
    return {
      ok: false,
      path: loaded.path,
      error: `MCP server ${JSON.stringify(name)} already exists.`,
    };
  }
  const existingServer = loaded.mcpServers[name];
  if (
    params.kind !== "update" &&
    params.expectedServer &&
    ((params.kind === "set" && (!exists || !existingServer)) ||
      (existingServer &&
        stableStringify(canonicalizeConfiguredMcpServer(existingServer)) !==
          stableStringify(canonicalizeConfiguredMcpServer(params.expectedServer))))
  ) {
    return {
      ok: false,
      path: loaded.path,
      error: `MCP server ${JSON.stringify(name)} changed and was not ${successKey}.`,
    };
  }

  const next = loaded.config;
  const servers: ConfigMcpServers = next.mcp?.servers ?? {};
  if (params.kind === "set") {
    const argvRestored = restoreMcpServerArgvSentinels({
      incoming: params.server,
      original: existingServer,
    });
    if (!argvRestored.ok) {
      return { ok: false, path: loaded.path, error: argvRestored.error };
    }
    const restored = restoreRedactedValues(
      { mcp: { servers: { [name]: argvRestored.server } } },
      { mcp: { servers: loaded.mcpServers } },
      buildConfigSchemaCore().uiHints,
    );
    if (!restored.ok) {
      return {
        ok: false,
        path: loaded.path,
        error:
          restored.humanReadableMessage ??
          "MCP server config contains an unrestorable redacted value.",
      };
    }
    const restoredServer = (restored.result as { mcp?: { servers?: Record<string, unknown> } }).mcp
      ?.servers?.[name];
    if (!isRecord(restoredServer)) {
      return { ok: false, path: loaded.path, error: "MCP server config must be a JSON object." };
    }
    servers[name] = canonicalizeConfiguredMcpServer(restoredServer);
  } else if (params.kind === "unset") {
    delete servers[name];
  } else {
    servers[name] = params.update({ ...servers[name] });
  }
  const traceTargets = next.mcp?.traceContextTargets;
  if (traceTargets?.[name] === "stdio") {
    const replacement = servers[name];
    if (
      !exists ||
      !replacement ||
      ["command", "args", "cwd", "workingDirectory", "env"].some(
        (key) => !isDeepStrictEqual(existingServer?.[key], replacement[key]),
      )
    ) {
      delete traceTargets[name];
      if (Object.keys(traceTargets).length === 0 && next.mcp) {
        delete next.mcp.traceContextTargets;
      }
    }
  }
  const errorLabel = params.kind === "update" ? params.errorLabel : params.kind;
  const success = params.kind === "set" ? undefined : { [successKey]: true };
  const { assertCurrent, assertCurrentAsync } = params;
  if (Object.keys(servers).length > 0) {
    next.mcp = { ...next.mcp, servers };
  } else if (next.mcp) {
    delete next.mcp.servers;
    if (Object.keys(next.mcp).length === 0) {
      delete next.mcp;
    }
  }

  const validated = validateConfigObjectWithPlugins(next, {
    semanticValidation: "strict",
    mcpTransportBaseline: snapshot.sourceConfig,
  });
  if (!validated.ok) {
    const issue = expectDefined(validated.issues[0], "issues entry at 0");
    return {
      ok: false,
      path: loaded.path,
      error: `Config invalid after MCP ${errorLabel} (${issue.path}: ${issue.message}).`,
    };
  }
  let committedConfig: OpenClawConfig;
  if (params.commit) {
    await params.commit({ previous: snapshot.sourceConfig, next });
    committedConfig = next;
  } else {
    const committed = await replaceConfigFile({
      sourceConfig: next,
      baseHash: loaded.baseHash,
      writeOptions: {
        ...writeOptions,
        assertCurrent: () => {
          writeOptions.assertCurrent?.();
          assertCurrent?.();
        },
        beforeCommit: async () => {
          await writeOptions.beforeCommit?.();
          await assertCurrentAsync?.();
        },
      },
    });
    committedConfig = committed.nextConfig;
  }
  if (onCommitted && !params.commit && !hasManagedRuntimeConfigWriteOwner(loaded.path)) {
    const previous = loaded.mcpServers[name];
    const nextServer = servers[name];
    await onCommitted({
      name,
      ...(previous ? { previous } : {}),
      ...(nextServer ? { next: nextServer } : {}),
    });
  }
  return {
    ok: true,
    path: loaded.path,
    config: committedConfig,
    mcpServers: servers,
    ...success,
  };
}

async function updateConfiguredMcpServerTools(
  params: McpConfigWriteAuthority & {
    name: string;
    tools: McpServerToolFilterConfig | null;
    replace?: boolean;
    skipLifecycleLease?: boolean;
  },
  onCommitted?: McpConfigMutationHook,
): Promise<ConfigMcpWriteResult> {
  return mutateConfiguredMcpServer(
    {
      kind: "update",
      name: params.name,
      assertCurrent: params.assertCurrent,
      assertCurrentAsync: params.assertCurrentAsync,
      commit: params.commit,
      errorLabel: "tool selection update",
      update: (server) => {
        if (params.tools === null) {
          delete server.toolFilter;
        } else {
          const include = normalizeToolSelectionList(params.tools.include);
          const exclude = normalizeToolSelectionList(params.tools.exclude);
          if (include || exclude) {
            server.toolFilter = {
              ...(!params.replace && isRecord(server.toolFilter) ? server.toolFilter : {}),
              ...(include ? { include } : {}),
              ...(exclude ? { exclude } : {}),
            };
          } else {
            delete server.toolFilter;
          }
        }
        return server;
      },
    },
    onCommitted,
  );
}

async function updateConfiguredMcpServer(
  params: McpConfigWriteAuthority & {
    name: string;
    update: (server: Record<string, unknown>) => Record<string, unknown>;
    skipLifecycleLease?: boolean;
  },
  onCommitted?: McpConfigMutationHook,
): Promise<ConfigMcpWriteResult> {
  return mutateConfiguredMcpServer(
    {
      kind: "update",
      name: params.name,
      assertCurrent: params.assertCurrent,
      assertCurrentAsync: params.assertCurrentAsync,
      commit: params.commit,
      errorLabel: "configure",
      update: (server) => canonicalizeConfiguredMcpServer(params.update(server)),
    },
    onCommitted,
  );
}

async function setConfiguredMcpServer(
  params: McpConfigWriteAuthority & {
    name: string;
    server: unknown;
    createOnly?: boolean;
    skipLifecycleLease?: boolean;
    expectedServer?: Record<string, unknown>;
  },
  onCommitted?: McpConfigMutationHook,
): Promise<ConfigMcpWriteResult> {
  const name = params.name.trim();
  if (!name) {
    return { ok: false, path: "", error: "MCP server name is required." };
  }
  if (!isRecord(params.server)) {
    return { ok: false, path: "", error: "MCP server config must be a JSON object." };
  }
  return mutateConfiguredMcpServer({ ...params, kind: "set", server: params.server }, onCommitted);
}

async function unsetConfiguredMcpServer(
  params: McpConfigWriteAuthority & {
    name: string;
    expectedServer?: Record<string, unknown>;
  },
  onCommitted?: McpConfigMutationHook,
): Promise<ConfigMcpWriteResult> {
  return mutateConfiguredMcpServer({ ...params, kind: "unset" }, onCommitted);
}

export const mcpConfigInternal = {
  set: setConfiguredMcpServer,
  unset: unsetConfiguredMcpServer,
  update: updateConfiguredMcpServer,
  updateTools: updateConfiguredMcpServerTools,
};
