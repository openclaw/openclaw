import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import type {
  QaEvidenceOccurrence,
  QaEvidenceRttMeasurement,
  QaEvidenceTiming,
  QaEvidenceSummaryV3Json,
} from "./evidence-summary.js";
import type { QaCliBackendAuthMode, QaGatewayChildCommand } from "./gateway-child.js";
import type { QaLabServerHandle, QaLabServerStartParams } from "./lab-server.types.js";
import type { QaProviderMode } from "./model-selection.js";
import type { QaThinkingLevel } from "./qa-gateway-config.js";
import type {
  QaTransportAdapterFactory,
  QaTransportFactoryContext,
  QaTransportId,
} from "./qa-transport-registry.js";
import type { QaReportCheck } from "./report.js";
import type { QaRuntimeSelection, RuntimeId } from "./runtime-id.js";
import type { RuntimeParityCell, RuntimeParityResult } from "./runtime-parity.types.js";
import type { QaSeedScenarioWithSource } from "./scenario-catalog.js";
import type { QaScorecardChannelDriver, QaScorecardEvidenceMode } from "./scorecard-taxonomy.js";
import type { QaSuiteRoundTripProbe } from "./suite-round-trip.js";
import type { QaSuiteRuntimeEnv } from "./suite-runtime-types.js";

export type QaSuiteStepOutcome = {
  details?: string;
  timing?: QaEvidenceTiming;
  rttMeasurement?: QaEvidenceRttMeasurement;
};

export type QaSuiteStep = {
  name: string;
  run: () => Promise<QaSuiteStepOutcome | void>;
};

export type QaSuiteScenarioResult = QaReportCheck &
  QaSuiteStepOutcome & {
    // The lifecycle owner carries this through retries and post-run checks.
    evidenceOccurrenceId?: string;
    // Canonical fixture identity is separate from redacted diagnostic text.
    runtimeParitySessionKeys?: readonly string[];
    restartTrace?: {
      failedAction?: { id: string; kind: "assertion" | "action" };
      turn: "before-inbound" | "pending-checkpoint" | "session-model-output" | "unknown";
    };
    steps: QaReportCheck[];
    modelSwitchEvidence?: Record<string, unknown>;
    runtimeParity?: RuntimeParityResult;
  };

export type QaSuiteEnvironment = {
  lab: QaLabServerHandle;
  runtimeId: RuntimeId;
  webSessionIds: Set<string>;
} & QaSuiteRuntimeEnv;

export type QaSuiteStartLabFn = (params?: QaLabServerStartParams) => Promise<QaLabServerHandle>;

export function rejectRemovedQaChannelDriverSelection(value: unknown): void {
  if (
    typeof value === "object" &&
    value !== null &&
    Object.hasOwn(value, "channelDriverSelection")
  ) {
    throw new TypeError(
      "channelDriverSelection was removed; pass channelDriver with channelId for suite runs or channel for summaries",
    );
  }
}

export type QaSuiteRunParams = {
  adapterOptions?: QaTransportFactoryContext["adapterOptions"];
  adapterFactories?: readonly QaTransportAdapterFactory[];
  channelId?: string;
  evidenceMode?: QaScorecardEvidenceMode;
  evidenceAnchors?: readonly QaEvidenceOccurrence[];
  // Only the current parent invocation supplies captured retry/child evidence.
  evidenceContinuation?: QaEvidenceSummaryV3Json;
  // Parents retain child observations even when result publication later throws.
  onEvidence?: (summary: QaEvidenceSummaryV3Json) => void;
  repoRoot?: string;
  sutOpenClawCommand?: QaGatewayChildCommand;
  mutateConfig?: (cfg: OpenClawConfig) => OpenClawConfig;
  outputDir?: string;
  providerMode?: QaProviderMode;
  transportId?: QaTransportId;
  channelDriver?: QaScorecardChannelDriver;
  primaryModel?: string;
  alternateModel?: string;
  fastMode?: boolean;
  failFast?: boolean;
  thinkingDefault?: QaThinkingLevel;
  claudeCliAuthMode?: QaCliBackendAuthMode;
  scenarioIds?: string[];
  scenarioDefinitions?: QaSeedScenarioWithSource[];
  lab?: QaLabServerHandle;
  startLab?: QaSuiteStartLabFn;
  concurrency?: number;
  enabledPluginIds?: string[];
  controlUiEnabled?: boolean;
  transportReadyTimeoutMs?: number;
  workerStartStaggerMs?: number;
  forcedRuntime?: RuntimeId;
  runtimeSelection?: QaRuntimeSelection;
  runtimePair?: [RuntimeId, RuntimeId];
  captureRuntimeParityCell?: boolean;
  roundTripProbe?: QaSuiteRoundTripProbe;
  // Unified suite partitions consume child evidence in memory; only the
  // parent should write the aggregate qa-evidence.json artifact.
  writeEvidenceFile?: boolean;
};

export type QaSuiteResult = {
  evidence: QaEvidenceSummaryV3Json;
  outputDir: string;
  evidencePath: string;
  reportPath: string;
  summaryPath: string;
  report: string;
  scenarios: QaSuiteScenarioResult[];
  startedScenarioIds: string[];
  watchUrl: string;
  runtimeParityCell?: RuntimeParityCell;
};

export type QaSuiteRunner = (params?: QaSuiteRunParams) => Promise<QaSuiteResult>;
export type QaSuiteScenarioRunner = (
  env: QaSuiteEnvironment,
  scenario: QaSeedScenarioWithSource,
) => Promise<QaSuiteScenarioResult>;

export type QaSuiteResolvedRunContext = {
  startedAt: Date;
  repoRoot: string;
  outputDir: string;
  transportId: QaTransportId;
  selectedScenarios: QaSeedScenarioWithSource[];
  providerMode: QaProviderMode;
  primaryModel: string;
  alternateModel: string;
  fastMode: boolean;
  channelDriver?: QaScorecardChannelDriver;
  enabledPluginIds: string[];
  gatewayConfigPatches: ReturnType<
    typeof import("./suite-planning.js").collectQaSuiteGatewayConfigPatches
  >;
  gatewayRuntimeOptions: ReturnType<
    typeof import("./suite-planning.js").collectQaSuiteGatewayRuntimeOptions
  >;
  concurrency: number;
  progressEnabled: boolean;
  gatewayHeapCheckpointsEnabled: boolean;
};
