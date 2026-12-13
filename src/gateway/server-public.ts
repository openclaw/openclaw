import type { Result } from "@openclaw/normalization-core/result";
import type { AmbientEnvTriggerPolicy } from "../channels/config-presence.js";
import type { GatewayActiveWorkSnapshot } from "../infra/gateway-active-work.js";
import type { GatewaySuspendHandoffOwner } from "../infra/gateway-suspend-coordinator.js";
import type { GatewayRestartEmitter } from "../infra/restart.js";
import type { GatewayTailscaleIngressEndpoint } from "./ingress-attribution.js";
import type { ChannelAutostartSuppression } from "./server-channels.js";
import type { GatewaySidecarStartupMode } from "./server-sidecar-startup-mode.js";

export type GatewayCloseOptions = {
  /** Run-loop host retains the writer until its final boot outcome is durable. */
  retainSharedState?: boolean;
  reason?: string;
  restartExpectedMs?: number | null;
  /** Identity of the admitted update that owns this restart, when known. */
  updateRunId?: string;
  drainTimeoutMs?: number | null;
  /** Process-owning host only: the process exits after close, releasing native watchers. */
  exitAfterClose?: boolean;
};

type GatewayShutdownBudget = {
  timeoutMs: number;
  reserveMs: number;
  nativeStopBudget: boolean;
};

/** Status adds the live lifecycle observation to the run loop's recorded budget. */
export type GatewayShutdownStatus = GatewayShutdownBudget & {
  activeWork?: Pick<
    GatewayActiveWorkSnapshot["counts"],
    "rootRequests" | "cronRuns" | "sessionMutations" | "terminalPersistence" | "lifecycleWrites"
  >;
  writeCustody?: GatewayActiveWorkSnapshot["writeCustody"];
};

/** A capability for one host iteration; native completion belongs to the host. */
export type GatewayHostLifecycle = {
  /** Present only when this host owns process exit; the identity never crosses RPC. */
  externalRestart?: GatewaySuspendHandoffOwner;
  getShutdownBudget?(): GatewayShutdownBudget | undefined;
  request(
    action: "start" | "stop" | "restart",
    assertCaller: () => void,
  ): Promise<Result<{ outcome: "already-running" | "scheduled" }, string>>;
};

/** Runs resource-owning startup work under the current host's stop-and-cleanup join. */
export type GatewayStartupOperation = <T>(run: (signal: AbortSignal) => Promise<T>) => Promise<T>;

export type GatewayServer = {
  /** Process-local endpoint used by OpenClaw-managed Tailscale proxying. */
  getTailscaleIngressEndpoint: () => GatewayTailscaleIngressEndpoint | undefined;
  /** Fences WebSocket ingress and joins received work and connection cleanup before disposal. */
  close: (opts?: GatewayCloseOptions) => Promise<void>;
  /**
   * Resolves when this generation finishes mandatory sidecar startup and rejects on failure.
   * Closing never forces settlement. Direct callers may safely ignore this pre-handled promise.
   */
  startupSettled: Promise<void>;
};

export type GatewayServerOptions = {
  /** Internal to this startup; supplies a code-warm, unused state-schema inspector. */
  stateSchemaReader?: ReturnType<
    typeof import("../state/openclaw-agent-schema-inspection-worker.js").prestartGatewayStateSchemaReader
  >;
  /** Retained run-loop ownership; direct servers acquire and release their own owner. */
  gatewayStateOwner?: Pick<
    import("../infra/gateway-lock.js").GatewayLockHandle,
    "assertDatabaseAccess" | "markListening"
  >;
  /** Internal, in-memory owner projection captured at Gateway startup. */
  getSecretsStoreOwnerId?: () => string | undefined;
  /** Internal, closure-bound host authority. Direct servers have no native lifecycle owner. */
  hostLifecycle?: GatewayHostLifecycle;
  /** Internal startup ownership; direct callers own their awaited startup work. */
  startupOperation?: GatewayStartupOperation;
  /** Host decision after startup fails; only process-exiting rollback may retain cleanup. */
  exitAfterStartupFailure?: (error: unknown) => boolean;
  /** Exact lifecycle generation projected to connected clients. */
  bootId?: string;
  /** Pending crash lifetimes by physical agent owner, retained until recovery runs. */
  restartResumeWindows?: import("../infra/gateway-boot-lifecycle.js").GatewayRestartResumeWindows;
  /**
   * Bind address policy for the Gateway WebSocket/HTTP server.
   * - loopback: 127.0.0.1
   * - lan: 0.0.0.0
   * - tailnet: bind to the Tailscale IPv4 address (100.64.0.0/10) and local 127.0.0.1
   * - auto: prefer loopback, else LAN
   */
  bind?: import("../config/config.js").GatewayBindMode;
  /**
   * Advanced override for the bind host, bypassing bind resolution.
   * Prefer `bind` unless you really need a specific address.
   */
  host?: string;
  /**
   * If false, do not serve the browser Control UI.
   * Default: config `gateway.controlUi.enabled` (or true when absent).
   */
  controlUiEnabled?: boolean;
  /**
   * If false, do not serve `POST /v1/chat/completions`.
   * Default: config `gateway.http.endpoints.chatCompletions.enabled` (or false when absent).
   */
  openAiChatCompletionsEnabled?: boolean;
  /**
   * If false, do not serve `POST /v1/responses` (OpenResponses API).
   * Default: config `gateway.http.endpoints.responses.enabled` (or false when absent).
   */
  openResponsesEnabled?: boolean;
  /** Override gateway auth configuration (merges with config). */
  auth?: import("../config/config.js").GatewayAuthConfig;
  /** Override gateway Tailscale exposure configuration (merges with config). */
  tailscale?: import("../config/config.js").GatewayTailscaleConfig;
  /** Test-only: override the setup wizard runner. */
  wizardRunner?: import("./server-methods/wizard.js").SetupWizardRunner;
  /** Test-only: override the channel-setup wizard runner (wizard.start flow "channels"). */
  channelWizardRunner?: import("./server-methods/wizard.js").ChannelSetupWizardRunner;
  sidecarStartup?: GatewaySidecarStartupMode;
  /** Internal update rehearsal: load plugins without starting autonomous work. */
  updateCanary?: boolean;
  channelAutostartSuppression?: ChannelAutostartSuppression;
  /** Internal lifecycle callback that re-proves and records crash-loop recovery. */
  tryRecoverChannelAutostartSuppression?: (signal: AbortSignal) => Promise<number | undefined>;
  ambientEnvTriggers?: AmbientEnvTriggerPolicy;
  /** Internal Node process-origin timestamp used only for initial startup tracing. */
  processStartedAt?: number;
  /** Optional startup timestamp used for concise readiness logging. */
  startupStartedAt?: number;
  /**
   * Config snapshot already read by the CLI gateway preflight. Passing it avoids
   * reparsing openclaw.json during server startup.
   */
  startupConfigSnapshotRead?: import("../config/io.js").ReadConfigFileSnapshotWithPluginMetadataResult & {
    databaseEngineSelection?: import("../infra/database-engine/context.js").DatabaseEngineSelection;
  };
  /** Obsolete recovery files selected during preflight, to unlink after readiness. */
  pruneRecoveryImages?: import("../state/state-upgrade-restore.js").StateUpgradeRecoveryCleanup;
  /** Restart request override; direct servers fail closed on restart-required reloads. */
  hotReloadRecovery?: GatewayRestartEmitter;
};
