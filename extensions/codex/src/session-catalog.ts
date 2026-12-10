import { resolveSessionAgentIdsStrict } from "openclaw/plugin-sdk/agent-scope-runtime";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { createLazyRuntimeModule } from "openclaw/plugin-sdk/lazy-runtime";
import type {
  OpenClawPluginApi,
  OpenClawPluginNodeInvokePolicy,
} from "openclaw/plugin-sdk/plugin-entry";
import type {
  SessionCatalogHost,
  SessionCatalogProvider,
} from "openclaw/plugin-sdk/session-catalog";
import { sanitizeTerminalText } from "openclaw/plugin-sdk/terminal-safe-text";
import { readCodexPluginConfig } from "./app-server/config-parsing.js";
import { isCodexAppServerProxyLaunch } from "./app-server/launch-args.js";
import type { CodexAppServerBindingStore } from "./app-server/session-binding.js";
import { resolveCodexCatalogCreateSession } from "./session-catalog-create.js";
import {
  createCodexCatalogListScope,
  startCodexCatalogListTiming,
} from "./session-catalog-diagnostics.js";
import type { CodexCatalogHome } from "./session-catalog-homes.js";
import {
  createCodexSessionCatalogListOperation,
  runCatalogListInline,
} from "./session-catalog-list-operation.js";
import { readCodexSessionTranscript } from "./session-catalog-listing.js";
import { projectCodexCatalogNativeThread } from "./session-catalog-native-projection.js";
import { CodexCatalogNodeSnapshots } from "./session-catalog-node-snapshot.js";
import {
  CatalogParamsError,
  CODEX_APP_SERVER_THREADS_LIST_COMMAND,
  CODEX_APP_SERVER_THREAD_TURNS_LIST_COMMAND,
  CODEX_CATALOG_TRANSCRIPT_READ_COMMAND,
  CODEX_LOCAL_SESSION_HOST_ID,
  DEFAULT_TRANSCRIPT_PAGE_LIMIT,
  isInteractiveThreadSource,
  readGatewayParams,
  toCatalogSession,
} from "./session-catalog-parsing.js";
import {
  CODEX_TERMINAL_RESUME_COMMAND,
  CODEX_TERMINAL_START_COMMAND,
  openCodexCatalogTerminal,
  resolveLocalCodexTerminalExecutable,
  startCodexCatalogTerminal,
  type CodexTerminalConfigSources,
} from "./session-catalog-terminal.js";
import type {
  CodexSessionCatalogControlFactory,
  CodexSessionCatalogHost,
} from "./session-catalog-types.js";
import * as upstream from "./session-upstream-activity.js";
import {
  codexUpstreamContinueResult,
  type CodexUpstreamBaseline,
} from "./session-upstream-marker.js";

const loadNodeContinue = createLazyRuntimeModule(
  () => import("./session-catalog-node-continue.js"),
);
const loadCatalogAdoption = createLazyRuntimeModule(() => import("./session-catalog-adoption.js"));
const loadCatalogArchive = createLazyRuntimeModule(() => import("./session-catalog-archive.js"));

export { createCodexSessionCatalogControl } from "./session-catalog-control.js";
export { createCodexSessionCatalogNodeHostCommands } from "./session-catalog-listing.js";
/** Allows read-only catalog and transcript commands on supported paired-node platforms. */
export function createCodexSessionCatalogNodeInvokePolicies(): OpenClawPluginNodeInvokePolicy[] {
  return [
    {
      commands: [
        CODEX_APP_SERVER_THREADS_LIST_COMMAND,
        CODEX_APP_SERVER_THREAD_TURNS_LIST_COMMAND,
        CODEX_CATALOG_TRANSCRIPT_READ_COMMAND,
        CODEX_TERMINAL_RESUME_COMMAND,
        CODEX_TERMINAL_START_COMMAND,
      ],
      defaultPlatforms: ["macos", "linux", "windows"],
      handle: (context) => {
        if (context.command === CODEX_TERMINAL_START_COMMAND) {
          return context.client?.scopes?.includes("operator.admin") &&
            context.config.gateway?.cliAgents?.enabled === true &&
            context.config.gateway?.terminal?.enabled !== false
            ? { ok: true }
            : {
                ok: false,
                message:
                  "Native terminal start requires operator.admin and enabled CLI agents and terminals",
              };
        }
        return context.command === CODEX_TERMINAL_RESUME_COMMAND
          ? { ok: true }
          : context.invokeNode();
      },
    },
  ];
}

function isLocalCodexCatalogHost(hostId: string): boolean {
  return (
    hostId === CODEX_LOCAL_SESSION_HOST_ID || hostId.startsWith(`${CODEX_LOCAL_SESSION_HOST_ID}:`)
  );
}

function resolveLocalCatalogHomeForThread(params: {
  homes: CodexCatalogHome[];
  hostId: string;
  sourceHomeId?: string;
}): CodexCatalogHome {
  if (params.homes.length === 0) {
    throw new CatalogParamsError("local Codex sessions are unavailable in isolated state");
  }
  const exact = params.sourceHomeId
    ? params.homes.find((home) => home.sourceHomeId === params.sourceHomeId)
    : params.homes.find((home) => home.hostId === params.hostId);
  if (!exact || (params.sourceHomeId && exact.hostId !== params.hostId)) {
    throw new CatalogParamsError("Codex session source home is unavailable");
  }
  return exact;
}

type CatalogListOperation = ReturnType<NonNullable<SessionCatalogProvider["createListOperation"]>>;

function withCatalogListScope(
  initialize: () => Promise<CatalogListOperation>,
): CatalogListOperation {
  let initialization: Promise<CatalogListOperation> | undefined;
  let operation: CatalogListOperation | undefined;
  let scope: ReturnType<typeof createCodexCatalogListScope> | undefined;
  let closed = false;
  let completed = false;
  return {
    async next() {
      if (closed) {
        throw new Error("Codex catalog list operation cannot advance");
      }
      scope ??= createCodexCatalogListScope();
      return scope.run(async () => {
        operation ??= await (initialization ??= initialize());
        const step = await operation.next();
        completed ||= step.done;
        return step;
      });
    },
    close() {
      if (closed) {
        return;
      }
      scope?.run(() => operation?.close());
      closed = true;
      scope?.finish(completed ? "resolved" : "rejected");
    },
  };
}

function permitsLocalCatalogExport(home: CodexCatalogHome) {
  return Boolean(
    home.localSessionsRoot &&
    home.appServer.start.transport === "stdio" &&
    home.appServer.start.commandSource === "managed" &&
    !isCodexAppServerProxyLaunch(home.appServer.start.args),
  );
}

function catalogHostMapper(
  localTerminalAvailable: boolean,
  localHomes: readonly CodexCatalogHome[],
  supervisionEnabled: boolean,
) {
  return (host: CodexSessionCatalogHost): SessionCatalogHost => {
    const finishTiming = startCodexCatalogListTiming("mappingMs");
    try {
      const home = localHomes.find((candidate) => candidate.hostId === host.hostId);
      const localSourceAvailable =
        localTerminalAvailable && home?.appServer.start.transport === "stdio";
      // A stdio proxy forwards to a daemon selected by its socket. An arbitrary
      // command also cannot attest that it reads the selected native home.
      const exportHomeId = home && permitsLocalCatalogExport(home) ? home.sourceHomeId : undefined;
      const local = isLocalCodexCatalogHost(host.hostId);
      return {
        hostId: host.hostId,
        label: host.label,
        kind: host.kind,
        connected: host.connected,
        ...(host.pending ? { pending: true } : {}),
        ...(host.nodeId ? { nodeId: host.nodeId } : {}),
        sessions: host.sessions.map((session) => {
          const interactive = isInteractiveThreadSource(session.source);
          const continuable =
            interactive &&
            !session.archived &&
            (session.status === "idle" || session.status === "notLoaded");
          const name = session.name ?? session.fallbackName;
          return {
            threadId: session.threadId,
            ...(exportHomeId && exportHomeId === session.sourceHomeId
              ? {
                  exportPolicy: {
                    origin: "native-local" as const,
                    automatic: true,
                    // Every home can switch between primary and qualified host aliases.
                    // Its pre-existing publication cannot be identified from this row.
                  },
                }
              : host.kind === "node" || home?.appServer.connectionClass === "remote"
                ? { exportPolicy: { origin: "federated" as const, automatic: false } }
                : {}),
            ...(session.sourceHomeId ? { sourceHomeId: session.sourceHomeId } : {}),
            ...(name ? { name } : {}),
            ...(session.cwd ? { cwd: session.cwd } : {}),
            status: session.status,
            ...(session.createdAt != null ? { createdAt: session.createdAt } : {}),
            ...(session.updatedAt != null ? { updatedAt: session.updatedAt } : {}),
            ...(session.recencyAt != null ? { recencyAt: session.recencyAt } : {}),
            ...(session.source ? { source: session.source } : {}),
            ...(session.modelProvider ? { modelProvider: session.modelProvider } : {}),
            ...(session.cliVersion ? { cliVersion: session.cliVersion } : {}),
            ...(session.gitBranch ? { gitBranch: session.gitBranch } : {}),
            archived: session.archived,
            ...(session.sessionKey ? { sessionKey: session.sessionKey } : {}),
            // Local adoption opens a supervised binding, which the runtime refuses unless enabled.
            canContinue:
              (local ? supervisionEnabled : host.canContinueCodex === true) && continuable,
            canArchive: local && continuable,
            canOpenTerminal:
              interactive && (local ? localSourceAvailable : host.canOpenTerminalCodex === true),
          };
        }),
        ...(host.nextCursor ? { nextCursor: host.nextCursor } : {}),
        ...(host.error ? { error: host.error } : {}),
        canStartTerminal:
          host.kind === "gateway"
            ? localSourceAvailable && host.hostId === CODEX_LOCAL_SESSION_HOST_ID
            : host.canStartTerminal === true,
      };
    } finally {
      finishTiming();
    }
  };
}

export function registerCodexSessionCatalog(params: {
  api: OpenClawPluginApi;
  bindingStore: CodexAppServerBindingStore;
  control: CodexSessionCatalogControlFactory;
  getPluginConfig: () => unknown;
  getRuntimeConfig: () => OpenClawConfig | undefined;
  resolveRuntimeOptions: CodexTerminalConfigSources["resolveRuntimeOptions"];
}): void {
  const supervisionEnabled = () =>
    readCodexPluginConfig(params.getPluginConfig()).supervision?.enabled === true;
  const catalogHomes = async (agentId: string, allowProcessHomeFallback?: boolean) => {
    const homes = await params.control.homesForAgent(agentId);
    return allowProcessHomeFallback === false
      ? homes.filter((home) => !home.usesProcessHomeFallback)
      : homes;
  };
  const resolveRequestAgentId = (agentId?: string) =>
    resolveSessionAgentIdsStrict({
      config: params.getRuntimeConfig() ?? (params.api.config as OpenClawConfig),
      agentId,
    }).sessionAgentId;
  const bindRequest = async (request: {
    agentId?: string;
    hostId: string;
    sourceHomeId?: string;
    allowProcessHomeFallback?: boolean;
  }) => {
    const agentId = resolveRequestAgentId(request.agentId);
    const source = isLocalCodexCatalogHost(request.hostId)
      ? resolveLocalCatalogHomeForThread({
          homes: [...(await catalogHomes(agentId, request.allowProcessHomeFallback))],
          hostId: request.hostId,
          ...(request.sourceHomeId ? { sourceHomeId: request.sourceHomeId } : {}),
        })
      : undefined;
    return { agentId, source, control: params.control.forRequest(agentId, source) };
  };
  const bindLocalRequest = async (request: Parameters<typeof bindRequest>[0]) => {
    const bound = await bindRequest(request);
    if (!bound.source) {
      throw new CatalogParamsError("Codex session catalog hostId is invalid");
    }
    return { ...bound, source: bound.source };
  };
  const checkUpstreamActivity = upstream.createChecker(params);
  const nodeSnapshots = new CodexCatalogNodeSnapshots();
  const createListOperation: NonNullable<SessionCatalogProvider["createListOperation"]> = (query) =>
    withCatalogListScope(async () => {
      const {
        agentId: requestedAgentId,
        allowProcessHomeFallback,
        allowPartialResults,
        listNodes,
        onHost,
        waitUntil,
        signal,
        sessionEntries,
        ...gatewayQuery
      } = query;
      const agentId = resolveRequestAgentId(requestedAgentId);
      const selectedQuery = readGatewayParams(gatewayQuery);
      const localHomes =
        selectedQuery.hostIds && !selectedQuery.hostIds.some(isLocalCodexCatalogHost)
          ? []
          : [...(await catalogHomes(agentId, allowProcessHomeFallback))];
      const mapHost = catalogHostMapper(
        resolveLocalCodexTerminalExecutable() !== undefined,
        localHomes,
        // Local homes exist only after this config generation parsed; node-only lists skip it.
        localHomes.length > 0 && supervisionEnabled(),
      );
      const operation = createCodexSessionCatalogListOperation({
        agentId,
        bindingStore: params.bindingStore,
        config: params.getRuntimeConfig(),
        runtime: params.api.runtime,
        control: params.control,
        query: selectedQuery,
        listNodes,
        waitUntil,
        signal,
        sessionEntries,
        localHomes,
        allowPartialResults,
        nodeSnapshots,
        ...(onHost ? { onHost: (host: CodexSessionCatalogHost) => onHost(mapHost(host)) } : {}),
      });
      return {
        async next() {
          const step = await operation.next();
          return step.done ? { done: true, hosts: step.hosts.map(mapHost) } : step;
        },
        close: () => operation.close(),
      };
    });
  const provider: SessionCatalogProvider = {
    id: "codex",
    label: "Codex",
    sessionEntryScope: {
      pluginFields: { pluginId: "codex", fields: ["supervision", "sessionCatalog"] },
    },
    supportsProcessHomeIsolation: true,
    automaticExportHosts: async ({ agentId, allowProcessHomeFallback }) =>
      (await catalogHomes(agentId, allowProcessHomeFallback))
        .filter(permitsLocalCatalogExport)
        .map((home) => home.hostId),
    resolveCreateSession: ({ agentId }) =>
      resolveCodexCatalogCreateSession(
        params.api.runtime.modelConfig,
        params.getRuntimeConfig() ?? (params.api.config as OpenClawConfig),
        agentId,
      ),
    list: async ({ exportSource, ...query }) => {
      if (!exportSource) {
        return runCatalogListInline(createListOperation(query));
      }
      const { control, source } = await bindLocalRequest({
        ...exportSource,
        agentId: query.agentId,
        allowProcessHomeFallback: query.allowProcessHomeFallback,
      });
      if (
        !exportSource.sourceHomeId ||
        !permitsLocalCatalogExport(source) ||
        !query.hostIds?.includes(source.hostId)
      ) {
        return [];
      }
      source.assertCurrent();
      query.signal?.throwIfAborted();
      // The existing native action guard validates the managed marker, exact rollout
      // metadata and archive status on the pinned home without enumerating other threads.
      const thread = await control.requireEligibleThread(exportSource.threadId);
      source.assertCurrent();
      query.signal?.throwIfAborted();
      const prepared = projectCodexCatalogNativeThread(thread, sanitizeTerminalText);
      const session = toCatalogSession(prepared, prepared.preview);
      if (!session || session.threadId !== exportSource.threadId) {
        return [];
      }
      const mapHost = catalogHostMapper(false, [source], false);
      return [
        mapHost({
          hostId: source.hostId,
          label: source.label,
          kind: "gateway",
          connected: true,
          sessions: [{ ...session, sourceHomeId: source.sourceHomeId }],
        }),
      ];
    },
    createListOperation,
    read: async (request) => {
      const { agentId, source, control } = await bindRequest(request);
      return await readCodexSessionTranscript({
        agentId,
        runtime: params.api.runtime,
        control,
        hostId: request.hostId,
        threadId: request.threadId,
        sourceHomeId: request.sourceHomeId,
        cursor: request.cursor,
        limit: request.limit ?? DEFAULT_TRANSCRIPT_PAGE_LIMIT,
        ...(source ? { source } : {}),
      });
    },
    continueSession: async (request) => {
      const config = params.getRuntimeConfig();
      if (!config) {
        throw new Error("OpenClaw runtime config is unavailable");
      }
      if (request.hostId.startsWith("node:")) {
        const agentId = resolveRequestAgentId(request.agentId);
        const { continueNodeCodexSession } = await loadNodeContinue();
        return await continueNodeCodexSession({
          agentId,
          api: params.api,
          config,
          hostId: request.hostId,
          threadId: request.threadId,
          sourceHomeId: request.sourceHomeId,
          clientScopes: request.clientScopes,
        });
      }
      if (!isLocalCodexCatalogHost(request.hostId)) {
        throw new CatalogParamsError("Codex session catalog hostId is invalid");
      }
      const { agentId, source, control } = await bindLocalRequest(request);
      source.assertCurrent();
      if (!supervisionEnabled()) {
        throw new CatalogParamsError(
          "Codex supervision is disabled; enable plugins.entries.codex.config.supervision.enabled to continue local sessions",
        );
      }
      let upstreamBaseline: (CodexUpstreamBaseline & { connectionFingerprint: string }) | undefined;
      const { continueLocalCodexSession } = await loadCatalogAdoption();
      const continued = await continueLocalCodexSession({
        agentId,
        api: params.api,
        bindingStore: params.bindingStore,
        config,
        control,
        threadId: request.threadId,
        hostId: source.hostId,
        sourceHomeId: source.sourceHomeId,
        ...(source.hostId === CODEX_LOCAL_SESSION_HOST_ID ? { allowLegacy: true } : {}),
        onContinued: (baseline) => {
          upstreamBaseline = baseline;
        },
      });
      return codexUpstreamContinueResult(continued.sessionKey, request.threadId, upstreamBaseline);
    },
    checkUpstreamActivity: async (probes, policy) => {
      const filtered: typeof probes = [];
      for (const probe of probes) {
        if (
          !isLocalCodexCatalogHost(probe.hostId) ||
          policy?.allowProcessHomeFallback !== false ||
          (await catalogHomes(probe.agentId, false)).some((home) => home.hostId === probe.hostId)
        ) {
          filtered.push(probe);
        }
      }
      return checkUpstreamActivity(filtered);
    },
    archive: async (request) => {
      const runnerConfirmation: unknown = request.confirmNoOtherRunner;
      if (runnerConfirmation !== true) {
        throw new CatalogParamsError(
          "archive requires confirmation that no other runner is active",
        );
      }
      if (!isLocalCodexCatalogHost(request.hostId)) {
        throw new CatalogParamsError("paired-node Codex sessions are view-only");
      }
      const config = params.getRuntimeConfig();
      if (!config) {
        throw new Error("OpenClaw runtime config is unavailable");
      }
      const { agentId, source, control } = await bindLocalRequest(request);
      source.assertCurrent();
      const { archiveLocalCodexSession } = await loadCatalogArchive();
      await archiveLocalCodexSession({
        agentId,
        bindingStore: params.bindingStore,
        config,
        control,
        runtime: params.api.runtime,
        threadId: request.threadId,
        hostId: source.hostId,
        sourceHomeId: source.sourceHomeId,
        ...(source.hostId === CODEX_LOCAL_SESSION_HOST_ID ? { allowLegacy: true } : {}),
      });
      return { ok: true };
    },
    openTerminal: async (request) => {
      const { agentId, source, control } = await bindRequest(request);
      return await openCodexCatalogTerminal({
        api: params.api,
        control,
        getPluginConfig: params.getPluginConfig,
        getRuntimeConfig: params.getRuntimeConfig,
        resolveRuntimeOptions: params.resolveRuntimeOptions,
        ...(source ? { source } : {}),
        ...request,
        agentId,
      });
    },
    startTerminalSession: async (request) => {
      if (!request.nodeId && request.hostId && request.hostId !== CODEX_LOCAL_SESSION_HOST_ID) {
        throw new CatalogParamsError(
          "Codex terminal host is unavailable; select the local machine or a connected node",
        );
      }
      const source = request.nodeId
        ? undefined
        : resolveLocalCatalogHomeForThread({
            homes: [...(await catalogHomes(request.agentId, request.allowProcessHomeFallback))],
            hostId: request.hostId ?? CODEX_LOCAL_SESSION_HOST_ID,
          });
      if (source && source.appServer.start.transport !== "stdio") {
        throw new CatalogParamsError("Native terminal start requires a local Codex source");
      }
      return await startCodexCatalogTerminal({
        getPluginConfig: params.getPluginConfig,
        getRuntimeConfig: params.getRuntimeConfig,
        resolveRuntimeOptions: params.resolveRuntimeOptions,
        ...request,
        source,
      });
    },
  };
  params.api.registerSessionCatalog(provider);
}
