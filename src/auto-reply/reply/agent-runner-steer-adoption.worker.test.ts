import { expectDefined } from "@openclaw/normalization-core/expect";
import { afterEach, expect, it, vi } from "vitest";
import { GATEWAY_OWNER_PROFILE_ID } from "../../../packages/gateway-protocol/src/schema/users.js";
import { createDeferred, withinTest } from "../../../test/helpers/promise.js";
import { createTestOperatorAuthority } from "../../agents/admitted-run-context.test-support.js";
import { bindSharedGatewayOwnerRunAuthority } from "../../agents/harness/host-private-capabilities.js";
import { withImageCompletionSteering } from "../../agents/image-completion-steering.js";
import { setRuntimeConfigSnapshot } from "../../config/runtime-snapshot.js";
import { upsertSessionEntryCore } from "../../config/sessions/session-accessor.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { clearAgentRunContext, registerAgentRunContext } from "../../infra/agent-run-registry.js";
import { captureSessionControllerSourceSettlement } from "../../sessions/session-controller.mailbox.js";
import { getSessionControllerEntryForOperation } from "../../sessions/session-controller.state.js";
import * as controllerState from "../../sessions/session-controller.state.js";
import { readSessionControllerSteerNow } from "../../sessions/session-controller.steer.js";
import { testing } from "../../sessions/session-controller.test-support.js";
import { observeMainThreadSql } from "../../test-utils/main-thread-sql-spies.test-support.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import type { QueuedFollowupReplyBatch } from "../get-reply-options.types.js";
import { runActiveReplySteer } from "./agent-runner-steer-adoption.js";
import {
  attachSteerBackend,
  createSteerParams,
} from "./agent-runner-steer-adoption.test-support.js";
import { MessageInjectionWithdrawnError } from "./message-injection-authority.js";
import { clearSessionQueues } from "./queue/cleanup.js";
import { getExistingFollowupQueue } from "./queue/state.js";
import type { FollowupRun } from "./queue/types.js";
import type { ReplyOperationRunState } from "./reply-operation-run-state.js";
import { createTestReplyOperation } from "./reply-run-registry.test-helpers.js";
import { prepareReplyRunToolAuthority, prepareReplyToolAuthority } from "./reply-tool-authority.js";
import { createQueueTestRun } from "./reply-tool-authority.test-support.js";
import { prepareSourceReplyContinuation } from "./source-reply-continuation.js";
import { finishSteeredReplyCompletion } from "./steered-reply-completion.js";

afterEach(() => {
  testing.resetSessionControllerForTest();
  vi.restoreAllMocks();
});

async function prepareOperation(run: FollowupRun, authority = prepareReplyToolAuthority(run)) {
  const { sessionKey, sessionId } = run.run;
  const operation = createTestReplyOperation({ sessionKey, sessionId });
  await operation.bindToolAuthoritySnapshotAsync(authority);
  const fingerprint = await operation.bindToolAuthorityRouteAsync(run.run);
  return { operation, fingerprint };
}

function steeringRequester() {
  return createTestOperatorAuthority({
    profileId: "steering-requester",
    scopes: ["operator.read", "operator.write"],
    source: {},
  });
}

function preparedDelivery(
  delivered: string[],
): Pick<Parameters<typeof attachSteerBackend>[2], "queueMessage" | "queueMessageAsync"> {
  return {
    async queueMessage() {
      throw new Error("Expected awaited steering");
    },
    async queueMessageAsync(text, options, preparation) {
      await preparation.prepareCurrent();
      preparation.assertCurrent();
      delivered.push(text);
      options?.onQueueAccepted?.(true);
    },
  };
}

it("returns a withdrawn task to its follow-up without the abandoned event result", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async () => {
    const key = "agent:main:withdrawn-task";
    const run = createQueueTestRun({
      prompt: "joined request",
      messageId: "joined-message",
      originatingChannel: "a2a",
    });
    Object.assign(run.run, { agentId: "main", sessionKey: key, senderIsOwner: true });
    const deliver = Object.assign(
      vi.fn(async (_batch: QueuedFollowupReplyBatch) => {}),
      {
        ownsCompletion: (channel: string | undefined) => channel === "a2a",
      },
    );
    run.queuedFollowupReplyDisposition = { kind: "deliver", sendPolicy: "allow", deliver };
    const { operation, fingerprint } = await prepareOperation(run);
    const event = {
      ...run,
      queuedFollowupReplyDisposition: undefined,
      run: {
        ...run.run,
        internalEventExecution: { onStarted: () => {}, onTerminal: async () => {} },
      },
    };
    const continuation = prepareSourceReplyContinuation(
      { followupRun: event, sessionKey: key, replyOperation: operation },
      "original-event",
    );
    attachSteerBackend(operation, fingerprint, {
      runId: "original-event",
      queueMessage: async (_text, options) => {
        options?.onQueueAccepted?.(true);
        throw new MessageInjectionWithdrawnError("queued input withdrawn before commit");
      },
    });
    const answer: QueuedFollowupReplyBatch = {
      kind: "queued-followup",
      runId: "followup",
      originatingChannel: "a2a",
      payloads: [{ text: "followup answer" }],
      completion: { kind: "completed" },
    };
    try {
      await runActiveReplySteer(
        createSteerParams(key, run, operation, {
          runFollowup: async (queued) => {
            if (queued.queuedFollowupReplyDisposition?.kind === "deliver") {
              await queued.queuedFollowupReplyDisposition.deliver(answer);
            }
          },
        }),
      );
      operation.fail("run_failed", new Error("original event failed"));
      operation.complete();
      await operation.ownerSettlement;
      await captureSessionControllerSourceSettlement(
        expectDefined(run.controllerInput, "Withdrawn steer source"),
      );
      await finishSteeredReplyCompletion(operation);
      expect(deliver).toHaveBeenCalledExactlyOnceWith(answer);
    } finally {
      operation.complete();
      continuation?.close();
      clearSessionQueues([key], "reset");
    }
  });
});

it.each(["recovery", "compaction", "no commit"])("steers once after %s", async (waiting) => {
  await withOpenClawTestState({ scenario: "minimal" }, async () => {
    const key = "agent:main:recovered-worker-steering";
    const run = createQueueTestRun({
      prompt: "use these new human requirements",
      messageId: "recovery-human-input",
      originatingChannel: "webchat",
    });
    Object.assign(run.run, { agentId: "main", sessionKey: key, senderIsOwner: true });
    const { operation, fingerprint } = await prepareOperation(run);
    const delivered: string[] = [];
    const previous = preparedDelivery(delivered);
    const oldQueue = vi.fn(previous.queueMessageAsync);
    attachSteerBackend(operation, fingerprint, {
      runId: "old-attempt",
      ...previous,
      queueMessageAsync: oldQueue,
    });
    const oldBackend = getSessionControllerEntryForOperation(operation).attachment?.backend?.handle;
    expect(oldBackend).toBeDefined();
    let releaseReadiness: (() => void) | undefined;
    if (waiting !== "recovery") {
      releaseReadiness = operation.holdBackendReadiness();
      operation.setPhase("memory_flushing");
    } else {
      operation.detachBackend(oldBackend!);
    }
    const readiness = vi.spyOn(controllerState, "waitForReplyOperationBackend");
    const followup = vi.fn(async () => {});
    const resultState: ReplyOperationRunState = {};
    const recoveredQueue = vi.fn(previous.queueMessageAsync);
    const steering = runActiveReplySteer(
      createSteerParams(key, run, operation, {
        opts: { runId: run.messageId },
        replyOperationRunState: resultState,
        runFollowup: followup,
      }),
    );
    try {
      await vi.waitFor(() => expect(readiness).toHaveBeenCalledOnce());
      expect(oldQueue).not.toHaveBeenCalled();
      if (waiting === "no commit") {
        operation.setPhase("running");
        releaseReadiness?.();
      } else {
        if (waiting === "compaction") {
          operation.setPhase("running");
          operation.detachBackend(oldBackend!);
        }
        attachSteerBackend(operation, fingerprint, {
          runId: "recovered-attempt",
          async queueMessage() {
            throw new Error("Expected awaited steering preparation");
          },
          queueMessageAsync: recoveredQueue,
        });
      }
      await expect(steering).resolves.toBe("handled");
      expect(delivered, "waiting steering must reach the current reply").toEqual([run.prompt]);
      expect(waiting === "no commit" ? oldQueue : recoveredQueue).toHaveBeenCalledOnce();
      expect(resultState.admission).toEqual({ status: "accepted", mode: "steer" });
      expect(run.controllerInput?.phase).toBe("consumed");
      expect(run.controllerInput?.consumingTurnSettlement).toBe(operation.ownerSettlement);
      expect(followup).not.toHaveBeenCalled();
    } finally {
      readiness.mockRestore();
      clearSessionQueues([key], "reset", getSessionControllerEntryForOperation(operation).target);
      operation.complete();
      await steering;
    }
  });
});

it("reports the wait of a steer the reply runner delivers", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async () => {
    const key = "agent:main:reply-runner-steer-wait";
    const run = createQueueTestRun({
      prompt: "use the new requirements",
      messageId: "reply-runner-steer",
      originatingChannel: "webchat",
    });
    Object.assign(run.run, { agentId: "main", sessionKey: key, senderIsOwner: true });
    const { operation, fingerprint } = await prepareOperation(run);
    const committed = createDeferred();
    let queueIdentity: string | undefined;
    attachSteerBackend(operation, fingerprint, {
      async queueMessage() {
        throw new Error("Expected awaited steering");
      },
      async queueMessageAsync(_text, options, preparation) {
        await preparation.prepareCurrent();
        preparation.assertCurrent();
        queueIdentity = options?.queueIdentity;
        options?.onQueueAccepted?.(true);
        await committed.promise;
      },
      steerNow: {
        read: (identity) => ({ status: "blocked", tools: [identity] }),
        send: () => ({ status: "settled", tools: [] }),
      },
    });
    const steering = runActiveReplySteer(
      createSteerParams(key, run, operation, {
        opts: { runId: run.messageId },
        runFollowup: vi.fn(async () => {}),
      }),
    );
    try {
      await vi.waitFor(() => expect(queueIdentity).toBeDefined());
      const input = expectDefined(run.controllerInput, "steer source");
      expect(readSessionControllerSteerNow(input)).toEqual({
        status: "blocked",
        tools: [queueIdentity],
      });
      committed.resolve();
      await expect(steering).resolves.toBe("handled");
      expect(readSessionControllerSteerNow(input)).toBeUndefined();
    } finally {
      committed.resolve();
      clearSessionQueues([key], "reset", getSessionControllerEntryForOperation(operation).target);
      operation.complete();
      await steering;
    }
  });
});

it("adopts active steering through prepared policy without caller-thread SQL", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async () => {
    const key = "agent:main:active-worker-steering";
    const policyKey = "agent:main:active-worker-policy";
    const config: OpenClawConfig = {
      agents: { defaults: { sandbox: { mode: "all" } }, entries: { main: {} } },
      tools: { sandbox: { tools: { deny: ["exec"] } } },
    };
    setRuntimeConfigSnapshot(config);
    await upsertSessionEntryCore(
      { agentId: "main", sessionKey: policyKey },
      { sessionId: "policy", updatedAt: 1, sandboxMode: "off" },
    );
    const run = createQueueTestRun({
      prompt: "use the new requirements",
      messageId: "incoming-steer",
      originatingChannel: "webchat",
    });
    run.operatorAuthority = steeringRequester();
    Object.assign(run.run, {
      agentId: "main",
      sessionKey: key,
      runtimePolicySessionKey: policyKey,
      senderIsOwner: true,
      config,
    });
    const { operation, fingerprint } = await prepareOperation(run);
    const delivered: string[] = [];
    attachSteerBackend(operation, fingerprint, {
      cancel() {},
      ...preparedDelivery(delivered),
    });
    const resultState: ReplyOperationRunState = {};
    const followup = vi.fn(async () => {});
    const calls = observeMainThreadSql();
    try {
      await expect(
        runActiveReplySteer(
          createSteerParams(key, run, operation, {
            opts: { runId: "incoming-steer" },
            replyOperationRunState: resultState,
            runFollowup: followup,
          }),
        ),
      ).resolves.toBe("handled");
      expect(delivered).toEqual([run.prompt]);
      expect(resultState.admission).toEqual({ status: "accepted", mode: "steer" });
      expect(followup).not.toHaveBeenCalled();
      calls.expectIdle();
    } finally {
      calls.restore();
      clearSessionQueues([key], "reset", getSessionControllerEntryForOperation(operation).target);
      operation.complete();
    }
  });
});

it.for([
  { key: "agent:main:main", incoming: "requester-c", steered: true },
  { key: "agent:main:main", incoming: "requester-d", steered: false },
  { key: "agent:main:dashboard:collaboration", incoming: "requester-d", steered: true },
])(
  "keeps request credit with its tools during steering: $key / $incoming",
  async ({ key, incoming, steered }, { signal }) => {
    await withOpenClawTestState({ scenario: "minimal" }, async () => {
      const config: OpenClawConfig = { agents: { entries: { main: {} } } };
      setRuntimeConfigSnapshot(config);
      const original = createQueueTestRun({
        prompt: "original task",
        messageId: "original-request",
        originatingChannel: "discord",
      });
      Object.assign(original.run, {
        agentId: "main",
        sessionKey: key,
        senderIsOwner: false,
        gitContributorProfileId: "requester-c",
        config,
      });
      await upsertSessionEntryCore(
        { agentId: "main", sessionKey: key },
        { sessionId: original.run.sessionId, updatedAt: 1 },
      );
      const { operation, fingerprint } = await prepareOperation(original);
      const delivered: string[] = [];
      attachSteerBackend(operation, fingerprint, preparedDelivery(delivered));
      const run = createQueueTestRun({
        prompt: "make the requested PR",
        messageId: "incoming-request",
        originatingChannel: "discord",
      });
      run.run = { ...original.run, gitContributorProfileId: incoming };
      const resultState: ReplyOperationRunState = {};
      const followupDelivered = createDeferred<FollowupRun>();
      const followup = vi.fn(async (value: FollowupRun) => {
        followupDelivered.resolve(value);
      });
      try {
        await expect(
          runActiveReplySteer(
            createSteerParams(key, run, operation, {
              opts: { runId: "incoming-request" },
              replyOperationRunState: resultState,
              runFollowup: followup,
            }),
          ),
        ).resolves.toBe("handled");
        expect(delivered).toEqual(steered ? [run.prompt] : []);
        expect(resultState.admission).toEqual({
          status: "accepted",
          mode: steered ? "steer" : "followup",
          ...(!steered ? { reason: "steering-unavailable" } : {}),
        });
        expect(original.run.gitContributorProfileId).toBe("requester-c");
        if (!steered) {
          const queue = getExistingFollowupQueue(key);
          expect(new Set([...(queue?.items ?? []), ...(queue?.inFlight ?? [])])).toContain(run);
          operation.complete();
          expect(
            (await withinTest(followupDelivered.promise, signal)).run.gitContributorProfileId,
          ).toBe("requester-d");
          expect(followup).toHaveBeenCalledOnce();
        }
      } finally {
        clearSessionQueues([key], "reset", getSessionControllerEntryForOperation(operation).target);
        operation.complete();
      }
    });
  },
);

it.for([undefined, true])(
  "retains other Discord requesters without consuming their requests (collaboration=%s)",
  async (allowCollaborativeSteering, { signal }) => {
    await withOpenClawTestState({ scenario: "minimal" }, async () => {
      const key = "agent:main:discord-request-retention";
      const original = createQueueTestRun({
        prompt: "find instrumental music",
        messageId: "original",
        originatingChannel: "discord",
      });
      Object.assign(original.run, {
        agentId: "main",
        sessionKey: key,
        messageProvider: "discord",
        chatType: "channel",
        conversationId: "room",
        senderId: "alice",
        config: { messages: { queue: { allowCollaborativeSteering } } },
      });
      const { operation, fingerprint } = await prepareOperation(original);
      const injected: string[] = [];
      attachSteerBackend(operation, fingerprint, preparedDelivery(injected));
      const runs = (
        [
          ["bob", "second", "what changed in the instructions?"],
          ["carol", "third", "check the patch"],
          ["bob", "cancelled", "cancel this queued request"],
        ] as const
      ).map(([senderId, messageId, prompt]) => {
        const run = createQueueTestRun({ prompt, messageId, originatingChannel: "discord" });
        run.run = { ...original.run, senderId };
        return run;
      });
      const completed = createDeferred();
      const executed: string[] = [];
      const followup = async (run: FollowupRun) => {
        executed.push(run.messageId!);
        if (executed.length === 2) {
          completed.resolve();
        }
      };
      const steer = (run: FollowupRun) =>
        runActiveReplySteer(
          createSteerParams(key, run, operation, {
            runFollowup: followup,
            sessionCtx: {
              Provider: "discord",
              OriginatingChannel: "discord",
              SessionKey: key,
              ChatId: "room",
              ChatType: "channel",
              SenderId: run.run.senderId,
            },
          }),
        );
      try {
        for (const run of runs) {
          await steer(run);
        }
        await steer(runs[0]!);
        clearSessionQueues(
          [key],
          "reset",
          getSessionControllerEntryForOperation(operation).target,
          [runs[2]!.controllerInput!],
        );
        expect(injected).toEqual([]);
        expect(executed).toEqual([]);
        expect(operation.result).toBeNull();
        operation.complete();
        await withinTest(completed.promise, signal);
        await Promise.all(runs.map((run) => run.controllerInput!.settlement.promise));
        expect(executed).toEqual(["second", "third"]);
      } finally {
        clearSessionQueues([key], "reset", getSessionControllerEntryForOperation(operation).target);
        operation.complete();
      }
    });
  },
);

const DISCORD_KEY = "agent:main:discord-steering";
const DISCORD_CONFIG: OpenClawConfig = {
  messages: { queue: { allowCollaborativeSteering: true } },
};

function discordRun(
  message: Parameters<typeof createQueueTestRun>[0],
  fields: Partial<FollowupRun["run"]>,
): FollowupRun {
  const run = createQueueTestRun({ ...message, originatingChannel: "discord" });
  Object.assign(run.run, {
    agentId: "main",
    sessionKey: DISCORD_KEY,
    messageProvider: "discord",
    chatType: "channel",
    config: DISCORD_CONFIG,
    ...fields,
  });
  return run;
}

async function steerFromDiscord(
  original: FollowupRun,
  authority: ReturnType<typeof prepareReplyToolAuthority>,
  correction: {
    sender: string;
    agentAccountId?: string;
    conversationId?: string;
    messageThreadId?: string;
    context?: Partial<Parameters<typeof runActiveReplySteer>[0]["sessionCtx"]>;
    steeringIntent?: Parameters<typeof runActiveReplySteer>[0]["steeringIntent"];
  },
  signal: AbortSignal,
): Promise<"steered" | "waited"> {
  const {
    sender,
    agentAccountId,
    conversationId = "room",
    messageThreadId,
    context,
    steeringIntent,
  } = correction;
  const { operation, fingerprint } = await prepareOperation(original, authority);
  const injected: string[] = [];
  attachSteerBackend(operation, fingerprint, preparedDelivery(injected));
  const run = discordRun(
    { prompt: "use instrumental music only", messageId: "correction" },
    { conversationId, messageThreadId, agentAccountId, senderId: sender },
  );
  const sessionCtx = {
    Provider: "discord",
    OriginatingChannel: "discord",
    SessionKey: DISCORD_KEY,
    ChatId: conversationId,
    MessageThreadId: messageThreadId,
    ChatType: "channel",
    SenderId: sender,
    AccountId: agentAccountId,
    ...context,
  };
  const followed = createDeferred();
  const runFollowup = vi.fn(async () => followed.resolve());
  try {
    await runActiveReplySteer(
      createSteerParams(DISCORD_KEY, run, operation, {
        ...(steeringIntent ? { steeringIntent } : {}),
        runFollowup,
        sessionCtx,
      }),
    );
    const steered = injected.length > 0;
    expect(runFollowup).not.toHaveBeenCalled();
    operation.complete();
    if (steered) {
      expect(injected).toEqual([run.prompt]);
    } else {
      await withinTest(followed.promise, signal);
    }
    await run.controllerInput?.settlement.promise;
    expect(runFollowup).toHaveBeenCalledTimes(steered ? 0 : 1);
    return steered ? "steered" : "waited";
  } finally {
    clearSessionQueues(
      [DISCORD_KEY],
      "reset",
      getSessionControllerEntryForOperation(operation).target,
    );
    operation.complete();
  }
}

it.for([
  { sender: "alice", command: false },
  { sender: "alice", command: true },
  { sender: "bob", command: true },
])(
  "preserves existing steering rules for sender=$sender explicit=$command",
  async ({ sender, command }, { signal }) => {
    await withOpenClawTestState({ scenario: "minimal" }, async () => {
      const original = discordRun(
        { prompt: "find music", messageId: "original" },
        { conversationId: "room", senderId: "alice" },
      );
      const context = command
        ? {
            CommandSource: "text" as const,
            CommandAuthorized: true,
            CommandBody: "/steer use instrumental music only",
          }
        : undefined;
      expect(
        await steerFromDiscord(
          original,
          prepareReplyToolAuthority(original),
          { sender, context },
          signal,
        ),
      ).toBe(sender === "alice" ? "steered" : "waited");
    });
  },
);

it.for([
  { turn: "command", sender: "alice", where: "channel", outcome: "steered" },
  { turn: "command", sender: "bob", where: "channel", outcome: "waited" },
  { turn: "command", sender: "alice", where: "thread", outcome: "steered" },
  { turn: "command", sender: "bob", where: "thread", outcome: "waited" },
  { turn: "command", sender: "alice", where: "another bot's thread", outcome: "waited" },
  { turn: "image", sender: "alice", where: "channel", outcome: "steered" },
  { turn: "image", sender: "bob", where: "channel", outcome: "waited" },
  { turn: "web chat", sender: "bob", where: "channel", outcome: "waited" },
])(
  "Discord $where: $sender's message during alice's $turn turn $outcome",
  async ({ turn, sender, where, outcome }, { signal }) => {
    await withOpenClawTestState({ scenario: "minimal" }, async () => {
      const place =
        where === "channel" ? undefined : { conversationId: "thread", messageThreadId: "thread" };
      const correctionPlace = {
        ...place,
        ...(where === "another bot's thread" ? { agentAccountId: "second-bot" } : {}),
      };
      const image = turn === "image";
      const original = discordRun(
        { prompt: "continue", messageId: "original" },
        { senderId: undefined },
      );
      const origin = {
        sessionKey: DISCORD_KEY,
        messageProvider: "discord",
        conversationId: "room",
        messageThreadId: place?.messageThreadId,
        senderId: "alice",
      };
      const sourceSessionKey = "image_generate:sample";
      if (turn !== "web chat") {
        original.run.requesterOrigin = origin;
      }
      if (image) {
        original.run.inputProvenance = {
          kind: "inter_session",
          sourceSessionKey,
          sourceTool: "image_generate",
        };
      } else if (turn === "web chat") {
        original.operatorAuthority = createTestOperatorAuthority({
          profileId: GATEWAY_OWNER_PROFILE_ID,
          scopes: ["operator.admin"],
          source: {},
        });
        bindSharedGatewayOwnerRunAuthority(original.operatorAuthority);
      } else {
        Object.assign(original.run, {
          inputProvenance: { kind: "internal_system", sourceTool: "exec" },
          internalEventExecution: {
            requesterOrigin: origin,
            requesterSteerEligible: true,
          },
        });
      }
      const prepare = () => prepareReplyRunToolAuthority(original, undefined);
      const authority = image
        ? withImageCompletionSteering(
            { origin, sourceSessionKey, sessionId: original.run.sessionId },
            prepare,
          )
        : prepare();
      expect(
        await steerFromDiscord(
          original,
          authority,
          { sender, ...correctionPlace, steeringIntent: { kind: "continue-existing" } },
          signal,
        ),
      ).toBe(outcome);
    });
  },
);

it.for([{ mayJoin: true as const }, { mayJoin: undefined }])(
  "joins another session's one-way task only with the web chat mark: $mayJoin",
  async ({ mayJoin }, { signal }) => {
    await withOpenClawTestState({ scenario: "minimal" }, async () => {
      const key = "agent:main:peer-task-steering";
      const runId = "peer-task";
      const run = createQueueTestRun({
        prompt: "wrong file",
        messageId: "correction",
        originatingChannel: "webchat",
      });
      Object.assign(run.run, { agentId: "main", sessionKey: key, senderIsOwner: true });
      const { operation, fingerprint } = await prepareOperation(run);
      registerAgentRunContext(runId, { replyOwnedByPeerSession: true, peerRunJoinable: true });
      const injected: string[] = [];
      attachSteerBackend(operation, fingerprint, {
        runId,
        supportsUserReplyPromotion: true,
        ...preparedDelivery(injected),
      });
      const followed = createDeferred();
      try {
        await runActiveReplySteer(
          createSteerParams(key, run, operation, {
            runFollowup: async () => followed.resolve(),
            sessionCtx: { Provider: "webchat", SessionKey: key, MayJoinPeerRun: mayJoin },
          }),
        );
        expect(injected).toEqual(mayJoin ? [run.prompt] : []);
        operation.complete();
        if (!mayJoin) {
          await withinTest(followed.promise, signal);
        }
      } finally {
        clearAgentRunContext(runId);
        clearSessionQueues([key], "reset", getSessionControllerEntryForOperation(operation).target);
        operation.complete();
      }
    });
  },
);
