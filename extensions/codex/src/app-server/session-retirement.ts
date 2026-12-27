import {
  AgentHarnessPreflightError,
  type AgentHarnessSessionDeletionMutation,
  type AgentHarnessSessionDeletionParams,
  type AgentHarness,
} from "openclaw/plugin-sdk/agent-harness-runtime";
import {
  wrapNativeSessionDeletionMutation,
  isNativeSessionDeletionUnresolved,
} from "openclaw/plugin-sdk/agent-harness-session-runtime";
import { isIncognitoSessionKey } from "openclaw/plugin-sdk/session-key-runtime";
import {
  resolveCodexUnsubscribeTimeoutMs,
  closeCodexStartupClientBestEffort,
  CodexAppServerUnsafeSubscriptionError,
  unsubscribeCodexThreadBestEffort,
} from "./attempt-client-cleanup.js";
import {
  hasCodexAppServerLiveThread,
  isCodexAppServerLiveThreadClaimed,
  releaseCodexAppServerLiveThread,
} from "./client-runtime.js";
import { forgetCodexMcpAppThread } from "./mcp-app-session-preparation.js";
import { codexNativeSubagentMonitorRuntime } from "./native-subagent-monitor.js";
import type {
  CodexAppServerBindingIdentity,
  CodexAppServerBindingStore,
  CodexAppServerThreadBinding,
  CodexSessionGenerationRetirementResult,
} from "./session-binding.js";
import { getCodexSessionInitializationRollback } from "./session-initialization.js";
import { retainSharedCodexAppServerClientByInstanceId } from "./shared-client.js";
import {
  isSameCodexAppServerThreadOwner,
  withCodexAppServerThreadMutation,
} from "./thread-ownership.js";

async function releaseSessionSubscription(
  client: NonNullable<
    Awaited<ReturnType<typeof retainSharedCodexAppServerClientByInstanceId>>
  >["client"],
  binding: CodexAppServerThreadBinding,
  sessionKey: string | undefined,
  assertCurrent?: () => void,
): Promise<void> {
  assertCurrent?.();
  await codexNativeSubagentMonitorRuntime.retireParent(client, binding.threadId);
  assertCurrent?.();
  const released = await releaseCodexAppServerLiveThread(client, binding.threadId, assertCurrent);
  assertCurrent?.();
  if (!released && isIncognitoSessionKey(sessionKey)) {
    const unsubscribed = await unsubscribeCodexThreadBestEffort(client, {
      threadId: binding.threadId,
      timeoutMs: resolveCodexUnsubscribeTimeoutMs(client.timeoutConfig),
      assertCurrent,
    });
    assertCurrent?.();
    if (!unsubscribed) {
      await closeCodexStartupClientBestEffort(client);
      throw new CodexAppServerUnsafeSubscriptionError(
        `Codex retired session subscription could not be released: ${binding.threadId}`,
      );
    }
  }
}

export async function withCodexAppServerSessionContextReset<T>(
  bindingStore: CodexAppServerBindingStore,
  params: Parameters<NonNullable<AgentHarness["withSessionContextReset"]>>[0],
  run: (mutation: AgentHarnessSessionDeletionMutation) => Promise<T>,
): Promise<T> {
  params.assertCurrent();
  const plan = await bindingStore.prepareSessionGenerationReclaim({
    kind: "session",
    agentId: params.agentId,
    sessionKey: params.sessionKey,
    sessionId: params.sessionId,
  });
  params.assertCurrent();
  const sessionId =
    plan.kind === "verify" && plan.expectedPreviousSessionId === params.previousSessionId
      ? plan.expectedPreviousSessionId
      : params.sessionId;
  return withCodexAppServerSessionDeletion(bindingStore, { ...params, sessionId }, run);
}

export async function withCodexAppServerSessionDeletion<T>(
  bindingStore: CodexAppServerBindingStore,
  params: AgentHarnessSessionDeletionParams,
  run: (mutation: AgentHarnessSessionDeletionMutation) => Promise<T>,
): Promise<T> {
  const { assertCurrent } = params;
  const identity = {
    kind: "session" as const,
    agentId: params.agentId,
    sessionKey: params.sessionKey,
    sessionId: params.sessionId,
  };
  const remove = () =>
    bindingStore.withSessionDeletion(identity, assertCurrent, async (binding, mutation) => {
      assertCurrent();
      const rollbackInitialization = getCodexSessionInitializationRollback(
        bindingStore,
        params,
        identity,
        binding,
      );
      if (binding?.connectionScope === "supervision" && !rollbackInitialization) {
        throw new Error("Cannot delete a session while its Codex binding is owned by supervision");
      }
      const clientLease = binding?.clientId
        ? await retainSharedCodexAppServerClientByInstanceId(binding.clientId)
        : undefined;
      const assertUnclaimed = () => {
        assertCurrent();
        if (
          clientLease &&
          binding &&
          isCodexAppServerLiveThreadClaimed(clientLease.client, binding.threadId)
        ) {
          throw new AgentHarnessPreflightError(
            "Cannot delete a session while its Codex thread is claimed by active work",
          );
        }
      };
      let committed = false;
      try {
        assertUnclaimed();
        return await run(
          wrapNativeSessionDeletionMutation(mutation, {
            assertCurrent: assertUnclaimed,
            committed() {
              committed = true;
            },
            rolledBack() {
              committed = false;
            },
          }),
        );
      } finally {
        try {
          if (committed && rollbackInitialization) {
            assertCurrent();
            await rollbackInitialization();
          }
          if (committed && binding && clientLease) {
            await withCodexAppServerThreadMutation(binding.threadId, async () => {
              assertCurrent();
              if (
                !hasCodexAppServerLiveThread(clientLease.client, binding.threadId) &&
                !isIncognitoSessionKey(params.sessionKey)
              ) {
                return;
              }
              if (await bindingStore.hasOtherThreadOwner(binding.threadId)) {
                return;
              }
              await releaseSessionSubscription(
                clientLease.client,
                binding,
                params.sessionKey,
                assertUnclaimed,
              );
            });
          }
        } finally {
          if (!isNativeSessionDeletionUnresolved(mutation)) {
            await clientLease?.release();
          }
        }
      }
    });
  return params.initialization ? await bindingStore.withThreadArchiveFence(remove) : await remove();
}

export async function retireCodexAppServerSessionGeneration(params: {
  bindingStore: CodexAppServerBindingStore;
  identity: Extract<CodexAppServerBindingIdentity, { kind: "session" }>;
  mode: "reset" | "retire";
}): Promise<CodexSessionGenerationRetirementResult> {
  forgetCodexMcpAppThread(params.identity);
  const retireGeneration = () =>
    params.mode === "reset"
      ? params.bindingStore.resetSessionGeneration(params.identity)
      : params.bindingStore.retireSessionGeneration(params.identity);
  const expectedBinding = await params.bindingStore.readAsync(params.identity);
  if (!expectedBinding) {
    return await retireGeneration();
  }
  return await withCodexAppServerThreadMutation(expectedBinding.threadId, () =>
    params.bindingStore.withLease(params.identity, async () => {
      const binding = await params.bindingStore.readAsync(params.identity);
      if (!binding || !isSameCodexAppServerThreadOwner(binding, expectedBinding)) {
        return "conflict";
      }
      const result = await retireGeneration();
      if (result !== "applied" || !binding?.clientId) {
        return result;
      }

      const clientLease = await retainSharedCodexAppServerClientByInstanceId(binding.clientId);
      if (!clientLease) {
        return result;
      }
      try {
        await releaseSessionSubscription(clientLease.client, binding, params.identity.sessionKey);
      } finally {
        await clientLease.release();
      }
      return result;
    }),
  );
}
