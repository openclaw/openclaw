import { handleCodexAppServerApprovalRequest } from "./approval-bridge.js";
import type { CodexAppServerClient } from "./client.js";
import type { CodexNativeHookRelay } from "./native-hook-relay.js";
import { codexNativeSubagentMonitorRuntime } from "./native-subagent-monitor.js";
import { getCodexAppServerTurnRouter } from "./turn-router.js";
export function claimNativeChildApproval(
  client: CodexAppServerClient,
  nativeHookRelay: CodexNativeHookRelay | undefined,
  parentThreadId: string,
  workspaceDir: string,
  threadId: string,
) {
  if (!nativeHookRelay) {
    return undefined;
  }
  const route = getCodexAppServerTurnRouter(client).reserveThread({
    threadId,
    releaseOn: nativeHookRelay.childRouteSignal,
    onRequest: async (request, { turnId }, signal) => {
      if (!turnId || request.method !== "item/commandExecution/requestApproval") {
        return undefined;
      }
      const isCurrent = await codexNativeSubagentMonitorRuntime.prepareChildApproval(
        client,
        threadId,
        turnId,
      );
      if (!isCurrent) {
        return undefined;
      }
      const decision = await nativeHookRelay.withChildApproval(
        threadId,
        signal,
        (hostCapabilities) =>
          handleCodexAppServerApprovalRequest({
            method: request.method,
            requestParams: request.params,
            threadId,
            turnId,
            paramsForRun: { workspaceDir, hostCapabilities },
            nativeHookRelay: { ...nativeHookRelay, parentThreadId },
            signal,
          }),
      );
      return isCurrent() ? decision : undefined;
    },
  });
  const release = nativeHookRelay.claimDirectChild(threadId);
  return () => {
    route.release();
    release();
  };
}
