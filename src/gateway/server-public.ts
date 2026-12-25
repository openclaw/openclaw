import type { Result } from "@openclaw/normalization-core/result";
import type { AmbientEnvTriggerPolicy } from "../channels/config-presence.js";
import type { GatewayActiveWorkSnapshot } from "../infra/gateway-active-work.js";
import type { GatewaySuspendHandoffOwner } from "../infra/gateway-suspend-coordinator.js";
import type { GatewayRestartEmitter } from "../infra/restart.js";
import type { GatewayTailscaleIngressEndpoint } from "./ingress-attribution.js";
import type { ChannelAutostartSuppression } from "./server-channels.js";
import type { GatewaySidecarStartupMode } from "./server-sidecar-startup-mode.js";

export type GatewayCloseOptions = {
  retainSharedState?: boolean;
  reason?: string;
  restartExpectedMs?: number | null;
  updateRunId?: string;
  drainTimeoutMs?: number | null;
  exitAfterClose?: boolean;
};

type GatewayShutdownBudget = {
  timeoutMs: number;
  reserveMs: number;
  nativeStopBudget: boolean;
};

export type GatewayShutdownStatus = GatewayShutdownBudget & {
  activeWork?: Pick<
    GatewayActiveWorkSnapshot["counts"],
    "rootRequests" | "cronRuns" | "sessionMutations" | "terminalPersistence" | "lifecycleWrites"
  >;
  writeCustody?: GatewayActiveWorkSnapshot["writeCustody"];
};

export type GatewayHostLifecycle = {
  externalRestart?: GatewaySuspendHandoffOwner;
  getShutdownBudget?(): GatewayShutdownBudget | undefined;
  request(
    action: "start" | "stop" | "restart",
    assertCaller: () => void,
  ): Promise<Result<{ outcome: "already-running" | "scheduled" }, string>>;
};

export type GatewayStartupOperation = <T>(run: (signal: AbortSignal) => Promise<T>) => Promise<T>;

export type GatewayServer = {
  getTailscaleIngressEndpoint: () => GatewayTailscaleIngressEndpoint | undefined;
  close: (opts?: GatewayCloseOptions) => Promise<void>;
  startupSettled: Promise<void>;
};

export type GatewayServerOptions = {
  openClawIdAuthority?: import("./openclaw-id/live-authority.js").LiveAuthorityInputs;
  dangerouslyAllowWorkerMessagesAsUser?: string;
  stateSchemaReader?: ReturnType<
    typeof import("../state/openclaw-agent-schema-inspection-worker.js").prestartGatewayStateSchemaReader
  >;
  gatewayStateOwner?: Pick<
    import("../infra/gateway-lock.js").GatewayLockHandle,
    "assertDatabaseAccess" | "markListening"
  >;
  getSecretsStoreOwnerId?: () => string | undefined;
  hostLifecycle?: GatewayHostLifecycle;
  startupOperation?: GatewayStartupOperation;
  exitAfterStartupFailure?: (error: unknown) => boolean;
  bootId?: string;
  restartResumeWindows?: import("../infra/gateway-boot-lifecycle.js").GatewayRestartResumeWindows;
  bind?: import("../config/config.js").GatewayBindMode;
  host?: string;
  controlUiEnabled?: boolean;
  openAiChatCompletionsEnabled?: boolean;
  openResponsesEnabled?: boolean;
  auth?: import("../config/config.js").GatewayAuthConfig;
  tailscale?: import("../config/config.js").GatewayTailscaleConfig;
  wizardRunner?: import("./server-methods/wizard.js").SetupWizardRunner;
  channelWizardRunner?: import("./server-methods/wizard.js").ChannelSetupWizardRunner;
  sidecarStartup?: GatewaySidecarStartupMode;
  updateCanary?: boolean;
  channelAutostartSuppression?: ChannelAutostartSuppression;
  tryRecoverChannelAutostartSuppression?: (signal: AbortSignal) => Promise<number | undefined>;
  ambientEnvTriggers?: AmbientEnvTriggerPolicy;
  processStartedAt?: number;
  startupStartedAt?: number;
  startupConfigSnapshotRead?: import("../config/io.js").ReadConfigFileSnapshotWithPluginMetadataResult & {
    databaseEngineSelection?: import("../infra/database-engine/context.js").DatabaseEngineSelection;
  };
  pruneRecoveryImages?: import("../state/state-upgrade-restore.js").StateUpgradeRecoveryCleanup;
  hotReloadRecovery?: GatewayRestartEmitter;
};
