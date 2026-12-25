import { expectDefined } from "@openclaw/normalization-core/expect";
import { afterEach, expect, it, vi } from "vitest";
import { createDeferred, withinTest } from "../../../test/helpers/promise.js";
import { createTestOperatorAuthority } from "../../agents/admitted-run-context.test-support.js";
import { setRuntimeConfigSnapshot } from "../../config/runtime-snapshot.js";
import { upsertSessionEntryCore } from "../../config/sessions/session-accessor.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { getSessionControllerEntryForOperation } from "../../sessions/session-controller.state.js";
import * as controllerState from "../../sessions/session-controller.state.js";
import { readSessionControllerSteerNow } from "../../sessions/session-controller.steer.js";
import { testing } from "../../sessions/session-controller.test-support.js";
import { observeMainThreadSql } from "../../test-utils/main-thread-sql-spies.test-support.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { runActiveReplySteer } from "./agent-runner-steer-adoption.js";
import {
  attachSteerBackend,
  createSteerParams,
} from "./agent-runner-steer-adoption.test-support.js";
import { clearSessionQueues } from "./queue/cleanup.js";
import { getExistingFollowupQueue } from "./queue/state.js";
import type { FollowupRun } from "./queue/types.js";
import type { ReplyOperationRunState } from "./reply-operation-run-state.js";
import { createTestReplyOperation } from "./reply-run-registry.test-helpers.js";
import { prepareReplyRunToolAuthority, prepareReplyToolAuthority } from "./reply-tool-authority.js";
import { createQueueTestRun } from "./reply-tool-authority.test-support.js";

afterEach(() => {
  testing.resetSessionControllerForTest();
  vi.restoreAllMocks();
});

async function prepareOperation(run: FollowupRun) {
  const { sessionKey, sessionId } = run.run;
  const operation = createTestReplyOperation({ sessionKey, sessionId });
  await operation.bindToolAuthoritySnapshotAsync(prepareReplyToolAuthority(run));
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

it("consumes human steering once after the same logical owner recovers its detached backend", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async () => {
    const key = "agent:main:recovered-worker-steering";
    const run = createQueueTestRun({
      prompt: "use these new human requirements",
      messageId: "recovery-human-input",
      originatingChannel: "webchat",
    });
    Object.assign(run.run, { agentId: "main", sessionKey: key, senderIsOwner: true });
    const { operation, fingerprint } = await prepareOperation(run);
    const oldQueue = vi.fn(async () => {});
    attachSteerBackend(operation, fingerprint, { runId: "old-attempt", queueMessage: oldQueue });
    const oldBackend = getSessionControllerEntryForOperation(operation).attachment?.backend?.handle;
    expect(oldBackend).toBeDefined();
    operation.detachBackend(oldBackend!);
    const readiness = vi.spyOn(controllerState, "waitForReplyOperationBackend");
    const followup = vi.fn(async () => {});
    const resultState: ReplyOperationRunState = {};
    const delivered: string[] = [];
    const recoveredQueue = vi.fn<
      NonNullable<Parameters<typeof attachSteerBackend>[2]["queueMessageAsync"]>
    >(async (text, options, preparation) => {
      await preparation.prepareCurrent();
      preparation.assertCurrent();
      delivered.push(text);
      options?.onQueueAccepted?.(true);
    });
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
      attachSteerBackend(operation, fingerprint, {
        runId: "recovered-attempt",
        async queueMessage() {
          throw new Error("Expected awaited steering preparation");
        },
        queueMessageAsync: recoveredQueue,
      });
      await expect(steering).resolves.toBe("handled");
      expect(delivered).toEqual([run.prompt]);
      expect(recoveredQueue).toHaveBeenCalledOnce();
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

it.each([
  { speaker: "the same person", profileId: "alice", accepted: true },
  { speaker: "someone else", profileId: "bob", accepted: false },
  {
    speaker: "someone else in a subagent chat",
    profileId: "bob",
    key: "agent:main:subagent:talk-wake",
    accepted: false,
  },
  {
    speaker: "the same person with read-only tools",
    profileId: "alice",
    toolsAllow: ["read"],
    accepted: false,
  },
])(
  "handles a Talk follow-up from $speaker during a command wake",
  async ({ profileId, key = "agent:main:talk-wake", toolsAllow, accepted }) => {
    await withOpenClawTestState({ scenario: "minimal" }, async () => {
      const config: OpenClawConfig = {
        agents: { entries: { main: {} } },
        messages: { queue: { allowCollaborativeSteering: true } },
      };
      setRuntimeConfigSnapshot(config);
      const person = (id: string) =>
        createTestOperatorAuthority({
          profileId: id,
          scopes: ["operator.admin", "operator.read", "operator.write"],
          source: {},
        });
      const wake = createQueueTestRun({
        prompt: "command finished",
        messageId: "command-wake",
        originatingChannel: "webchat",
      });
      wake.operatorAuthority = person("alice");
      Object.assign(wake.run, {
        agentId: "main",
        sessionKey: key,
        messageProvider: "webchat",
        senderIsOwner: true,
        config,
        inputProvenance: { kind: "internal_system", sourceTool: "exec" },
      });
      const entry = { sessionId: wake.run.sessionId, updatedAt: 1 };
      await upsertSessionEntryCore({ agentId: "main", sessionKey: key }, entry);
      const operation = createTestReplyOperation({
        sessionKey: key,
        sessionId: wake.run.sessionId,
      });
      await operation.bindToolAuthoritySnapshotAsync(prepareReplyRunToolAuthority(wake, entry));
      const fingerprint = await operation.bindToolAuthorityRouteAsync(wake.run);
      const injected: unknown[] = [];
      attachSteerBackend(operation, fingerprint, {
        async queueMessage() {
          throw new Error("Expected awaited steering");
        },
        async queueMessageAsync(text, options, preparation) {
          await preparation.prepareCurrent();
          preparation.assertCurrent();
          injected.push({ text, mayAnswerQuestion: options?.allowPendingUserInputAnswer });
          options?.onQueueAccepted?.(true);
        },
      });
      const run = createQueueTestRun({
        prompt: "also check the docs",
        messageId: "talk-follow-up",
        originatingChannel: "webchat",
      });
      const inputProvenance = {
        kind: "internal_system" as const,
        sourceTool: "openclaw_agent_consult",
      };
      run.operatorAuthority = person(profileId);
      run.toolsAllow = toolsAllow;
      run.run = { ...wake.run, inputProvenance };
      const resultState: ReplyOperationRunState = {};
      try {
        await expect(
          runActiveReplySteer(
            createSteerParams(key, run, operation, {
              opts: { runId: "talk-follow-up" },
              replyOperationRunState: resultState,
              runFollowup: vi.fn(async () => {}),
              steeringIntent: { kind: "continue-existing" },
              sessionEntry: entry,
              sessionCtx: {
                Provider: "webchat",
                Surface: "webchat",
                OriginatingChannel: "webchat",
                SessionKey: key,
                InputProvenance: inputProvenance,
              },
            }),
          ),
        ).resolves.toBe("handled");
        expect(injected).toEqual(accepted ? [{ text: run.prompt, mayAnswerQuestion: false }] : []);
        expect(resultState.admission).toMatchObject({
          status: "accepted",
          mode: accepted ? "steer" : "followup",
        });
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

it.for([
  { sender: "alice", command: false },
  { sender: "alice", command: true },
  { sender: "bob", command: true },
])(
  "preserves existing steering rules for sender=$sender explicit=$command",
  async ({ sender, command }, { signal }) => {
    await withOpenClawTestState({ scenario: "minimal" }, async () => {
      const key = "agent:main:discord-steering-controls";
      const original = createQueueTestRun({
        prompt: "find music",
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
        config: { messages: { queue: { allowCollaborativeSteering: true } } },
      });
      const { operation, fingerprint } = await prepareOperation(original);
      const injected: string[] = [];
      attachSteerBackend(operation, fingerprint, preparedDelivery(injected));
      const run = createQueueTestRun({
        prompt: "use instrumental music only",
        messageId: "correction",
        originatingChannel: "discord",
      });
      run.run = { ...original.run, senderId: sender };
      const followed = createDeferred();
      try {
        await runActiveReplySteer(
          createSteerParams(key, run, operation, {
            runFollowup: async () => {
              followed.resolve();
            },
            sessionCtx: {
              Provider: "discord",
              OriginatingChannel: "discord",
              SessionKey: key,
              ChatId: "room",
              ChatType: "channel",
              SenderId: sender,
              ...(command
                ? {
                    CommandSource: "text",
                    CommandAuthorized: true,
                    CommandBody: "/steer use instrumental music only",
                  }
                : {}),
            },
          }),
        );
        expect(injected).toEqual(sender === "alice" ? [run.prompt] : []);
        operation.complete();
        if (sender !== "alice") {
          await withinTest(followed.promise, signal);
        }
        await run.controllerInput?.settlement.promise;
      } finally {
        clearSessionQueues([key], "reset", getSessionControllerEntryForOperation(operation).target);
        operation.complete();
      }
    });
  },
);
