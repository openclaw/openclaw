import crypto from "node:crypto";
import {
  AgentHarnessPreflightError,
  toolPolicy,
  type EmbeddedRunAttemptParams,
} from "openclaw/plugin-sdk/agent-harness-runtime";
import {
  createExactToolMatcher,
  type ToolGrantOptions,
} from "openclaw/plugin-sdk/agent-harness-tool-runtime";
import {
  asOptionalRecord,
  normalizeOptionalString,
} from "openclaw/plugin-sdk/string-coerce-runtime";
import type { CodexAppInventorySnapshot } from "./app-inventory-cache.js";
import { readCodexAppRuntimeTools, type CodexAppRuntimeTool } from "./app-runtime-tools.js";
import { isCodexAppServerRequestTimeoutError, type CodexAppServerClient } from "./client.js";
import { fingerprintCodexPolicy } from "./config-policy-json.js";
import type { CodexPluginDestructiveApprovalMode } from "./config.js";
import { buildCodexAppApprovalOverrides } from "./plugin-app-approval-overrides.js";
import { buildCodexAppReadOnlyTools } from "./plugin-app-read-only.js";
import {
  createCodexAppInventoryRequest,
  toCodexPluginOwnedAccountApp,
  type CodexPluginRuntimeRequest,
} from "./plugin-inventory.js";
import {
  buildCodexPluginAppsConfigPatchFromPolicyContext,
  buildPluginAppPolicyContext,
  disableUnlistedCodexApps,
  type CodexPluginThreadConfig,
} from "./plugin-thread-config.js";
import { isJsonObject, type v2 } from "./protocol.js";
import type { CodexAttemptConnection } from "./run-attempt-connection.js";
import {
  appToolHintsAllowed,
  intersectToolApprovalMode,
  normalizeAppToolApprovalMode,
  readCurrentToolPolicy,
  type CodexAppToolApprovalMode,
} from "./scheduled-app-tool-policy.js";
import type {
  CodexAppPolicyContextEntry,
  PluginAppPolicyContext,
} from "./session-binding-record-codec.js";
import type { CodexAppServerClientOptions } from "./shared-client.js";
import { readCodexManagedRequirementsFingerprint } from "./thread-requests.js";
import { withAbortableTimeout } from "./timeout.js";

const CODEX_SCHEDULED_APP_AUTHORITY_NAMESPACE = "codex.apps";
const CODEX_APP_AUTHORITY_CAPTURE_TIMEOUT_MS = 60_000;
const CODEX_APP_AUTHORITY_CAPTURE_MIN_TIMEOUT_MS = 100;

type CronRuntimeAuthority = NonNullable<EmbeddedRunAttemptParams["scheduledRuntimeAuthority"]>;
export type CurrentCodexScheduledAppPolicy = {
  config: Record<string, unknown>;
  toolsByApp: ReadonlyMap<string, ReadonlyMap<string, CodexAppRuntimeTool>>;
  appInventory?: CodexAppInventorySnapshot["apps"];
};

export type ScheduledCodexAppCreatorAuth =
  | { kind: "prepared-profile"; profileId: string; accountId: string }
  | { kind: "configured-app-server"; connectionFingerprint: string };

export function buildScheduledCodexAppServerConnectionIdentity(
  appServer: Pick<
    CodexAttemptConnection["appServer"],
    "start" | "connectionClass" | "remoteWorkspaceRoot"
  >,
): string {
  const start = appServer.start;
  return crypto
    .createHash("sha256")
    .update("openclaw:codex:scheduled-app-server:v1\0")
    .update(
      JSON.stringify({
        transport: start.transport,
        command: start.command,
        commandSource: start.commandSource ?? null,
        args: start.args,
        cwd: start.cwd ?? null,
        url: start.url ?? null,
        homeScope: start.homeScope ?? null,
        connectionClass: appServer.connectionClass,
        remoteWorkspaceRoot: appServer.remoteWorkspaceRoot ?? null,
      }),
    )
    .digest("hex");
}

export function resolveScheduledCodexAppCreatorCaptureDecision(params: {
  appsMayBeVisible: boolean;
  authenticatedScheduledMode: boolean;
  usesSupervisionConnection: boolean;
  homeScope: string | undefined;
  hasPreparedAccountIdentity: boolean;
  hasConfiguredAppServerIdentity: boolean;
}): { required: boolean; supported: boolean; unavailableReason?: string } {
  if (!params.appsMayBeVisible) {
    return { required: false, supported: false };
  }
  const unavailableReason = params.authenticatedScheduledMode
    ? "A scheduled Codex continuation cannot create new app-authorized automations. Recreate it from a fresh authenticated owner turn; no automation changes were saved."
    : params.usesSupervisionConnection
      ? "Codex apps are visible through a supervised connection that cannot capture creator authority. Use an isolated prepared-profile Codex creator turn; no automation changes were saved."
      : params.homeScope === "user"
        ? "Codex apps are visible through a user-home runtime that cannot capture isolated creator authority. Use an agent-scoped prepared-profile Codex creator turn; no automation changes were saved."
        : !params.hasPreparedAccountIdentity && !params.hasConfiguredAppServerIdentity
          ? "Codex app authority requires either a prepared ChatGPT profile or an isolated configured app-server identity. Reauthenticate the selected Codex profile or configured app-server, then retry; no automation changes were saved."
          : undefined;
  return {
    required: true,
    supported: !unavailableReason,
    ...(unavailableReason ? { unavailableReason } : {}),
  };
}

type ScheduledCodexAppPreparedProfileAuth = {
  kind?: undefined;
  profileId: string;
  accountId: string;
};
type ScheduledCodexAppConfiguredServerAuth = {
  kind: "configured-app-server";
  connectionFingerprint: string;
  managedRequirementsFingerprint: string;
};
type ScheduledCodexAppAuthorityAuth =
  | ScheduledCodexAppPreparedProfileAuth
  | ScheduledCodexAppConfiguredServerAuth;

type ScheduledCodexAppAuthorityPayload = {
  version: 1 | 2;
  selectionFingerprint?: string;
  nativeTools?: string[];
  auth: ScheduledCodexAppAuthorityAuth;
  apps: Array<{
    id: string;
    allowDestructiveActions: boolean;
    allowOpenWorld: boolean;
    readOnly?: true;
    destructiveApprovalMode: CodexPluginDestructiveApprovalMode;
    tools: Record<string, CodexAppToolApprovalMode>;
  }>;
};

function normalizeApprovalMode(value: unknown): CodexPluginDestructiveApprovalMode | undefined {
  return value === "allow" || value === "deny" || value === "auto" || value === "ask"
    ? value
    : undefined;
}

function defaultApprovalMode(entry: CodexAppPolicyContextEntry) {
  return entry.destructiveApprovalMode ?? (entry.allowDestructiveActions ? "allow" : "deny");
}

function parseScheduledCodexAppAuthority(
  authority: EmbeddedRunAttemptParams["scheduledRuntimeAuthority"],
): ScheduledCodexAppAuthorityPayload | undefined {
  if (!authority || authority.runtimeId !== "codex") {
    return undefined;
  }
  if (authority.version !== 1) {
    throw new Error("Unsupported Codex scheduled authority version; reauthorize this automation.");
  }
  if (authority.namespace !== CODEX_SCHEDULED_APP_AUTHORITY_NAMESPACE) {
    throw new Error(
      `Unsupported Codex scheduled authority namespace ${authority.namespace}; reauthorize this automation.`,
    );
  }
  const payload = asOptionalRecord(authority.payload);
  const auth = asOptionalRecord(payload?.auth);
  const profileId = normalizeOptionalString(auth?.profileId);
  const connectionFingerprint = normalizeOptionalString(auth?.connectionFingerprint);
  const managedRequirementsFingerprint = normalizeOptionalString(
    auth?.managedRequirementsFingerprint,
  );
  const accountId = normalizeOptionalString(auth?.accountId);
  const parsedAuth: ScheduledCodexAppAuthorityAuth | undefined =
    auth?.kind === "configured-app-server" &&
    connectionFingerprint &&
    managedRequirementsFingerprint
      ? {
          kind: "configured-app-server",
          connectionFingerprint,
          managedRequirementsFingerprint,
        }
      : auth?.kind === undefined && profileId && accountId
        ? { profileId, accountId }
        : undefined;
  if (
    (payload?.version !== 1 && payload?.version !== 2) ||
    !parsedAuth ||
    !Array.isArray(payload.apps)
  ) {
    throw new Error("Stored Codex app authority is invalid; reauthorize this automation.");
  }
  const seen = new Set<string>();
  const apps = payload.apps.map((raw) => {
    const app = asOptionalRecord(raw);
    const id = normalizeOptionalString(app?.id);
    const destructiveApprovalMode = normalizeApprovalMode(app?.destructiveApprovalMode);
    const rawTools = asOptionalRecord(app?.tools);
    if (
      !id ||
      seen.has(id) ||
      typeof app?.allowDestructiveActions !== "boolean" ||
      typeof app.allowOpenWorld !== "boolean" ||
      (app.readOnly !== undefined && typeof app.readOnly !== "boolean") ||
      !destructiveApprovalMode ||
      !rawTools
    ) {
      throw new Error("Stored Codex app authority is invalid; reauthorize this automation.");
    }
    seen.add(id);
    const tools: Record<string, CodexAppToolApprovalMode> = {};
    for (const [name, rawMode] of Object.entries(rawTools)) {
      const toolName = normalizeOptionalString(name);
      const mode = normalizeAppToolApprovalMode(rawMode);
      if (!toolName || !mode) {
        throw new Error("Stored Codex app authority is invalid; reauthorize this automation.");
      }
      tools[toolName] = mode;
    }
    return Object.assign(
      {
        id,
        allowDestructiveActions: app.allowDestructiveActions,
        allowOpenWorld: app.allowOpenWorld,
        destructiveApprovalMode,
        tools,
      },
      app.readOnly === true ? { readOnly: true as const } : {},
    );
  });
  const nativeTools = payload.nativeTools;
  if (
    payload.version === 2 &&
    nativeTools !== undefined &&
    (!Array.isArray(nativeTools) ||
      nativeTools.length === 0 ||
      nativeTools.some(
        (name) =>
          typeof name !== "string" || !name.startsWith(APP_TOOL_PREFIX) || name.includes("*"),
      ) ||
      new Set(nativeTools).size !== nativeTools.length)
  ) {
    throw new Error("Stored Codex app authority is invalid; reauthorize this automation.");
  }
  if (
    payload.version === 2 &&
    (typeof payload.selectionFingerprint !== "string" ||
      !/^[a-f0-9]{64}$/u.test(payload.selectionFingerprint) ||
      !apps.length ||
      apps.some(
        (app) =>
          !app.readOnly ||
          app.allowOpenWorld ||
          app.allowDestructiveActions ||
          app.destructiveApprovalMode !== "deny" ||
          !Object.keys(app.tools).length,
      ))
  ) {
    throw new Error("Stored Codex app authority is invalid; reauthorize this automation.");
  }
  return {
    version: payload.version,
    auth: parsedAuth,
    apps,
    ...(payload.version === 2 && Array.isArray(nativeTools) ? { nativeTools } : {}),
    ...(payload.version === 2
      ? { selectionFingerprint: normalizeOptionalString(payload.selectionFingerprint) }
      : {}),
  };
}

async function readSelectedAppSummaries(
  params: { request: CodexPluginRuntimeRequest; threadId?: string },
  ids: string[],
): Promise<CodexAppInventorySnapshot["apps"]> {
  const request = createCodexAppInventoryRequest(params);
  const inventory: CodexAppInventorySnapshot["apps"] = [];
  for (let start = 0; start < ids.length; start += 100) {
    const { apps } = await request("app/read", {
      appIds: ids.slice(start, start + 100),
      includeTools: true,
    });
    inventory.push(...apps);
  }
  return inventory;
}

export type FreshAppSummaryReader = (
  ids: string[],
  deadlineMs: number,
  signal?: AbortSignal,
) => Promise<CodexAppInventorySnapshot["apps"]>;

export function createFreshAppSummaryReader(
  options: CodexAppServerClientOptions,
): FreshAppSummaryReader {
  return async (ids, deadlineMs, signal) => {
    if (
      options.startOptions?.transport !== "stdio" ||
      options.startOptions.homeScope === "user" ||
      options.preparedAuth?.kind !== "profile" ||
      options.preparedAuth.snapshot?.loginParams.type !== "chatgptAuthTokens" ||
      !options.preparedAuth.snapshot.chatgptAccountId
    ) {
      throw new AgentHarnessPreflightError(
        "Fresh app verification requires an isolated local Codex process with the owner's prepared ChatGPT profile. Reauthorize from that profile.",
      );
    }
    const remaining = () => Math.max(1, Math.floor(deadlineMs - performance.now()));
    const abandonSignal = AbortSignal.any(
      [AbortSignal.timeout(remaining()), signal, options.abandonSignal].filter(
        (item): item is AbortSignal => item !== undefined,
      ),
    );
    const { createIsolatedCodexAppServerClient } = await import("./shared-client.js");
    abandonSignal.throwIfAborted();
    const client = await createIsolatedCodexAppServerClient({
      ...options,
      timeoutMs: remaining(),
      abandonSignal,
    });
    try {
      return await readSelectedAppSummaries(
        {
          request: (method, params) =>
            client.request(method as never, params as never, {
              signal: abandonSignal,
              timeoutMs: remaining(),
              assertCurrent: options.assertCurrent,
            }),
        },
        ids,
      );
    } finally {
      await client.closeAndWait();
    }
  };
}

async function verifiedAppSummaries(
  params: {
    request: CodexPluginRuntimeRequest;
    threadId?: string;
    readFreshAppSummaries?: FreshAppSummaryReader;
    deadlineMs?: number;
    signal?: AbortSignal;
  },
  ids: string[],
) {
  if (!params.readFreshAppSummaries || !params.deadlineMs) {
    throw new AgentHarnessPreflightError(
      "A fresh check of the selected Codex reads is unavailable. Reauthorize from a prepared owner profile.",
    );
  }
  const [scoped, fresh] = await Promise.all([
    readSelectedAppSummaries(params, ids),
    params.readFreshAppSummaries(ids, params.deadlineMs, params.signal),
  ]);
  return scoped.map((app) => {
    const matches = fresh.filter((item) => item.id === app.id);
    const tools = matches.length === 1 ? matches[0]?.toolSummaries : undefined;
    const toolSummaries =
      app.toolSummaries?.filter((summary) => {
        const current = tools?.filter((item) => item.name === summary.name);
        return current?.length === 1 && current[0]?.isEnabled === true && current[0]?.isReadOnly;
      }) ?? null;
    return Object.assign({}, app, { toolSummaries });
  });
}

export async function readCurrentCodexScheduledAppPolicy(params: {
  readFreshAppSummaries?: FreshAppSummaryReader;
  deadlineMs?: number;
  signal?: AbortSignal;
  request: CodexPluginRuntimeRequest;
  scheduledRuntimeAuthority?: EmbeddedRunAttemptParams["scheduledRuntimeAuthority"];
  configCwd?: string;
  threadId?: string;
  appInventory?: CodexAppInventorySnapshot["apps"];
}): Promise<CurrentCodexScheduledAppPolicy> {
  const scheduled = parseScheduledCodexAppAuthority(params.scheduledRuntimeAuthority);
  const [configResponse, toolsByApp, appInventory] = await Promise.all([
    params.request("config/read", {
      includeLayers: false,
      ...(params.configCwd ? { cwd: params.configCwd } : {}),
    }),
    readCodexAppRuntimeTools(params),
    scheduled?.version === 2
      ? verifiedAppSummaries(
          params,
          scheduled.apps.map(({ id }) => id),
        )
      : params.appInventory,
  ]);
  if (!isJsonObject(configResponse)) {
    throw new Error("Codex config/read returned an invalid scheduled app policy response");
  }
  return {
    config: isJsonObject(configResponse.config) ? configResponse.config : {},
    toolsByApp,
    appInventory,
  };
}

const APP_TOOL_PREFIX = "mcp__codex_apps__";

export function requestedCodexAppTools(
  names?: readonly string[],
  configuredTools?: ReadonlySet<string>,
): string[] {
  return (
    names?.filter(
      (name) =>
        name.startsWith(APP_TOOL_PREFIX) && !name.includes("*") && !configuredTools?.has(name),
    ) ?? []
  );
}

function codexAppSlug(name: string) {
  return (
    name
      .replace(/[^a-zA-Z0-9]/gu, "_")
      .replace(/^_+|_+$/gu, "")
      .toLowerCase() || "app"
  );
}

function unavailableRead(name: string) {
  return new Error(
    `Cannot verify ${name} as a unique read. Shortened or disambiguated Codex names are unsupported. Check the fixed connection and read-only permissions, then retry from a fresh owner turn.`,
  );
}

function selectScheduledAppReads(
  requestedTools: readonly string[] | undefined,
  context: PluginAppPolicyContext,
  current: CurrentCodexScheduledAppPolicy,
  configuredTools?: ReadonlySet<string>,
) {
  const requested = new Set(requestedCodexAppTools(requestedTools));
  if (!requested.size) {
    return undefined;
  }
  const matches = new Map<
    string,
    { id: string; name: string; namespace: string; resource: string; linkId?: string }
  >();
  const namespaces = new Map<string, string | null>();
  for (const [id, tools] of current.toolsByApp) {
    for (const [name, tool] of tools) {
      if (!tool.connectorName?.trim()) {
        continue;
      }
      const connector = codexAppSlug(tool.connectorName);
      const namespace = APP_TOOL_PREFIX + connector;
      namespaces.set(
        namespace,
        namespaces.has(namespace) && namespaces.get(namespace) !== id ? null : id,
      );
      const raw = codexAppSlug(name);
      const prefix = [connector, codexAppSlug(id)].find(
        (value) => raw.startsWith(value) && raw.length > value.length,
      );
      const action = prefix ? raw.slice(prefix.length) : raw;
      const qualified = namespace + (action.startsWith("_") ? "" : "__") + action;
      if (!requested.has(qualified)) {
        continue;
      }
      const policy = context.apps[id];
      if (
        matches.has(qualified) ||
        namespace.length + action.length + 2 > 128 ||
        !Object.hasOwn(context.apps, id) ||
        !policy ||
        tool.hiddenFromModel ||
        tool.requiresExplicitLinkId ||
        (policy.readOnlyTools && policy.readOnlyTools[name]?.enabled !== true) ||
        !tool.resourceUri ||
        !tool.actionName ||
        !tool.readOnlyHint ||
        tool.destructiveHint !== false ||
        tool.openWorldHint !== false ||
        !readCurrentToolPolicy(current.config, id, name, tool).enabled
      ) {
        throw unavailableRead(qualified);
      }
      matches.set(qualified, {
        id,
        name,
        namespace,
        resource: tool.resourceUri,
        linkId: tool.linkId,
      });
    }
  }
  const byApp = new Map<string, Set<string>>();
  for (const qualified of requested) {
    const match = matches.get(qualified);
    if (configuredTools?.has(qualified)) {
      if (match) {
        throw new Error(
          `Ambiguous tool ${qualified}: a configured MCP tool and a native app use this name. Rename the configured tool before saving.`,
        );
      }
      continue;
    }
    if (requestedTools?.some((name) => name.includes("*"))) {
      throw new Error(
        'Native app reads cannot use wildcard defaults. Set toolsAllowMode to "exact".',
      );
    }
    if (!match || namespaces.get(match.namespace) !== match.id) {
      throw unavailableRead(qualified);
    }
    const tools = byApp.get(match.id) ?? new Set<string>();
    tools.add(match.name);
    byApp.set(match.id, tools);
  }
  return byApp.size
    ? { byApp, matches, fingerprint: fingerprintCodexPolicy(Object.fromEntries(matches)) }
    : undefined;
}

function scheduledReadOnlyTools(
  current: CurrentCodexScheduledAppPolicy,
  id: string,
  policy: CodexAppPolicyContextEntry,
) {
  const inventoryApp = current.appInventory?.find((app) => app.id === id);
  return buildCodexAppReadOnlyTools(
    current.config,
    inventoryApp ? toCodexPluginOwnedAccountApp(inventoryApp) : { id },
    current.toolsByApp.get(id),
    policy.readOnlyTools,
  );
}

export async function captureScheduledCodexAppAuthority(params: {
  readFreshAppSummaries?: FreshAppSummaryReader;
  requestedTools?: readonly string[];
  configuredTools?: ReadonlySet<string>;
  client: Pick<CodexAppServerClient, "request">;
  threadId: string;
  policyContext: PluginAppPolicyContext;
  auth: ScheduledCodexAppCreatorAuth;
  configCwd?: string;
  signal?: AbortSignal;
  timeoutMs?: number;
}): Promise<CronRuntimeAuthority | undefined> {
  const requestedTimeoutMs = params.timeoutMs ?? CODEX_APP_AUTHORITY_CAPTURE_TIMEOUT_MS;
  const timeoutMs = Math.min(
    CODEX_APP_AUTHORITY_CAPTURE_TIMEOUT_MS,
    Math.max(
      CODEX_APP_AUTHORITY_CAPTURE_MIN_TIMEOUT_MS,
      Number.isFinite(requestedTimeoutMs)
        ? Math.floor(requestedTimeoutMs)
        : CODEX_APP_AUTHORITY_CAPTURE_TIMEOUT_MS,
    ),
  );
  const deadlineMs = performance.now() + timeoutMs;
  const boundedClient = {
    request: ((method: string, requestParams: unknown) => {
      const remainingTimeoutMs = deadlineMs - performance.now();
      if (remainingTimeoutMs <= 0) {
        throw new CodexScheduledAppAuthorityCaptureTimeoutError();
      }
      return params.client.request(method as never, requestParams as never, {
        timeoutMs: remainingTimeoutMs,
        signal: params.signal,
      });
    }) as CodexAppServerClient["request"],
  };
  let installed: v2.AppsInstalledResponse;
  let currentPolicy: CurrentCodexScheduledAppPolicy;
  let auth: ScheduledCodexAppAuthorityAuth;
  const creatorAuth = params.auth;
  const capturePolicy = async () => {
    const request: CodexPluginRuntimeRequest = (method, requestParams) =>
      boundedClient.request(method as never, requestParams as never);
    const scope = { request, threadId: params.threadId };
    const policy = await readCurrentCodexScheduledAppPolicy({
      ...scope,
      configCwd: params.configCwd,
    });
    const selection = selectScheduledAppReads(
      params.requestedTools,
      params.policyContext,
      policy,
      params.configuredTools,
    );
    if (selection) {
      const ids = [...selection.byApp.keys()];
      policy.appInventory = await verifiedAppSummaries(
        {
          ...scope,
          deadlineMs,
          signal: params.signal,
          readFreshAppSummaries: params.readFreshAppSummaries,
        },
        ids,
      );
      const reads = new Map(
        ids.map((id) => [id, scheduledReadOnlyTools(policy, id, params.policyContext.apps[id]!)]),
      );
      for (const [qualified, { id, name }] of selection.matches) {
        if (!reads.get(id)?.[name]?.enabled) {
          throw unavailableRead(qualified);
        }
      }
    }
    return { policy, selection };
  };
  let selection: ReturnType<typeof selectScheduledAppReads>;
  try {
    [installed, { policy: currentPolicy, selection }, auth] = await withAbortableTimeout({
      promise: Promise.all([
        boundedClient.request("app/installed", {
          threadId: params.threadId,
          forceRefresh: false,
        }),
        capturePolicy(),
        creatorAuth.kind === "prepared-profile"
          ? Promise.resolve({ profileId: creatorAuth.profileId, accountId: creatorAuth.accountId })
          : readCodexManagedRequirementsFingerprint(boundedClient, params.signal).then(
              (managedRequirementsFingerprint) => ({
                kind: creatorAuth.kind,
                connectionFingerprint: creatorAuth.connectionFingerprint,
                managedRequirementsFingerprint,
              }),
            ),
      ]),
      timeoutMs,
      signal: params.signal,
      timeoutMessage: "Codex scheduled app authority capture deadline elapsed",
      createTimeoutError: () => new CodexScheduledAppAuthorityCaptureTimeoutError(),
    });
  } catch (error) {
    if (
      params.signal?.aborted ||
      (!(error instanceof CodexScheduledAppAuthorityCaptureTimeoutError) &&
        !isCodexAppServerRequestTimeoutError(error))
    ) {
      throw error;
    }
    throw new Error(
      `Codex app authority capture exceeded its ${timeoutMs} ms total budget. No automation changes were saved; retry after Codex app inventory is responsive.`,
      { cause: error },
    );
  }
  const callableIds = new Set(
    installed.apps.filter((app) => app.enabled && app.callable).map((app) => app.id),
  );
  const selected = selection?.byApp;
  if (selected && [...selected.keys()].some((id) => !callableIds.has(id))) {
    throw new Error(
      "A selected Codex app is no longer callable. Restore its connection and retry. No automation changes were saved.",
    );
  }
  const apps: ScheduledCodexAppAuthorityPayload["apps"] = [];
  for (const [id, policy] of Object.entries(params.policyContext.apps)) {
    const runtimeTools = currentPolicy.toolsByApp.get(id);
    if (!callableIds.has(id) || !runtimeTools || (selected && !selected.has(id))) {
      continue;
    }
    const destructiveApprovalMode = defaultApprovalMode(policy);
    const ceiling = appApprovalCeiling(destructiveApprovalMode);
    const toolNames = [...(selected?.get(id) ?? runtimeTools.keys())].toSorted();
    const canOmitDefaults =
      !selected &&
      destructiveApprovalMode !== "ask" &&
      toolNames.every((name) => normalizeOptionalString(name) === name);
    const tools: [string, CodexAppToolApprovalMode][] = [];
    for (const toolName of toolNames) {
      const { approvalMode } = readCurrentToolPolicy(
        currentPolicy.config,
        id,
        toolName,
        runtimeTools.get(toolName),
        ceiling,
      );
      if (
        !canOmitDefaults ||
        approvalMode !== ceiling ||
        Object.hasOwn(Object.prototype, toolName)
      ) {
        tools.push([toolName, selected ? exactReadApprovalMode(approvalMode) : approvalMode]);
      }
    }
    apps.push({
      id,
      allowDestructiveActions: !selected && policy.allowDestructiveActions,
      allowOpenWorld: !selected && policy.allowOpenWorld !== false,
      destructiveApprovalMode: selected ? "deny" : destructiveApprovalMode,
      tools: Object.fromEntries(tools),
      ...(selected || policy.readOnlyTools !== undefined ? { readOnly: true } : {}),
    });
  }
  if (apps.length === 0) {
    return undefined;
  }
  return {
    version: 1,
    runtimeId: "codex",
    namespace: CODEX_SCHEDULED_APP_AUTHORITY_NAMESPACE,
    payload: {
      version: selected ? 2 : 1,
      ...(selection ? { selectionFingerprint: selection.fingerprint } : {}),
      ...(selection && params.configuredTools
        ? { nativeTools: [...selection.matches.keys()].toSorted() }
        : {}),
      auth,
      apps: apps.toSorted((left, right) => left.id.localeCompare(right.id)),
    },
  };
}

class CodexScheduledAppAuthorityCaptureTimeoutError extends Error {
  constructor() {
    super("Codex scheduled app authority capture deadline elapsed");
    this.name = "CodexScheduledAppAuthorityCaptureTimeoutError";
  }
}

const APPROVAL_RANK: Record<CodexPluginDestructiveApprovalMode, number> = {
  deny: 0,
  ask: 1,
  auto: 2,
  allow: 3,
};

function stricterApprovalMode(
  left: CodexPluginDestructiveApprovalMode,
  right: CodexPluginDestructiveApprovalMode,
): CodexPluginDestructiveApprovalMode {
  return APPROVAL_RANK[left] <= APPROVAL_RANK[right] ? left : right;
}

function exactReadApprovalMode(mode: CodexAppToolApprovalMode): "prompt" | "auto" {
  return mode === "prompt" ? "prompt" : "auto";
}

function appApprovalCeiling(mode: CodexPluginDestructiveApprovalMode): CodexAppToolApprovalMode {
  if (mode === "allow") {
    return "approve";
  }
  return mode === "ask" ? "prompt" : "auto";
}

export function intersectCodexPluginThreadConfigWithScheduledAuthority(
  config: CodexPluginThreadConfig,
  authority: EmbeddedRunAttemptParams["scheduledRuntimeAuthority"],
  currentPolicy: CurrentCodexScheduledAppPolicy = {
    config: {},
    toolsByApp: new Map(),
  },
  requestedTools?: readonly string[],
): CodexPluginThreadConfig {
  const scheduled = parseScheduledCodexAppAuthority(authority);
  if (!scheduled) {
    return config;
  }
  const omittedAppIds = scheduled.apps
    .map((app) => app.id)
    .filter((id) => {
      const currentTools = currentPolicy.toolsByApp.get(id);
      return (
        !Object.hasOwn(config.policyContext.apps, id) || !currentTools || currentTools.size === 0
      );
    })
    .toSorted();
  if (omittedAppIds.length > 0) {
    const visibleIds = omittedAppIds.slice(0, 10).join(", ");
    const remaining = omittedAppIds.length - Math.min(omittedAppIds.length, 10);
    throw new AgentHarnessPreflightError(
      `Scheduled Codex apps are unavailable under the current policy or account: ${visibleIds}${remaining > 0 ? ` (and ${remaining} more)` : ""}. Restore access or reauthorize the automation from a fresh authenticated Codex owner turn.`,
    );
  }
  const capturedById = new Map(scheduled.apps.map((app) => [app.id, app] as const));
  if (
    scheduled.nativeTools &&
    !scheduled.nativeTools.every((name) => requestedTools?.includes(name))
  ) {
    throw new AgentHarnessPreflightError(
      "The exact tool list no longer matches the saved grant. Reauthorize the automation.",
    );
  }
  const selection =
    scheduled.version === 2
      ? selectScheduledAppReads(
          scheduled.nativeTools ?? requestedTools,
          config.policyContext,
          currentPolicy,
        )
      : undefined;
  const selected = selection?.byApp;
  if (scheduled.version === 2 && !selected) {
    throw new AgentHarnessPreflightError(
      "The exact tool list for these Codex reads is missing. Reauthorize the automation.",
    );
  }
  if (selection && selection.fingerprint !== scheduled.selectionFingerprint) {
    throw new AgentHarnessPreflightError(
      "The selected Codex read no longer matches the saved grant. Reauthorize the automation.",
    );
  }
  if (selected && [...selected.keys()].some((id) => !capturedById.has(id))) {
    throw new AgentHarnessPreflightError(
      "A selected Codex app is outside the saved grant. Reauthorize the automation.",
    );
  }
  const apps: Record<string, CodexAppPolicyContextEntry> = {};
  for (const [id, current] of Object.entries(config.policyContext.apps)) {
    const captured = capturedById.get(id);
    if (!captured || (selected && !selected.has(id))) {
      continue;
    }
    apps[id] = {
      ...current,
      ...(captured.readOnly
        ? {
            readOnlyTools: scheduledReadOnlyTools(currentPolicy, id, current),
          }
        : {}),
      allowDestructiveActions: current.allowDestructiveActions && captured.allowDestructiveActions,
      allowOpenWorld: current.allowOpenWorld !== false && captured.allowOpenWorld,
      destructiveApprovalMode: stricterApprovalMode(
        defaultApprovalMode(current),
        captured.destructiveApprovalMode,
      ),
    };
    const names = selected?.get(id);
    if (names) {
      const readable = apps[id].readOnlyTools;
      if (
        !captured.readOnly ||
        !readable ||
        [...names].some((name) => !Object.hasOwn(captured.tools, name) || !readable[name]?.enabled)
      ) {
        throw new AgentHarnessPreflightError(
          "A selected Codex read is no longer available under the saved grant. Reauthorize the automation.",
        );
      }
      for (const [name, entry] of Object.entries(readable)) {
        entry.enabled &&= names.has(name);
      }
    }
  }
  const pluginAppIds = Object.fromEntries(
    Object.entries(config.policyContext.pluginAppIds)
      .map(([key, ids]) => [key, ids.filter((id) => Object.hasOwn(apps, id))] as const)
      .filter(([, ids]) => ids.length > 0),
  );
  const policyContext = buildPluginAppPolicyContext(apps, pluginAppIds);
  const configPatch = disableUnlistedCodexApps(
    buildCodexPluginAppsConfigPatchFromPolicyContext(policyContext),
    currentPolicy.config,
  );
  const appsPatch = asOptionalRecord(configPatch.apps);
  for (const [appId, captured] of capturedById) {
    const appPatch = asOptionalRecord(appsPatch?.[appId]);
    const currentApp = Object.hasOwn(apps, appId) ? apps[appId] : undefined;
    if (!appPatch || !currentApp) {
      continue;
    }
    if (currentApp.destructiveApprovalMode === "ask") {
      Object.assign(
        appPatch,
        buildCodexAppApprovalOverrides(currentPolicy.config, {
          id: appId,
          approvalOverrideToolConfigKeys: [],
        }),
      );
    }
    const storedAppCeiling = appApprovalCeiling(captured.destructiveApprovalMode);
    const currentAppCeiling = appApprovalCeiling(defaultApprovalMode(currentApp));
    const tools = currentPolicy.toolsByApp.get(appId) ?? new Map<string, CodexAppRuntimeTool>();
    appPatch.tools = {
      ...(isJsonObject(appPatch.tools) ? appPatch.tools : {}),
      ...Object.fromEntries(
        [...tools.keys()].toSorted().map((toolName) => {
          const capturedMode = captured.tools[toolName] ?? storedAppCeiling;
          const currentToolPolicy = readCurrentToolPolicy(
            currentPolicy.config,
            appId,
            toolName,
            tools.get(toolName),
            currentAppCeiling,
          );
          return [
            toolName,
            {
              enabled:
                currentToolPolicy.enabled &&
                (currentApp.readOnlyTools !== undefined
                  ? currentApp.readOnlyTools[toolName]?.enabled === true &&
                    appToolHintsAllowed(tools.get(toolName), {
                      ...currentApp,
                      allowDestructiveActions: true,
                    })
                  : appToolHintsAllowed(tools.get(toolName), currentApp)),
              approval_mode: selected?.get(appId)?.has(toolName)
                ? intersectToolApprovalMode(
                    exactReadApprovalMode(capturedMode),
                    exactReadApprovalMode(currentToolPolicy.approvalMode),
                  )
                : intersectToolApprovalMode(
                    intersectToolApprovalMode(capturedMode, storedAppCeiling),
                    intersectToolApprovalMode(currentToolPolicy.approvalMode, currentAppCeiling),
                  ),
            },
          ];
        }),
      ),
    };
  }
  return {
    ...config,
    fingerprint: fingerprintCodexPolicy({
      version: 1,
      namespace: CODEX_SCHEDULED_APP_AUTHORITY_NAMESPACE,
      authority: scheduled,
      inputFingerprint: config.inputFingerprint,
      policyContext,
      configPatch,
    }),
    configPatch,
    provisionalAppIds: Object.keys(apps).toSorted(),
    policyContext,
  };
}

export function readScheduledCodexAppManagedRequirementsFingerprint(
  authority: EmbeddedRunAttemptParams["scheduledRuntimeAuthority"],
): string | undefined {
  const auth = parseScheduledCodexAppAuthority(authority)?.auth;
  return auth?.kind === "configured-app-server" ? auth.managedRequirementsFingerprint : undefined;
}

export function assertScheduledCodexAppAuthorityRuntime(
  connection: Pick<
    CodexAttemptConnection,
    "usesSupervisionConnection" | "appServer" | "startupPreparedAuth"
  >,
  params: Pick<EmbeddedRunAttemptParams, "trigger" | "scheduledRuntimeAuthority">,
): void {
  const scheduledAuth = parseScheduledCodexAppAuthority(params.scheduledRuntimeAuthority)?.auth;
  if (!scheduledAuth) {
    return;
  }
  if (
    params.trigger !== "cron" ||
    connection.usesSupervisionConnection ||
    connection.appServer.start.homeScope === "user"
  ) {
    throw new AgentHarnessPreflightError(
      "This automation's Codex app authority requires an isolated scheduled runtime. Reauthorize it from a supported Codex creator turn.",
    );
  }
  if (scheduledAuth.kind === "configured-app-server") {
    const connectionFingerprint = buildScheduledCodexAppServerConnectionIdentity(
      connection.appServer,
    );
    if (connectionFingerprint !== scheduledAuth.connectionFingerprint) {
      throw new AgentHarnessPreflightError(
        "This automation was authorized for a different configured Codex app-server. Restore that connection or reauthorize the automation from a fresh owner turn.",
      );
    }
    return;
  }
  const prepared = connection.startupPreparedAuth;
  if (
    prepared?.kind !== "profile" ||
    prepared.profileId !== scheduledAuth.profileId ||
    prepared.snapshot?.loginParams.type !== "chatgptAuthTokens" ||
    prepared.snapshot.chatgptAccountId !== scheduledAuth.accountId
  ) {
    throw new AgentHarnessPreflightError(
      `This automation was authorized for Codex profile ${scheduledAuth.profileId}, but that exact prepared account is not active. Restore the profile or reauthorize the automation from a fresh owner turn.`,
    );
  }
}

export function buildLegacyScheduledCodexAppRecoveryPrompt(
  params: Pick<
    EmbeddedRunAttemptParams,
    | "trigger"
    | "scheduledRuntimeAuthority"
    | "scheduledRuntimeAuthorityRecoveryRequired"
    | "toolsAllow"
    | "disableTools"
  > &
    ToolGrantOptions,
): string | undefined {
  const names = params.exactToolGrant?.allow ?? params.toolsAllow;
  const matches = params.exactToolGrant
    ? createExactToolMatcher(params.exactToolGrant)
    : toolPolicy.createToolPolicyMatcher({ allow: names });
  if (
    params.trigger !== "cron" ||
    !params.scheduledRuntimeAuthorityRecoveryRequired ||
    params.scheduledRuntimeAuthority ||
    params.disableTools ||
    names?.every((name) => {
      const normalized = name.trim().toLowerCase();
      const suffix = normalized.slice(normalized.indexOf("*") + 1).replaceAll("*", "");
      return ["codex_apps.", "codex_apps__", "mcp__codex_apps.", "mcp__codex_apps__"].every(
        (prefix) => !matches(normalized.startsWith(prefix) ? normalized : prefix + suffix),
      );
    })
  ) {
    return undefined;
  }
  return "Scheduled Codex app access is unavailable because this automation predates runtime-specific app authority capture. Tell the operator to recreate or reauthorize it from a fresh authenticated Codex owner turn; do not claim an app action succeeded.";
}

export function buildScheduledCodexAppAuthorityInputFingerprint(
  baseFingerprint: string,
  authority: EmbeddedRunAttemptParams["scheduledRuntimeAuthority"],
): string {
  const scheduled = parseScheduledCodexAppAuthority(authority);
  if (!scheduled) {
    return baseFingerprint;
  }
  return fingerprintCodexPolicy({
    version: 1,
    namespace: CODEX_SCHEDULED_APP_AUTHORITY_NAMESPACE,
    baseFingerprint,
    ...(scheduled.apps.some((app) => app.readOnly) ? { readOnlyToolIdentity: "mcp-resource" } : {}),
    authority: scheduled,
  });
}
