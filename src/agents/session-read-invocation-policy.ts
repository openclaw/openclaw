import { AsyncContext } from "../shared/async-context.js";
import { runWithAsyncStore } from "../shared/async-store.js";
import { wrapAgentToolExecutionContext } from "./agent-tool-metadata.js";
import { KNOWLEDGE_CONVERSATION_SCRIBE } from "./knowledge-scribe-scope.js";
import type { OperationalRunInstanceRef } from "./operational-run-instance.js";
import type { AnyAgentTool } from "./tools/common.js";
import { getGatewayToolCallerIdentity } from "./tools/gateway-caller-context.js";

type SessionReadInvocationPolicy = {
  sessionReadScopeKey?: string;
  sessionReadAgentOnly?: boolean;
};

const sessionReadInvocationStorage = new AsyncContext<{
  owner: OperationalRunInstanceRef | undefined;
  policy: SessionReadInvocationPolicy;
}>(Symbol("sessionReadInvocation"));

export function getSessionReadInvocationPolicy() {
  const stored = sessionReadInvocationStorage.getStore();
  return stored?.owner === getGatewayToolCallerIdentity()?.operationalRunInstance
    ? stored?.policy
    : undefined;
}

export function withSessionReadInvocationPolicy<T>(
  policy: SessionReadInvocationPolicy,
  run: () => T,
): T {
  const inherited = getSessionReadInvocationPolicy();
  return runWithAsyncStore(
    sessionReadInvocationStorage,
    {
      owner: getGatewayToolCallerIdentity()?.operationalRunInstance,
      policy: {
        sessionReadScopeKey: inherited?.sessionReadScopeKey ?? policy.sessionReadScopeKey,
        sessionReadAgentOnly:
          inherited?.sessionReadAgentOnly === true || policy.sessionReadAgentOnly === true,
      },
    },
    run,
  );
}

export function wrapToolWithSessionReadInvocationPolicy(
  tool: AnyAgentTool,
  policy: SessionReadInvocationPolicy,
): AnyAgentTool {
  if ((!policy.sessionReadScopeKey && !policy.sessionReadAgentOnly) || !tool.execute) {
    return tool;
  }
  return wrapAgentToolExecutionContext(
    tool,
    (...args) => withSessionReadInvocationPolicy(policy, () => tool.execute?.(...args)),
    (operation) => withSessionReadInvocationPolicy(policy, operation),
    (source) => wrapToolWithSessionReadInvocationPolicy(source, policy),
  );
}

export function resolveSessionReadInvocationPolicy(options?: {
  agentSessionKey?: string;
  runSessionKey?: string;
  runId?: string;
  sessionReadScopeKey?: string;
  scheduledToolTargets?: { sessionReadAgentOnly?: boolean };
  toolBindings?: Readonly<Record<string, unknown>>;
}) {
  const requesterSessionKey = options?.runSessionKey?.trim() || options?.agentSessionKey;
  return {
    sessionReadScopeKey: options?.sessionReadScopeKey,
    sessionReadAgentOnly:
      options?.scheduledToolTargets?.sessionReadAgentOnly === true ||
      options?.toolBindings?.knowledge_scribe === "conversations" ||
      Boolean(
        requesterSessionKey &&
        options?.runId?.startsWith(KNOWLEDGE_CONVERSATION_SCRIBE + ":" + requesterSessionKey + ":"),
      ),
  };
}
