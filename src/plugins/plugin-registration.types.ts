import type { IncomingMessage, ServerResponse } from "node:http";
import type { Duplex } from "node:stream";
import type { Result } from "@openclaw/normalization-core/result";
import type { Command } from "commander";
import type { MessageReceipt } from "../channels/message/types.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { ApprovalScope } from "../infra/approval-scope.js";
import type { InternalDiagnosticEventInterest } from "../infra/diagnostic-event-listener-presence.js";
import type {
  DiagnosticEventPrivateData,
  DiagnosticEventInput,
  DiagnosticEventMetadata,
  DiagnosticEventPayload,
} from "../infra/diagnostic-events.js";
import type { DiagnosticTracePropagationBridge as DiagnosticTracePropagationBridgeContract } from "../infra/diagnostic-trace-propagation.js";
import type { SecurityAuditFinding } from "../security/audit.types.js";
import type { DeliveryContext } from "../utils/delivery-context.types.js";
import type { PluginLogger } from "./logger-types.js";
import type { PluginManifestCliCommand } from "./manifest-types.js";
import type { PluginServiceSchedulerV1 } from "./service-scheduler.types.js";
import type { OpenClawPluginNodeWorkspace } from "./types.node-host.js";

export type { PluginServiceSchedulerV1 } from "./service-scheduler.types.js";

export type PluginInteractiveRegistration<
  TContext = unknown,
  TChannel extends string = string,
  TResult = {
    handled?: boolean;
  } | void,
> = {
  channel: TChannel;
  namespace: string;
  handler: (ctx: TContext) => Promise<TResult> | TResult;
};

export type PluginInteractiveHandlerRegistration = PluginInteractiveRegistration;

export type OpenClawPluginHttpRouteAuth = "gateway" | "plugin";
export type OpenClawPluginHttpRouteMatch = "exact" | "prefix";
export type OpenClawPluginGatewayRuntimeScopeSurface = "write-default" | "trusted-operator";

export type OpenClawPluginHttpRouteHandler = (
  req: IncomingMessage,
  res: ServerResponse,
) => Promise<boolean | void> | boolean | void;

export type OpenClawPluginHttpRouteUpgradeHandler = (
  req: IncomingMessage,
  socket: Duplex,
  head: Buffer,
) => Promise<boolean | void> | boolean | void;

export type OpenClawPluginHttpRouteParams = {
  path: string;
  handler: OpenClawPluginHttpRouteHandler;
  handleUpgrade?: OpenClawPluginHttpRouteUpgradeHandler;
  auth: OpenClawPluginHttpRouteAuth;
  match?: OpenClawPluginHttpRouteMatch;
  gatewayRuntimeScopeSurface?: OpenClawPluginGatewayRuntimeScopeSurface;
  nodeCapability?: {
    surface: string;
    ttlMs?: number;
  };
  replaceExisting?: boolean;
};

export type WidgetPresenterContext = Readonly<{
  messageChannel?: string;
  accountId?: string;
  deliveryContext?: Readonly<DeliveryContext>;
  nativeChannelId?: string;
  currentChannelId?: string;
  currentMessagingTarget?: string;
  currentMessageId?: string;
  sessionKey?: string;
}>;

export type WidgetPresenterDocument = Readonly<{
  kind: "html";
  html: string;
  source: string;
  hostedUrl?: string;
}>;

export type WidgetPresentationError =
  | { code: "no_eligible_node"; message: string }
  | { code: "node_error"; message: string; nodeId?: string }
  | { code: "unavailable"; message: string }
  | { code: "presentation_error"; message: string };

export type WidgetPresentationSuccess =
  | { kind: "node"; nodeId: string; nodeName?: string }
  | {
      kind: "message";
      receipt: MessageReceipt;
      updated?: boolean;
      notes?: readonly string[];
    };

export type WidgetPresenter = {
  description: string;
  availability: (
    context: WidgetPresenterContext,
  ) => Promise<Result<{ available: true }, WidgetPresentationError>>;
  present: (params: {
    document: WidgetPresenterDocument;
    title: string;
    name: string;
    state?: string;
    context: WidgetPresenterContext;
  }) => Promise<Result<WidgetPresentationSuccess, WidgetPresentationError>>;
} & (
  | {
      target: "node_panel";
      match?: never;
      capabilities?: never;
    }
  | {
      target: "current_channel";
      match: (context: WidgetPresenterContext) => boolean;
      capabilities: Readonly<{
        sourceKinds: readonly string[];
        maxSourceBytes?: number;
        authoringGuidance?: string;
        state?: Readonly<{ maxBytes: number; description: string }>;
      }>;
    }
);

export type OpenClawPluginCliContext = {
  program: Command;
  parentPath: readonly string[];
  config: OpenClawConfig;
  workspaceDir?: string;
  logger: PluginLogger;
};

export type OpenClawPluginCliRegistrar = (ctx: OpenClawPluginCliContext) => void | Promise<void>;

type OpenClawPluginCliCommandDescriptor = PluginManifestCliCommand;

export type OpenClawPluginCliRootCommandDescriptor = OpenClawPluginCliCommandDescriptor & {
  machineOutput?: (params: { argv: readonly string[]; stdoutIsTTY: boolean }) => boolean;
};

export type OpenClawPluginCliRegistrationOptions =
  | {
      parentPath?: readonly [];
      commands?: readonly string[];
      descriptors?: readonly OpenClawPluginCliRootCommandDescriptor[];
    }
  | {
      parentPath?: readonly string[];
      commands?: readonly string[];
      descriptors?: readonly OpenClawPluginCliCommandDescriptor[];
    };

export type OpenClawPluginNodeCliFeatureOptions = {
  commands?: string[];
  descriptors?: OpenClawPluginCliCommandDescriptor[];
};

export type OpenClawPluginReloadRegistration = {
  restartPrefixes?: string[];
  hotPrefixes?: string[];
  noopPrefixes?: string[];
};

export type {
  OpenClawPluginNodeHostCommand,
  OpenClawPluginNodeHostCommandAvailabilityContext,
  OpenClawPluginNodeHostCommandIo,
} from "./types.node-host.js";

export type OpenClawPluginNodeInvokeTransportResult =
  | {
      ok: true;
      payload?: unknown;
      payloadJSON?: string | null;
    }
  | {
      ok: false;
      code?: string;
      message: string;
      details?: Record<string, unknown>;
    };

type OpenClawPluginNodeInvokeApprovalDecision = "allow-once" | "allow-always" | "deny";

export type OpenClawPluginNodeInvokePolicyContext = {
  runId?: string;
  toolCallId?: string;
  nodeId: string;
  command: string;
  params: unknown;
  timeoutMs?: number;
  idempotencyKey?: string;
  config: OpenClawConfig;
  pluginConfig?: Record<string, unknown>;
  node?: {
    nodeId: string;
    displayName?: string;
    platform?: string;
    deviceFamily?: string;
    caps?: string[];
    commands?: string[];
  };
  client?: {
    connId?: string;
    scopes?: string[];
  } | null;
  risk?: {
    level: "ordinary" | "high";
    family: string;
  };
  approvals?: {
    request: (input: {
      title: string;
      description: string;
      scope?: ApprovalScope;
      severity?: "info" | "warning" | "critical";
      toolName?: string;
      toolCallId?: string;
      agentId?: string;
      sessionKey?: string;
      allowedDecisions?: readonly OpenClawPluginNodeInvokeApprovalDecision[];
      timeoutMs?: number;
    }) => Promise<{
      id?: string;
      decision?: OpenClawPluginNodeInvokeApprovalDecision | null;
      reviewerId?: string;
    }>;
  };
  invokeNodeWithSessionFull?: (input: {
    workspace: OpenClawPluginNodeWorkspace;
    createParams: () => unknown;
  }) => Promise<OpenClawPluginNodeInvokeTransportResult | undefined>;
  invokeNode: (input?: {
    params?: unknown;
    workspace?: OpenClawPluginNodeWorkspace;
    timeoutMs?: number;
    idempotencyKey?: string;
  }) => Promise<OpenClawPluginNodeInvokeTransportResult>;
};

export type OpenClawPluginNodeInvokePolicyResult =
  | Extract<OpenClawPluginNodeInvokeTransportResult, { ok: true }>
  | (Extract<OpenClawPluginNodeInvokeTransportResult, { ok: false }> & {
      unavailable?: boolean;
    });

export type OpenClawPluginNodeInvokePolicy = {
  commands: string[];
  allowLocalMcpTool?: (ctx: {
    nodeId: string;
    server: string;
    tool: string;
    pluginConfig?: Record<string, unknown>;
  }) => boolean;
  defaultPlatforms?: Array<"ios" | "android" | "macos" | "windows" | "linux" | "unknown">;
  dangerous?: boolean;
  standingApproval?: {
    kind: "placement";
    scope: string;
  };
  foregroundRestrictedOnIos?: boolean;
  classifyRisk?: (
    ctx: Pick<OpenClawPluginNodeInvokePolicyContext, "command" | "params">,
  ) => NonNullable<OpenClawPluginNodeInvokePolicyContext["risk"]>;
  handle: (
    ctx: OpenClawPluginNodeInvokePolicyContext,
  ) => Promise<OpenClawPluginNodeInvokePolicyResult> | OpenClawPluginNodeInvokePolicyResult;
};

export type OpenClawPluginSecurityAuditContext = {
  config: OpenClawConfig;
  sourceConfig: OpenClawConfig;
  env: NodeJS.ProcessEnv;
  stateDir: string;
  configPath: string;
};

export type OpenClawPluginSecurityAuditCollector = (
  ctx: OpenClawPluginSecurityAuditContext,
) => SecurityAuditFinding[] | Promise<SecurityAuditFinding[]>;

export type OpenClawGatewayDiscoveryAdvertiseContext = {
  machineDisplayName: string;
  gatewayPort: number;
  gatewayTlsEnabled: boolean;
  gatewayTlsFingerprintSha256?: string;
  gatewayDirectReachable: boolean;
  tailnetDns?: string;
  sshPort?: number;
  cliPath?: string;
  minimal: boolean;
};

export type OpenClawGatewayDiscoveryService = {
  id: string;
  advertise: (
    ctx: OpenClawGatewayDiscoveryAdvertiseContext,
  ) => void | Promise<void | { stop?: () => void | Promise<void> }>;
};

export type OpenClawPluginServiceHealth = {
  reportFailure: (error: unknown) => void;
  clearFailure: () => void;
};

export type OpenClawPluginServiceContext = {
  config: OpenClawConfig;
  workspaceDir?: string;
  stateDir: string;
  logger: PluginLogger;
  serviceHealth?: OpenClawPluginServiceHealth;
  catalogExports?: import("./service-catalog-exports.js").PluginServiceCatalogExports;
  scheduler?: PluginServiceSchedulerV1;
  controlUiIngress?: import("./gateway-ingress.types.js").GatewayControlUiIngressFactoryV2;
  getCron?: () =>
    | (import("./hook-gateway.types.js").PluginHookGatewayCronService & {
        readEventSources?: () => Promise<
          import("../cron/event-source.js").CronEventSourceSnapshot[]
        >;
        runEvent?: (
          id: string,
          input: Omit<import("../cron/event-source.js").CronEventRunOptions, "commitGuard"> & {
            assertCurrent: () => void;
          },
        ) => Promise<import("../cron/event-source.js").CronEventRunResult>;
        enqueueRun?: (
          id: string,
          mode?: import("../cron/service/state.js").CronRunMode,
        ) => Promise<import("../cron/service-contract.js").CronServiceRunResult>;
      })
    | undefined;
  mcpEvents?: {
    prepareSource: (input: {
      jobId: string;
      sourceIdentity: string;
      serverName: string;
    }) => Promise<{
      accountId: string;
      principalId: string;
      assertCurrent: () => void;
      revalidate: () => Promise<void>;
      request: (
        method: "server/discover" | "events/list" | "events/subscribe",
        params: Record<string, unknown>,
        signal: AbortSignal,
        inputSchema?: unknown,
      ) => Promise<unknown>;
      unsubscribe: (signal: AbortSignal, inputSchema?: unknown) => Promise<unknown>;
      dispose: () => void;
    }>;
  };
  invokeNode?: (
    params: Omit<
      Parameters<import("./runtime/types.js").PluginRuntime["nodes"]["invoke"]>[0],
      "scopes"
    >,
  ) => Promise<unknown>;
  openNodeDuplex?: (
    params: Omit<
      Parameters<import("./runtime/types.js").PluginRuntime["nodes"]["openDuplex"]>[0],
      "scopes"
    > & { assertCurrent?: () => void },
  ) => ReturnType<import("./runtime/types.js").PluginRuntime["nodes"]["openDuplex"]>;
  gatewayEvents?: import("./gateway-events.js").OpenClawPluginGatewayEvents;
  startupTrace?: {
    detail?: (name: string, metrics: ReadonlyArray<readonly [string, number | string]>) => void;
    measure: <T>(name: string, run: () => T | Promise<T>) => Promise<T>;
  };
  internalDiagnostics?: {
    collectAgentCleanupMetrics?: typeof import("../infra/agent-cleanup-metrics.js").collectAgentCleanupMetrics;
    collectAgentRunRegistryMetrics?: typeof import("../infra/agent-run-registry-state.js").collectAgentRunRegistryMetrics;
    readTurnObjectCensus?: typeof import("../infra/turn-object-census.js").readTurnObjectCensus;
    collectOutboundHttpBodyMetrics?: () => {
      read: typeof import("../infra/net/outbound-http-body-metrics.js").getOutboundHttpBodyMetrics;
      stop: () => void;
    };
    onGatewayWsMetrics?: (
      listener: import("../infra/gateway-ws-metrics.js").GatewayWsMetricsListener,
    ) => () => void;
    onWorkerRequestMetrics?: (
      listener: import("../infra/worker-request-diagnostics.js").WorkerRequestMetricsListener,
    ) => () => void;
    onPluginMetrics?: (listener: import("./plugin-metrics.js").PluginMetricsListener) => () => void;
    getRuntimeIdentity?: () => { processInstanceId: string; buildId?: string };
    onGatewayWorkMetrics?: (
      listener: (
        snapshot: import("../infra/gateway-work-metrics.js").GatewayWorkMetricsSnapshot | undefined,
      ) => void,
    ) => () => void;
    emit: (event: DiagnosticEventInput, privateData?: DiagnosticEventPrivateData) => void;
    onEvent: (
      listener: (
        event: DiagnosticEventPayload,
        metadata: DiagnosticEventMetadata,
        privateData: DiagnosticEventPrivateData,
      ) => void,
      filter?: InternalDiagnosticEventInterest<DiagnosticEventPayload["type"]>,
      options?: { includePrivateData?: boolean },
    ) => () => void;
    registerTracePropagationBridge?: (
      bridge: DiagnosticTracePropagationBridgeContract<
        DiagnosticEventPayload,
        DiagnosticEventMetadata
      >,
    ) => () => void;
  };
};

export type OpenClawPluginService = {
  apiVersion?: 1;
  id: string;
  validateCronEventOptions?: (options: Readonly<Record<string, unknown>>) => undefined;
  catalogExports?: { allowlistPath: readonly string[] };
  reload?: { configPrefixes: readonly string[] };
  start: (ctx: OpenClawPluginServiceContext) => void | Promise<void>;
  stop?: (ctx: OpenClawPluginServiceContext) => void | Promise<void>;
};

export type OpenClawPluginServiceContextV2 = OpenClawPluginServiceContext & {
  scheduler: PluginServiceSchedulerV1;
};

export type OpenClawPluginServiceV2 = Omit<
  OpenClawPluginService,
  "apiVersion" | "start" | "stop"
> & {
  apiVersion: 2;
  start: (ctx: OpenClawPluginServiceContextV2) => void | Promise<void>;
  stop?: (ctx: OpenClawPluginServiceContextV2) => void | Promise<void>;
};

export type OpenClawPluginChannelRegistration<
  Plugin extends import("../channels/plugins/types.plugin.js").AnyChannelPlugin =
    import("../channels/plugins/types.plugin.js").ChannelPlugin,
> = {
  plugin: Plugin;
};

export type PluginRegistrationMode =
  | "full"
  | "discovery"
  | "tool-discovery"
  | "setup-only"
  | "setup-runtime"
  | "cli-metadata"
  | "memory-backend";

export type {
  PluginServiceSessionWorkV1,
  PluginServiceSessionWorkContextV1,
} from "./service-session-work.types.js";

export type OpenClawPluginServiceContextV3 = OpenClawPluginServiceContextV2 & {
  sessionWork: import("./service-session-work.types.js").PluginServiceSessionWorkV1;
};

export type OpenClawPluginServiceV3 = Omit<
  OpenClawPluginService,
  "apiVersion" | "start" | "stop"
> & {
  apiVersion: 3;
  start: (ctx: OpenClawPluginServiceContextV3) => void | Promise<void>;
  stop?: (ctx: OpenClawPluginServiceContextV3) => void | Promise<void>;
};
