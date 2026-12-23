import type { AgentHarnessRuntimeArtifactBinding } from "openclaw/plugin-sdk/agent-harness-runtime";
import type { CodexAppServerClient } from "./client.js";
import type { CodexNativeHookRelay } from "./native-hook-relay.js";
import type { codexNativeSubagentMonitorRuntime } from "./native-subagent-monitor.js";
import type { CodexSandboxPolicy, CodexTurnEnvironmentParams } from "./protocol.js";
import type { CodexSandboxExecEnvironment } from "./sandbox-exec-server.js";
import type { CodexAppServerThreadLifecycleBinding } from "./thread-lifecycle-types.js";
import type { CodexAppServerTurnRouter, CodexThreadRouteReservation } from "./turn-router.js";

type AttemptResourceState = {
  runtimeArtifact: AgentHarnessRuntimeArtifactBinding | undefined;
  turnRoute: CodexThreadRouteReservation | undefined;
  routeActivated: boolean;
  detachRouteAbort: () => void;
  trajectoryEndRecorded: boolean;
  nativeHookRelay: CodexNativeHookRelay | undefined;
  nativeSubagentMonitor:
    | Awaited<ReturnType<typeof codexNativeSubagentMonitorRuntime.register>>
    | undefined;
  runtimeContinuationStarted: boolean;
  releaseSharedClientLease: (() => void) | undefined;
  startupClientUnsafe: boolean;
  turnStartAttempted: boolean;
  nativeSettlementExpired: boolean;
  sharedCodexClientRetiredForOneShotCleanup: boolean;
  client: CodexAppServerClient | undefined;
  thread: CodexAppServerThreadLifecycleBinding | undefined;
  turnRouter: CodexAppServerTurnRouter | undefined;
  sandboxExecEnvironment: CodexSandboxExecEnvironment | undefined;
  executionDisconnectError: Error | undefined;
  releaseInferenceContext: (() => void) | undefined;
  codexEnvironmentSelection: CodexTurnEnvironmentParams[] | undefined;
  codexExecutionCwd: string;
  codexSandboxPolicy: CodexSandboxPolicy | undefined;
  restartContextEngineCodexThread:
    | (() => Promise<CodexAppServerThreadLifecycleBinding>)
    | undefined;
};

export function createAttemptResourceState(effectiveCwd: string): AttemptResourceState {
  return {
    runtimeArtifact: undefined,
    turnRoute: undefined,
    routeActivated: false,
    detachRouteAbort: () => undefined,
    trajectoryEndRecorded: false,
    nativeHookRelay: undefined,
    nativeSubagentMonitor: undefined,
    runtimeContinuationStarted: false,
    releaseSharedClientLease: undefined,
    startupClientUnsafe: false,
    turnStartAttempted: false,
    nativeSettlementExpired: false,
    sharedCodexClientRetiredForOneShotCleanup: false,
    client: undefined,
    thread: undefined,
    turnRouter: undefined,
    sandboxExecEnvironment: undefined,
    executionDisconnectError: undefined,
    releaseInferenceContext: undefined,
    codexEnvironmentSelection: undefined,
    codexExecutionCwd: effectiveCwd,
    codexSandboxPolicy: undefined,
    restartContextEngineCodexThread: undefined,
  };
}
