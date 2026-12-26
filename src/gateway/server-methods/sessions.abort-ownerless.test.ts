// oxfmt-ignore
import { useChatAbortRegistryFixture } from "./chat.abort-registry.test-support.js";
import { expect, it, vi } from "vitest";
import { createTestOperatorAuthority } from "../../agents/admitted-run-context.test-support.js";
import { getRuntimeConfig, setRuntimeConfigSnapshot } from "../../config/config.js";
import { resolveSessionStorePathCore } from "../../config/sessions/paths.js";
import * as sessions from "../../config/sessions/session-accessor.js";
import { captureSessionTarget } from "../../sessions/session-controller.lifecycle.js";
import { createReplyOperation } from "../../sessions/session-controller.operation.js";
import type * as RunStopped from "../../sessions/session-run-stopped.js";
import { createDirectChatContext } from "../server-chat.agent-events.test-helpers.js";
import { dispatchAuthorizationRequest } from "../server-methods.authorization.test-support.js";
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

function stop(
  client: Parameters<typeof handleGatewayRequest>[0]["client"],
  context: Parameters<typeof handleGatewayRequest>[0]["context"],
  params: Record<string, unknown> = {},
) {
  return dispatchAuthorizationRequest(
    "chat.abort",
    { sessionKey, ...params },
    { client, context, extraHandlers: { "chat.abort": handleChatAbortRequest } },
    "stop",
  );
}

it("refuses a member's Stop on a bare reply operation, visibly and without announcing it", async () => {
  const { alice, carol, context } = await sharedSession();
  const target = captureSessionTarget({
    storeScope: resolveSessionStorePathCore(getRuntimeConfig().session?.store, { agentId: "main" }),
    sessionKey,
    incarnation: sessionId,
    agentId: "main",
  });
  const work = createReplyOperation({ sessionKey, sessionId, resetTriggered: false, target });
  work.abortSignal.addEventListener("abort", () => queueMicrotask(() => work.complete()));
  expectAbortFailure(await stop(carol, context), "unauthorized", "INVALID_REQUEST");
  expect(work.abortSignal.aborted).toBe(false);
  expect(announced).toEqual([]);
  expect((await stop(alice, context)).mock.calls[0]?.[0]).toBe(true);
  expect(work.abortSignal.aborted).toBe(true);
  expect(announced).toMatchObject([{ wholeChat: true }]);
});

it("announces a member's Stop that leaves another owner's work as not covering the chat", async () => {
  const { carol, context } = await sharedSession();
  carol.internal = { ...carol.internal, authenticatedOperator: true };
  const target = captureSessionTarget({
    storeScope: resolveSessionStorePathCore(getRuntimeConfig().session?.store, { agentId: "main" }),
    sessionKey,
    incarnation: sessionId,
    agentId: "main",
  });
  const alicesWork = createReplyOperation({ sessionKey, sessionId, resetTriggered: false, target });
  const runId = "carol-own-run";
  const carolsRun = createActiveRun(sessionKey, {
    queued: true,
    sessionId,
    agentId: "main",
    runId,
  });
  carolsRun.adapter.initiatingPersonalOperator = createTestOperatorAuthority({
    profileId: carol.authenticatedUserProfile!.profileId,
    scopes: [],
  });
  await stop(carol, context);
  expect(carolsRun.input.abortSignal.aborted).toBe(true);
  expect(alicesWork.abortSignal.aborted).toBe(false);
  expect(announced).toMatchObject([{ runIds: [runId], wholeChat: false }]);
});

it("lets the starter stop their own reserved run by runId", async () => {
  const { carol, context } = await sharedSession();
  carol.internal = { ...carol.internal, authenticatedOperator: true };
  const runId = "carol-reserved-run";
  const reserved = createActiveRun(sessionKey, { queued: true, sessionId, agentId: "main", runId });
  const profileId = carol.authenticatedUserProfile!.profileId;
  reserved.adapter.initiatingPersonalOperator = createTestOperatorAuthority({
    profileId,
    scopes: [],
  });
  const respond = await stop(carol, context, { runId });
  const [ok, result, error] = respond.mock.calls[0] ?? [];
  expect({ ok, result, error }).toMatchObject({ ok: true, result: { runIds: [runId] } });
  expect(error).toBeUndefined();
  expect(reserved.input.abortSignal.aborted).toBe(true);
});
