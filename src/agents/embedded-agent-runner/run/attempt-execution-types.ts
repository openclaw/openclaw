import type { ContextEngine } from "../../../context-engine/types.js";
import type { DiagnosticTraceContext } from "../../../infra/diagnostic-trace-context.js";
import type { AgentTool } from "../../runtime/index.js";
import type { SettingsManager } from "../../sessions/settings-manager.js";
import type { prepareEmbeddedAttemptBootstrap } from "./attempt-bootstrap-prepare.js";
import type { prepareEmbeddedAttemptBundleTools } from "./attempt-bundle-tools.js";
import type { createPromptBuildToolPolicy } from "./attempt-prompt-support.js";
import type { prepareEmbeddedAttemptSessionRuntime } from "./attempt-session-runtime-prepare.js";
import type { EmbeddedAttemptSetup } from "./attempt-setup.js";
import type { prepareEmbeddedAttemptStream } from "./attempt-stream-prepare.js";
import type { prepareEmbeddedAttemptSystemPrompt } from "./attempt-system-prompt-prepare.js";
import type { prepareEmbeddedAttemptToolCatalog } from "./attempt-tool-catalog.js";
import type { prepareEmbeddedAttemptToolBase } from "./attempt-tool-prepare.js";
import type { prepareEmbeddedAttemptTranscriptLifecycle } from "./attempt-transcript-lifecycle-prepare.js";
import type { EmbeddedRunAttemptInternalParams } from "./internal-params.js";
import type {
  EmbeddedAttemptExecutionState,
  EmbeddedAttemptExternalAbortController,
  EmbeddedRunAttemptParams,
} from "./types.js";

type Prepared<T extends (...args: never[]) => unknown> = Awaited<ReturnType<T>>;
type PreparedTranscriptLifecycle = Prepared<typeof prepareEmbeddedAttemptTranscriptLifecycle>;

export type EmbeddedAttemptExecutionPhaseInput = {
  attempt: EmbeddedRunAttemptInternalParams;
  activeContextEngine?: ContextEngine;
  agentDir: string;
  isRawModelRun: boolean;
  resolveActiveContextEnginePluginId: () => string | undefined;
  runAbortController: AbortController;
  externalAbortController: Pick<
    EmbeddedAttemptExternalAbortController,
    "setCompactionState" | "setRunAbort"
  >;
  prepared: {
    bootstrap: Prepared<typeof prepareEmbeddedAttemptBootstrap>;
    bundleTools: Prepared<typeof prepareEmbeddedAttemptBundleTools>;
    providerRetry: ReturnType<SettingsManager["getProviderRetrySettings"]>;
    sessionRuntime: Prepared<typeof prepareEmbeddedAttemptSessionRuntime>;
    systemPrompt: Prepared<typeof prepareEmbeddedAttemptSystemPrompt>;
    toolBase: Prepared<typeof prepareEmbeddedAttemptToolBase>;
    toolCatalog: Awaited<ReturnType<typeof prepareEmbeddedAttemptToolCatalog>>;
    promptToolPolicy: ReturnType<
      typeof createPromptBuildToolPolicy<AgentTool, AgentTool, AgentTool>
    >;
  };
  sessionLock: Pick<
    PreparedTranscriptLifecycle,
    | "compactionTimeoutMs"
    | "assertCronRootCurrent"
    | "ownedTranscriptWriteContext"
    | "withOwnedTranscriptWrite"
  >;
  setup: Pick<
    EmbeddedAttemptSetup,
    | "effectiveCwd"
    | "effectiveFsWorkspaceOnly"
    | "effectiveWorkspace"
    | "emitPrepStageSummary"
    | "prepStages"
    | "sandbox"
    | "sandboxRuntime"
    | "sandboxSessionKey"
    | "sessionAgentId"
  > &
    Partial<Pick<EmbeddedAttemptSetup, "recordPrepWait">>;
  diagnostics: {
    diagnosticTrace: DiagnosticTraceContext;
    runTrace: DiagnosticTraceContext;
  };
  state: EmbeddedAttemptExecutionState;
  lifecycle: {
    applyPermissionMode?: (
      mode: NonNullable<EmbeddedRunAttemptParams["permissionMode"]> | null,
      revokeApprovals: () => void,
    ) => Promise<void>;
    readYieldState: () => {
      yieldAbortSettled: Promise<void> | null;
      yieldDetected: boolean;
      yieldMessage: string | null;
      yieldAcknowledgment?: string;
      yieldMessageWaitRegistered?: boolean;
      yieldExecWakeArmed?: boolean;
    };
    yieldForCommandExit?: () => boolean;
    setToolSearchCatalogExecutor: (
      executor: ReturnType<typeof prepareEmbeddedAttemptStream>["toolSearchCatalogExecutor"],
    ) => void;
  };
};
