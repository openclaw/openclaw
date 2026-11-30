/** Stop on work no connection owns: only an administrator, the session's creator or the starter. */
// Preserve module setup before modules that consume it.
// oxfmt-ignore
import { useChatAbortRegistryFixture } from "./chat.abort-registry.test-support.js";
import { expect, it, vi } from "vitest";
import { createTestOperatorAuthority } from "../../agents/admitted-run-context.test-support.js";
import { getRuntimeConfig, setRuntimeConfigSnapshot } from "../../config/config.js";
import { resolveSessionStorePathCore } from "../../config/sessions/paths.js";
import * as sessions from "../../config/sessions/session-accessor.js";
import { registerInternalHook, unregisterInternalHook } from "../../hooks/internal-hooks.js";
import { captureSessionTarget } from "../../sessions/session-controller.lifecycle.js";
import { createReplyOperation } from "../../sessions/session-controller.operation.js";
import type * as RunStopped from "../../sessions/session-run-stopped.js";
import { createDirectChatContext } from "../server-chat.agent-events.test-helpers.js";
import { handleGatewayRequest } from "../server-methods.js";
import { roleClient, rolePolicyConfig } from "../session-sharing.test-utils.js";
import { handleChatAbortRequest } from "./chat-abort-handler.js";
import { createActiveRun } from "./chat.abort.test-helpers.js";
import { expectAbortFailure } from "./sessions.abort-lifecycle.test-support.js";

const announced = vi.hoisted(() => [] as unknown[]);
vi.mock("../../sessions/session-run-stopped.js", async (importOriginal) => {
  const actual = await importOriginal<typeof RunStopped>();
  return {
    ...actual,
    notifySessionRunStopped: (params: Parameters<typeof actual.notifySessionRunStopped>[0]) => {
      announced.push(params);
      actual.notifySessionRunStopped(params);
    },
  };
});

useChatAbortRegistryFixture();
const sessionKey = "agent:main:direct:ownerless-work";
const sessionId = "ownerless-work-session";

/** alice creates a shared session; carol has write access to it but did not create it. */
async function sharedSession() {
  announced.length = 0;
  const alice = roleClient("write", "ownerless-alice");
  const carol = roleClient("write", "ownerless-carol");
  const cfg = { ...getRuntimeConfig(), ...rolePolicyConfig() };
  setRuntimeConfigSnapshot(cfg);
  await sessions.upsertSessionEntryCore(
    { agentId: "main", sessionKey },
    {
      sessionId,
      updatedAt: 1,
      visibility: "shared",
      createdActor: {
        type: "human",
        source: "profile",
        id: alice.authenticatedUserProfile!.profileId,
      },
    },
  );
  return { alice, carol, context: createDirectChatContext({ getRuntimeConfig: () => cfg }) };
}

async function stop(
  client: Parameters<typeof handleGatewayRequest>[0]["client"],
  context: Parameters<typeof handleGatewayRequest>[0]["context"],
  params: Record<string, unknown> = {},
) {
  const respond = vi.fn();
  await handleGatewayRequest({
    req: { type: "req", id: "stop", method: "chat.abort", params: { sessionKey, ...params } },
    client,
    context,
    respond,
    isWebchatConnect: () => false,
    extraHandlers: { "chat.abort": handleChatAbortRequest },
  });
  return respond;
}

it("refuses a member's Stop on native work no connection owns, visibly and without side effects", async () => {
  const { alice, carol, context } = await sharedSession();
  const work = createActiveRun(sessionKey, { queued: true, sessionId, agentId: "main" });
  const commandStop = vi.fn();
  registerInternalHook("command:stop", commandStop);
  try {
    expectAbortFailure(await stop(carol, context), "unauthorized", "INVALID_REQUEST");
    expect(work.input.abortSignal.aborted).toBe(false);
    expect(announced).toEqual([]);
    expect(commandStop).not.toHaveBeenCalled();

    // The session's creator stops the same work, which announces it and fires the hook.
    const respond = await stop(alice, context);
    expect(respond.mock.calls[0]?.[0]).toBe(true);
    expect(work.input.abortSignal.aborted).toBe(true);
    expect(announced).toHaveLength(1);
    expect(commandStop).toHaveBeenCalledOnce();
  } finally {
    unregisterInternalHook("command:stop", commandStop);
  }
});

it("lets the starter stop their own reserved run by runId", async () => {
  const { carol, context } = await sharedSession();
  // carol's live connection is an authenticated person, as a Gateway socket is.
  carol.internal = { ...carol.internal, authenticatedOperator: true };
  const reserved = createActiveRun(sessionKey, {
    queued: true,
    sessionId,
    agentId: "main",
    runId: "carol-reserved-run",
  });
  // A remote Control UI run reserves its input with no connection and records its starter. The
  // input is not yet a registered source, so Stop takes the reserved exact-run path.
  reserved.adapter.initiatingPersonalOperator = createTestOperatorAuthority({
    canonicalIdentity: null,
    profileId: carol.authenticatedUserProfile!.profileId,
    scopes: ["operator.read", "operator.write"],
  });
  const respond = await stop(carol, context, { runId: "carol-reserved-run" });
  expect(respond.mock.calls[0]?.[2]).toBeUndefined();
  expect(respond.mock.calls[0]?.slice(0, 2)).toEqual([
    true,
    expect.objectContaining({ aborted: true, runIds: ["carol-reserved-run"] }),
  ]);
  expect(reserved.input.abortSignal.aborted).toBe(true);
});

it("refuses a member's Stop on a bare reply operation, visibly and without side effects", async () => {
  const { alice, carol, context } = await sharedSession();
  const operation = createReplyOperation({
    sessionKey,
    sessionId,
    resetTriggered: false,
    target: captureSessionTarget({
      storeScope: resolveSessionStorePathCore(getRuntimeConfig().session?.store, {
        agentId: "main",
      }),
      sessionKey,
      incarnation: sessionId,
      agentId: "main",
    }),
  });
  operation.abortSignal.addEventListener(
    "abort",
    () => queueMicrotask(() => operation.complete()),
    {
      once: true,
    },
  );
  const commandStop = vi.fn();
  registerInternalHook("command:stop", commandStop);
  try {
    expectAbortFailure(await stop(carol, context), "unauthorized", "INVALID_REQUEST");
    expect(operation.abortSignal.aborted).toBe(false);
    expect(announced).toEqual([]);
    expect(commandStop).not.toHaveBeenCalled();

    expect((await stop(alice, context)).mock.calls[0]?.[0]).toBe(true);
    expect(operation.abortSignal.aborted).toBe(true);
    expect(announced).toHaveLength(1);
    expect(commandStop).toHaveBeenCalledOnce();
  } finally {
    unregisterInternalHook("command:stop", commandStop);
    if (!operation.abortSignal.aborted) {
      operation.complete();
    }
  }
});
