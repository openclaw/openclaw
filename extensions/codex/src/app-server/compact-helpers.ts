import {
  AgentHarnessSessionSupersededError,
  embeddedAgentLog,
} from "openclaw/plugin-sdk/agent-harness-runtime";
import { coerceErrorMessage } from "openclaw/plugin-sdk/error-runtime";
import {
  retainCodexAppServerLiveThread,
  revertCodexAppServerLiveThreadInstructions,
} from "./client-runtime.js";
import type { CodexAppServerLiveThreadOwnership } from "./client-thread-owner.js";
import type { CodexAppServerClient } from "./client.js";
import type {
  CodexAppServerBindingIdentity,
  CodexAppServerBindingStore,
  CodexAppServerThreadBinding,
  CodexBindingAuthority,
} from "./session-binding.js";
import { isSameCodexAppServerThreadOwner } from "./thread-ownership.js";

export async function settleCodexCompactionSubscription(params: {
  client: CodexAppServerClient;
  bindingStore: CodexAppServerBindingStore;
  identity: CodexAppServerBindingIdentity;
  binding: CodexAppServerThreadBinding;
  authority: CodexBindingAuthority;
  ownership?: CodexAppServerLiveThreadOwnership;
  compacted: boolean;
  release?: () => Promise<void>;
}): Promise<void> {
  let retained = false;
  try {
    if (params.compacted) {
      await params.authority.withCurrent(() =>
        revertCodexAppServerLiveThreadInstructions(params.client, params.binding.threadId),
      );
    }
    const ownership = params.ownership;
    if (ownership) {
      retained = await params.bindingStore.withLease(
        params.identity,
        async () => {
          let pendingRetention: Promise<boolean> | undefined;
          try {
            await params.authority.withCurrent(() => {
              if (
                !isSameCodexAppServerThreadOwner(
                  params.bindingStore.read(params.identity),
                  params.binding,
                )
              ) {
                return;
              }
              pendingRetention = retainCodexAppServerLiveThread(
                params.client,
                params.binding.threadId,
                ownership.release,
                ownership.configFingerprint,
                ownership.serviceTier,
                ownership.ephemeralPolicy && params.compacted
                  ? {
                      ...ownership.ephemeralPolicy,
                      refreshableInstructions:
                        ownership.ephemeralPolicy.nativeRefreshableInstructions,
                    }
                  : ownership.ephemeralPolicy,
              );
            });
          } catch (error) {
            await pendingRetention;
            throw error;
          }
          return pendingRetention ? await pendingRetention : false;
        },
        { authority: params.authority },
      );
    }
  } catch (error) {
    if (!(error instanceof AgentHarnessSessionSupersededError)) {
      throw error;
    }
  } finally {
    if (!retained) {
      await params.release?.();
    }
  }
}

export async function clearContextEngineProjectionBeforeNativeCompaction(params: {
  sessionId: string;
  bindingStore: CodexAppServerBindingStore;
  identity: CodexAppServerBindingIdentity;
  binding: CodexAppServerThreadBinding;
  assertCurrent: () => void;
  authority: CodexBindingAuthority;
}): Promise<void> {
  const contextEngineBinding = params.binding.contextEngine;
  if (!contextEngineBinding?.projection) {
    return;
  }
  await params.bindingStore.mutate(
    params.identity,
    {
      kind: "patch",
      threadId: params.binding.threadId,
      patch: {
        contextEngine: {
          ...contextEngineBinding,
          projection: undefined,
        },
      },
    },
    params.assertCurrent,
    params.authority,
  );
  embeddedAgentLog.info("cleared codex context-engine projection before native compaction", {
    sessionId: params.sessionId,
    threadId: params.binding.threadId,
    previousEpoch: contextEngineBinding.projection.epoch,
    previousFingerprint: contextEngineBinding.projection.fingerprint,
  });
}

export function isSameNativeCompactionBinding(
  current: CodexAppServerThreadBinding,
  expected: CodexAppServerThreadBinding,
): boolean {
  return (
    isSameCodexAppServerThreadOwner(current, expected) &&
    current.authProfileId === expected.authProfileId &&
    current.contextEngine?.engineId === expected.contextEngine?.engineId &&
    current.contextEngine?.policyFingerprint === expected.contextEngine?.policyFingerprint &&
    current.contextEngine?.projection?.mode === expected.contextEngine?.projection?.mode &&
    current.contextEngine?.projection?.epoch === expected.contextEngine?.projection?.epoch &&
    current.contextEngine?.projection?.fingerprint ===
      expected.contextEngine?.projection?.fingerprint
  );
}

export function isCodexThreadNotFoundError(error: unknown): boolean {
  return coerceErrorMessage(error).toLowerCase().includes("thread not found");
}
