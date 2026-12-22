import type { AgentHarnessRuntimeArtifactBinding } from "openclaw/plugin-sdk/agent-harness-runtime";
import type { CodexAppServerClient } from "./client.js";
import type { CodexNativeHookRelay } from "./native-hook-relay.js";
import type { codexNativeSubagentMonitorRuntime } from "./native-subagent-monitor.js";
import type { CodexSandboxPolicy, CodexTurnEnvironmentParams } from "./protocol.js";
import type { CodexSandboxExecEnvironment } from "./sandbox-exec-server.js";
import type { CodexAppServerThreadLifecycleBinding } from "./thread-lifecycle-types.js";
import type { CodexAppServerTurnRouter, CodexThreadRouteReservation } from "./turn-router.js";
export function createAttemptResourceState(effectiveCwd: string) {
  const initialResourceState: {
    client: CodexAppServerClient | undefined;
    thread: CodexAppServerThreadLifecycleBinding | undefined;
    turnRouter: CodexAppServerTurnRouter | undefined;
    sandboxExecEnvironment: CodexSandboxExecEnvironment | undefined;
    executionDisconnectError: Error | undefined;
    releaseInferenceContext: (() => void) | undefined;
  } = {
    client: undefined,
    thread: undefined,
    turnRouter: undefined,
    sandboxExecEnvironment: undefined,
    executionDisconnectError: undefined,
    releaseInferenceContext: undefined,
  };
  return {
    runtimeArtifact: undefined as AgentHarnessRuntimeArtifactBinding | undefined,
    turnRoute: undefined as CodexThreadRouteReservation | undefined,
    routeActivated: false,
    detachRouteAbort: (() => undefined) as () => void,
    trajectoryEndRecorded: false,
    nativeHookRelay: undefined as CodexNativeHookRelay | undefined,
    nativeSubagentMonitor: undefined as
      | Awaited<ReturnType<typeof codexNativeSubagentMonitorRuntime.register>>
      | undefined,
    runtimeContinuationStarted: false,
    releaseSharedClientLease: undefined as (() => void) | undefined,
    startupClientUnsafe: false,
    turnStartAttempted: false,
    nativeSettlementExpired: false,
    sharedCodexClientRetiredForOneShotCleanup: false,
    ...initialResourceState,
    codexEnvironmentSelection: undefined as CodexTurnEnvironmentParams[] | undefined,
    codexExecutionCwd: effectiveCwd,
    codexSandboxPolicy: undefined as CodexSandboxPolicy | undefined,
    restartContextEngineCodexThread: undefined as
      | (() => Promise<CodexAppServerThreadLifecycleBinding>)
      | undefined,
  };
}
