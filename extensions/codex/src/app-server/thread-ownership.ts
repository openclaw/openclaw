import { runWithAsyncWorkResources } from "openclaw/plugin-sdk/agent-harness-tool-runtime";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import {
  CODEX_APP_SERVER_UNSUBSCRIBE_TIMEOUT_MS,
  closeCodexStartupClientBestEffort,
  CodexAppServerUnsafeSubscriptionError,
  unsubscribeCodexThreadBestEffort,
} from "./attempt-client-cleanup.js";
import {
  isCodexAppServerLiveThreadClaimed,
  releaseCodexAppServerLiveThread,
  retainCodexAppServerLiveThread,
} from "./client-runtime.js";
import type { CodexAppServerLiveThreadOwnership } from "./client-thread-owner.js";
import type { CodexAppServerClient } from "./client.js";
import { isJsonObject } from "./protocol.js";
import type {
  CodexAppServerBindingIdentity,
  CodexAppServerBindingStore,
  CodexAppServerThreadBinding,
} from "./session-binding.js";
import { retainSharedCodexAppServerClientByInstanceId } from "./shared-client.js";
import { withCodexAppServerThreadMutation } from "./thread-ownership-queue.js";

export async function withCodexAppServerThreadMutationHold<T>(
  threadId: string,
  run: (hold: (until: Promise<unknown>) => void, start: () => void) => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  return await runWithAsyncWorkResources(async (onAcquired) => {
    signal?.throwIfAborted();
    const { promise, resolve, reject } = createDeferred<T>();
    const abort = () =>
      reject(signal?.reason instanceof Error ? signal.reason : new Error("compaction aborted"));
    signal?.addEventListener("abort", abort, { once: true });
    const start = () => signal?.removeEventListener("abort", abort);
    const queued = withCodexAppServerThreadMutation(threadId, async () => {
      let heldUntil: Promise<unknown> | undefined;
      try {
        signal?.throwIfAborted();
        resolve(
          await run((until) => {
            heldUntil ??= until;
          }, start),
        );
      } catch (error) {
        reject(error);
      }
      await heldUntil;
    });
    onAcquired({
      release: async () => {
        await Promise.allSettled([queued]);
      },
    });
    void queued.finally(start).catch(reject);
    return promise;
  });
}

export {
  withCodexAppServerThreadMutation,
  withCodexConversationThreadActivity,
} from "./thread-ownership-queue.js";

export function isSameCodexAppServerThreadOwner(
  current: Pick<CodexAppServerThreadBinding, "threadId" | "clientId"> | undefined,
  expected: Pick<CodexAppServerThreadBinding, "threadId" | "clientId"> | undefined,
): boolean {
  return (
    current !== undefined &&
    expected !== undefined &&
    current.threadId === expected.threadId &&
    current.clientId === expected.clientId
  );
}

export async function withExclusiveCodexAppServerThread<T>(params: {
  bindingStore: CodexAppServerBindingStore;
  identity: CodexAppServerBindingIdentity;
  threadId: string;
  run: () => Promise<T>;
}): Promise<T> {
  return await withCodexAppServerThreadMutation(params.threadId, async () => {
    if (await params.bindingStore.hasOtherThreadOwner(params.threadId, params.identity)) {
      throw new Error(
        `Codex thread ${params.threadId} is owned by another OpenClaw session or conversation.`,
      );
    }
    return await params.run();
  });
}

export async function retainCodexAppServerBindingSubscription(
  client: CodexAppServerClient,
  threadId: string,
  ownership?: Partial<CodexAppServerLiveThreadOwnership>,
): Promise<boolean> {
  return await retainCodexAppServerLiveThread(
    client,
    threadId,
    ownership?.release ??
      (async (releasedThreadId, assertCurrent, withCurrent) => {
        const unsubscribed = await unsubscribeCodexThreadBestEffort(client, {
          threadId: releasedThreadId,
          timeoutMs: CODEX_APP_SERVER_UNSUBSCRIBE_TIMEOUT_MS,
          assertCurrent,
          withCurrent,
        });
        if (!unsubscribed) {
          assertCurrent?.();
          await closeCodexStartupClientBestEffort(client);
          throw new CodexAppServerUnsafeSubscriptionError(
            `Codex thread subscription could not be released: ${releasedThreadId}`,
          );
        }
      }),
    ownership?.configFingerprint,
    ownership?.serviceTier,
    ownership?.ephemeralPolicy,
  );
}

export async function rollbackCodexAppServerBindingSubscription(
  client: CodexAppServerClient,
  threadId: string,
  retained: boolean,
): Promise<void> {
  if (retained && (await releaseCodexAppServerLiveThread(client, threadId))) {
    return;
  }
  if (isCodexAppServerLiveThreadClaimed(client, threadId)) {
    return;
  }
  if (
    !(await unsubscribeCodexThreadBestEffort(client, {
      threadId,
      timeoutMs: CODEX_APP_SERVER_UNSUBSCRIBE_TIMEOUT_MS,
    }))
  ) {
    await closeCodexStartupClientBestEffort(client);
  }
}

export async function releaseCodexAppServerBindingSubscription(
  binding: Pick<CodexAppServerThreadBinding, "threadId" | "clientId" | "conversationIncognito">,
  options: {
    allowUntracked?: boolean;
    assertCurrent?: () => void;
    withCurrent?: (write: () => void) => Promise<void>;
    retainedClientId?: string;
  } = {},
): Promise<void> {
  options.assertCurrent?.();
  const clientLease = await retainSharedCodexAppServerClientByInstanceId(binding.clientId);
  if (!clientLease) {
    return;
  }
  try {
    if (
      await releaseCodexAppServerLiveThread(
        clientLease.client,
        binding.threadId,
        options.assertCurrent,
        options.withCurrent,
      )
    ) {
      return;
    }
    options.assertCurrent?.();
    if (isCodexAppServerLiveThreadClaimed(clientLease.client, binding.threadId)) {
      throw new Error(
        `Codex thread ${binding.threadId} has an active run; stop it before changing its owner.`,
      );
    }
    if (!options.allowUntracked && binding.conversationIncognito !== true) {
      return;
    }
    const unsubscribed = await unsubscribeCodexThreadBestEffort(clientLease.client, {
      threadId: binding.threadId,
      timeoutMs: CODEX_APP_SERVER_UNSUBSCRIBE_TIMEOUT_MS,
      assertCurrent: options.assertCurrent,
      withCurrent: options.withCurrent,
    });
    if (!unsubscribed) {
      await closeCodexStartupClientBestEffort(clientLease.client);
      throw new CodexAppServerUnsafeSubscriptionError(
        `Codex retired thread subscription could not be released: ${binding.threadId}`,
      );
    }
  } finally {
    await clientLease.release(
      binding.clientId !== options.retainedClientId &&
        !isCodexAppServerLiveThreadClaimed(clientLease.client, binding.threadId),
    );
  }
}

export async function releaseCodexAppServerThreadForAccountHandoff(
  binding: Pick<CodexAppServerThreadBinding, "threadId" | "clientId" | "conversationIncognito">,
  options: {
    timeoutMs: number;
    assertCurrent?: () => void;
    withCurrent: (write: () => void) => Promise<void>;
  },
): Promise<void> {
  const clientLease = await retainSharedCodexAppServerClientByInstanceId(binding.clientId);
  if (!clientLease) {
    return;
  }
  try {
    await releaseCodexAppServerBindingSubscription(binding, {
      allowUntracked: true,
      assertCurrent: options.assertCurrent,
      withCurrent: options.withCurrent,
      retainedClientId: binding.clientId,
    });
    let cursor: string | undefined;
    do {
      const page = await clientLease.client.request(
        "thread/loaded/list",
        cursor ? { cursor } : {},
        { timeoutMs: options.timeoutMs, withCurrent: options.withCurrent },
      );
      if (
        !isJsonObject(page) ||
        !Array.isArray(page.data) ||
        page.data.includes(binding.threadId)
      ) {
        throw new Error(
          "Codex still has this thread loaded on its previous account, so your message was not submitted. " +
            "The conversation stays bound: resend after Codex unloads the idle thread, restart the Gateway, or start a new chat.",
        );
      }
      cursor = typeof page.nextCursor === "string" ? page.nextCursor : undefined;
    } while (cursor);
  } finally {
    await clientLease.release();
  }
}

export async function retireCodexConversationThreadBinding(params: {
  bindingStore: CodexAppServerBindingStore;
  identity: Extract<CodexAppServerBindingIdentity, { kind: "conversation" }>;
  expectedThreadId?: string;
  expectedStartId?: string;
  allowUntracked?: boolean;
  assertCurrent?: () => void;
  afterClear?: () => Promise<void>;
}): Promise<boolean> {
  const assertCurrent = params.assertCurrent;
  const expected = await params.bindingStore.readAsync(params.identity);
  if (!expected || (params.expectedThreadId && expected.threadId !== params.expectedThreadId)) {
    return false;
  }
  return await withCodexAppServerThreadMutation(expected.threadId, () =>
    params.bindingStore.withLease(params.identity, async () => {
      const current = await params.bindingStore.readAsync(params.identity);
      if (
        !current ||
        !isSameCodexAppServerThreadOwner(current, expected) ||
        (params.expectedStartId && current?.conversationStartId !== params.expectedStartId)
      ) {
        return false;
      }
      assertCurrent?.();
      await releaseCodexAppServerBindingSubscription(current, {
        allowUntracked: params.allowUntracked,
        assertCurrent,
      });
      const cleared = await params.bindingStore.mutate(
        params.identity,
        { kind: "clear", threadId: current.threadId },
        assertCurrent,
      );
      if (!cleared || !params.afterClear) {
        return cleared;
      }
      try {
        assertCurrent?.();
        await params.afterClear();
        return true;
      } catch (error) {
        try {
          const restored = await params.bindingStore.mutate(
            params.identity,
            { kind: "set", binding: current, if: { kind: "absent" } },
            assertCurrent,
          );
          if (!restored) {
            throw new Error("the previous Codex binding generation could not be restored", {
              cause: error,
            });
          }
        } catch (restorationError) {
          throw new AggregateError(
            [error, restorationError],
            `Codex conversation detachment failed and native thread ${current.threadId} could not be restored; run /codex resume ${current.threadId} to recover it`,
            { cause: restorationError },
          );
        }
        throw error;
      }
    }),
  );
}
