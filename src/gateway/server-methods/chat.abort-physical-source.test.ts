// Preserve registry module setup before modules that consume it.
// oxfmt-ignore
import { useChatAbortRegistryFixture } from "./chat.abort-registry.test-support.js";
import { expect, it, vi } from "vitest";
import { awaitGateBeforeSettlement, withinTest } from "../../../test/helpers/promise.js";
import { createTestOperatorAuthority } from "../../agents/admitted-run-context.test-support.js";
import { runAgentTurnWithOutcome } from "../../auto-reply/reply/agent-runner-execution-outcome.js";
import type { AgentTurnParams } from "../../auto-reply/reply/agent-runner-execution.types.js";
import { createTestFollowupRun } from "../../auto-reply/reply/agent-runner.test-fixtures.js";
import { createQuietTypingSignaler } from "../../auto-reply/reply/reply.test-helpers.js";
import { loadTranscriptEvents } from "../../config/sessions/session-accessor.js";
import { preparePhysicalSessionStorePath } from "../../config/sessions/session-store-path.js";
import {
  currentExecRequestOwners,
  type ExecRequestOwner,
} from "../../infra/exec-request-context.js";
import { bindPluginGatewayAccessPolicy } from "../../plugins/gateway-access-policy-registration.js";
import type { PluginGatewayAccessPolicyV2 } from "../../plugins/gateway-access-policy.types.js";
import { createOwnedTestInstance } from "../../plugins/plugin-instance.test-support.js";
import { bindPluginWorkAccessPolicy } from "../../plugins/work-access-policy-registration.js";
import type { PluginWorkAccessLifetime } from "../../plugins/work-access-policy.types.js";
import { chatRef } from "../../sessions/chat-ref.js";
import { withSessionTurn } from "../../sessions/session-controller.admission.js";
import { getSessionControllerSourceIdentity } from "../../sessions/session-controller.identity.js";
import { bindSessionControllerSource } from "../../sessions/session-controller.mailbox.js";
import { getRpcSource } from "../../sessions/session-controller.rpc-sources.js";
import { ensureProfileForEmail } from "../../state/user-profiles.js";
import type { WorkerProcessRequestersResult } from "../../worker/worker-process-observation.js";
import { stopWorkStartedBy } from "../chat-abort-stop-work.js";
import { bindWorkAccessStopOwner } from "../work-access-stop-owner.js";
import {
  createActiveRun,
  createChatAbortContext,
  invokeChatAbortHandler,
} from "./chat.abort.test-helpers.js";

const { writeSession } = useChatAbortRegistryFixture();

it("limits a membership Stop to the recorded physical global conversation", async () => {
  const { id: profileId } = ensureProfileForEmail("global-member@example.test");
  const leftPath = await preparePhysicalSessionStorePath({
    agentId: "main",
    sessionKey: "global",
    storePath: await writeSession("global", "left-global", "main"),
  });
  const rightPath = await preparePhysicalSessionStorePath({
    agentId: "other",
    sessionKey: "global",
    storePath: await writeSession("global", "right-global", "other"),
  });
  const left = createActiveRun("global", {
    agentId: "main",
    sessionId: "left-global",
    storePath: leftPath,
  });
  const right = createActiveRun("global", {
    agentId: "other",
    sessionId: "right-global",
    storePath: rightPath,
  });
  for (const run of [left, right]) {
    run.adapter.initiatingPersonalOperator = createTestOperatorAuthority({
      profileId,
      scopes: [],
    });
  }
  await invokeChatAbortHandler({
    context: createChatAbortContext({
      sources: [
        ["left-global-run", left],
        ["right-global-run", right],
      ],
    }),
    request: { sessionKey: "global" },
    handler: async ({ context }) => {
      await stopWorkStartedBy(context, {
        profileId,
        session: {
          ...chatRef({ agentId: "main", storePath: leftPath, sessionKey: "global" }),
          sessionId: "left-global",
        },
        stopReason: "access-removed",
      });
    },
  });
  expect(left.input.abortSignal.aborted).toBe(true);
  expect(right.input.abortSignal.aborted).toBe(false);
  const leftEvents = await loadTranscriptEvents({
    agentId: "main",
    storePath: leftPath,
    sessionKey: "global",
    sessionId: "left-global",
  });
  const rightEvents = await loadTranscriptEvents({
    agentId: "other",
    storePath: rightPath,
    sessionKey: "global",
    sessionId: "right-global",
  });
  expect(JSON.stringify(leftEvents)).toContain("Stopped 1 run");
  expect(JSON.stringify(rightEvents)).not.toContain("Stopped 1 run");
});

it("stops an admitted channel source without an RPC projection", async () => {
  const { id: profileId } = ensureProfileForEmail("channel-member@example.test");
  const context = createChatAbortContext({
    trackExecution: async (run: () => Promise<unknown>) => run(),
  });
  const key = "agent:main:nextcloud-talk:group:owned";
  const otherKey = "agent:main:nextcloud-talk:group:unrelated";
  const source = createActiveRun(key, {
    agentId: "main",
    sessionId: "channel-owned",
    storePath: await writeSession(key, "channel-owned", "main"),
  });
  const other = createActiveRun(otherKey, {
    agentId: "main",
    sessionId: "channel-other",
    storePath: await writeSession(otherKey, "channel-other", "main"),
  });
  source.adapter.initiatingPersonalOperator = createTestOperatorAuthority({
    profileId,
    scopes: [],
  });
  other.adapter.initiatingPersonalOperator = createTestOperatorAuthority({
    profileId: "unrelated",
    scopes: [],
  });
  expect(source.input.protocolRunId).toBeUndefined();
  expect(getRpcSource("channel-owned")).toBeUndefined();
  await invokeChatAbortHandler({
    context,
    request: { sessionKey: key },
    handler: async ({ context: requestContext }) => {
      await stopWorkStartedBy(requestContext, { profileId, stopReason: "access-reduced" });
    },
  });
  expect(source.input.abortSignal.aborted).toBe(true);
  expect(other.input.abortSignal.aborted).toBe(false);
});

it("stops only resource-owning channel sources and their inherited event custody", async ({
  signal,
}) => {
  const { id: profileId } = ensureProfileForEmail("resource-channel@example.test");
  const context = createChatAbortContext({
    trackExecution: async (run: () => Promise<unknown>) => run(),
  });
  const authority = createTestOperatorAuthority({ profileId, scopes: [] });
  const sources = await Promise.all(
    ["original", "event", "unaffected"].map(async (name) => {
      const key = `agent:main:nextcloud-talk:group:resource-${name}`;
      const sessionId = `resource-${name}`;
      const source = createActiveRun(key, {
        agentId: "main",
        sessionId,
        storePath: await writeSession(key, sessionId, "main"),
        queued: true,
      });
      source.adapter.initiatingPersonalOperator = authority;
      expect(source.input.protocolRunId).toBeUndefined();
      expect(getRpcSource(source.input.instance.id)).toBeUndefined();
      return source;
    }),
  );
  const [originalSource, eventSource, unaffectedSource] = sources;
  if (!originalSource || !eventSource || !unaffectedSource) {
    throw new Error("Missing resource source fixture");
  }
  await invokeChatAbortHandler({
    context,
    request: { sessionKey: getSessionControllerSourceIdentity(originalSource.input).sessionKey },
    handler: async ({ context: owner }) => {
      const instance = createOwnedTestInstance("channel-resource-owner");
      bindWorkAccessStopOwner(owner, (selection) => stopWorkStartedBy(owner, selection));
      let access!: PluginWorkAccessLifetime<{ resource: string }>;
      bindPluginWorkAccessPolicy<{ resource: string }>(
        {
          version: 1,
          bindLifetime: (value) => {
            access = value;
          },
        },
        instance,
        () => owner,
      );
      type Admission = {
        dependency: ReturnType<typeof access.attach>;
        owners: readonly ExecRequestOwner[];
      };
      const release = Promise.withResolvers<void>();
      const work: Promise<unknown>[] = [];
      let stopping: ReturnType<typeof access.stopLostAccess> | undefined;
      const begin = (source: (typeof sources)[number], resource: string, previous?: Admission) => {
        const identity = getSessionControllerSourceIdentity(source.input);
        const runId = source.input.instance.id;
        const entered = Promise.withResolvers<Admission>();
        const followupRun = createTestFollowupRun({
          agentId: "main",
          sessionId: identity.sessionId,
          sessionKey: identity.sessionKey,
          messageProvider: "nextcloud-talk",
          ...(previous
            ? {
                internalEventExecution: {
                  execRequestOwners: previous.owners,
                  onStarted: () => {},
                  onTerminal: () => {},
                },
              }
            : {}),
        });
        followupRun.operatorAuthority = authority;
        bindSessionControllerSource(source.input, followupRun);
        const running = withSessionTurn(
          { ...identity, controllerInput: source.input },
          async (replyOperation) => {
            let admitted: Admission | undefined;
            const params: AgentTurnParams = {
              commandBody: followupRun.prompt,
              followupRun,
              sessionCtx: { Provider: "nextcloud-talk", MessageSid: runId },
              replyOperation,
              typingSignals: createQuietTypingSignaler(),
              blockReplyPipeline: null,
              blockStreamingEnabled: false,
              resolvedBlockStreamingBreak: "message_end",
              applyReplyToMode: (payload) => payload,
              shouldEmitToolResult: () => false,
              shouldEmitToolOutput: () => false,
              pendingToolTasks: new Set(),
              sessionKey: identity.sessionKey,
              storePath: identity.storePath,
              getActiveSessionEntry: () => undefined,
              resolvedVerboseLevel: "off",
            };
            const result = await runAgentTurnWithOutcome(params, runId, async () => {
              const owners = currentExecRequestOwners();
              if (!owners?.length) {
                throw new Error("Runner did not acquire exec custody");
              }
              admitted = {
                dependency: previous?.dependency ?? access.attach({ resource }),
                owners,
              };
              return { runId, outcome: { kind: "aborted", reason: "user" } };
            });
            if (!admitted) {
              throw new Error("Runner did not enter");
            }
            entered.resolve(admitted);
            await release.promise;
            return result;
          },
        );
        work.push(running);
        void running.catch(() => {});
        return withinTest(
          awaitGateBeforeSettlement(entered.promise, running, "Source did not enter its runner"),
          signal,
        );
      };
      try {
        const original = await begin(originalSource, "revoked");
        const [, unaffected] = await Promise.all([
          begin(eventSource, "revoked", original),
          begin(unaffectedSource, "retained"),
        ]);
        const cancelled = Promise.all(
          [originalSource, eventSource].map(
            ({ input }) =>
              new Promise<void>((resolve) => {
                input.abortSignal.addEventListener("abort", () => resolve(), { once: true });
              }),
          ),
        );
        stopping = access.stopLostAccess((facts) => facts.resource === "revoked", "access-reduced");
        await withinTest(
          awaitGateBeforeSettlement(
            cancelled,
            stopping,
            "Resource Stop settled without cancelling both exact controller sources",
          ),
          signal,
        );
        expect(original.dependency.signal.aborted).toBe(true);
        expect(unaffectedSource.input.abortSignal.aborted).toBe(false);
        expect(() => unaffected.dependency.assertActive()).not.toThrow();
        release.resolve();
        await expect(stopping).resolves.toEqual({ status: "stopped" });
        await Promise.all(work);
      } finally {
        release.resolve();
        await Promise.allSettled(work);
        await stopping?.catch(() => {});
        await instance.dispose();
      }
    },
  });
});

it("settles only the terminating policy's captured grant and closes its retained capability", async () => {
  const { id: profileId } = ensureProfileForEmail("grant-member@example.test");
  const context = createChatAbortContext({
    trackExecution: async (run: () => Promise<unknown>) => run(),
  });
  const grants = [
    { pluginId: "grant-owner", grantId: "A" },
    { pluginId: "grant-owner", grantId: "B" },
    { pluginId: "another-owner", grantId: "A" },
  ];
  const sources = await Promise.all(
    grants.map(async (gatewayAccessGrant, index) => {
      const key = `agent:main:grant:${index}`;
      const sessionId = `grant-session-${index}`;
      const source = createActiveRun(key, {
        agentId: "main",
        sessionId,
        storePath: await writeSession(key, sessionId, "main"),
      });
      source.adapter.initiatingPersonalOperator = createTestOperatorAuthority({
        profileId,
        scopes: [],
        gatewayAccessGrant,
      });
      return source;
    }),
  );
  await invokeChatAbortHandler({
    context,
    request: { sessionKey: "agent:main:grant:0" },
    handler: async ({ context: owner }) => {
      const instance = createOwnedTestInstance("grant-owner");
      let lifetime!: Parameters<PluginGatewayAccessPolicyV2["bindLifetime"]>[0];
      bindPluginGatewayAccessPolicy(
        {
          version: 2,
          bindLifetime: (value) => {
            lifetime = value;
          },
          authorize: () => undefined,
        },
        instance,
        () => owner,
      );
      try {
        await lifetime.terminateGrant("A");
        expect(sources.map((source) => source.input.abortSignal.aborted)).toEqual([
          true,
          false,
          false,
        ]);
        await instance.dispose();
        expect(() => lifetime.terminateGrant("B")).toThrow("reloaded or disabled");
        expect(sources[1]?.input.abortSignal.aborted).toBe(false);
      } finally {
        await instance.dispose();
      }
    },
  });
});

it("routes retained worker cancellation only to the exact physical conversation", async () => {
  const sessionKey = "global";
  const storePath = await preparePhysicalSessionStorePath({
    agentId: "main",
    sessionKey,
    storePath: await writeSession(sessionKey, "worker-selected", "main"),
  });
  const left = {
    state: "active",
    executionMode: "worker-turn",
    agentId: "main",
    sessionKey,
    sessionId: "worker-selected",
    environmentId: "worker-left",
    activeOwnerEpoch: 2,
    generation: 3,
  };
  const right = {
    ...left,
    agentId: "other",
    sessionId: "worker-unrelated",
    environmentId: "worker-right",
  };
  const release = vi.fn();
  const observeProcesses = vi.fn(
    async (): Promise<{ requested: boolean } | WorkerProcessRequestersResult> => ({
      requested: true,
    }),
  );
  const context = createChatAbortContext({
    workerSessionPlacementService: {
      listAsync: async () => [left, right],
      prepareRuntimeRefresh: async (id: string) => ({
        placement: id === left.sessionId ? left : right,
        assertCurrent: () => {},
        release,
      }),
    },
    workerEnvironmentService: { observeProcesses },
  });
  const session = {
    ...chatRef({ agentId: "main", storePath, sessionKey }),
    sessionId: left.sessionId,
  };
  await invokeChatAbortHandler({
    context,
    request: { sessionKey },
    handler: async ({ context: owner }) => {
      await stopWorkStartedBy(owner, {
        profileId: "selected",
        session: { ...session, storePath: storePath + ".different" },
        stopReason: "access-removed",
      });
      expect(observeProcesses).not.toHaveBeenCalled();
      await stopWorkStartedBy(owner, {
        profileId: "selected",
        session,
        stopReason: "access-removed",
      });
    },
  });
  expect(observeProcesses).toHaveBeenCalledExactlyOnceWith(
    {
      environmentId: left.environmentId,
      ownerEpoch: 2,
      sessionId: left.sessionId,
      placementGeneration: 3,
      operation: { action: "stop-requester", requester: { profileId: "selected" } },
    },
    expect.any(Function),
  );
  expect(release).toHaveBeenCalledTimes(1);
  observeProcesses.mockResolvedValueOnce({
    requesters: [
      {
        runId: "invited-source",
        requester: {
          profileId: "selected",
          sessionWrite: {
            scopes: ["operator.write"],
            sessions: { others: "invited" },
            admittedSend: true,
          },
        },
      },
      {
        runId: "global-source",
        requester: {
          profileId: "selected",
          sessionWrite: {
            scopes: ["operator.write"],
            sessions: { others: "write" },
            admittedSend: true,
          },
        },
      },
    ],
  });
  await invokeChatAbortHandler({
    context,
    request: { sessionKey },
    handler: async ({ context: owner }) => {
      await stopWorkStartedBy(owner, {
        profileId: "selected",
        session,
        stopReason: "access-reduced",
        lostWorkerWriteAccess: (facts) => facts.sessions?.others === "invited",
      });
    },
  });
  expect(observeProcesses).toHaveBeenCalledTimes(3);
  expect(observeProcesses).toHaveBeenLastCalledWith(
    expect.objectContaining({
      operation: {
        action: "stop-requester",
        requester: { profileId: "selected" },
        runId: "invited-source",
      },
    }),
    expect.any(Function),
  );
  expect(release).toHaveBeenCalledTimes(2);
});

it("reports truthful grant and ordinary access-loss Stop outcomes", async () => {
  const placement = {
    state: "active",
    executionMode: "worker-turn",
    agentId: "main",
    sessionKey: "agent:main:grant-worker",
    sessionId: "grant-worker",
    environmentId: "grant-worker-environment",
    activeOwnerEpoch: 2,
    generation: 3,
  };
  const observeProcesses = vi.fn<() => Promise<void>>(async () => {
    throw new Error("worker unavailable");
  });
  await invokeChatAbortHandler({
    context: createChatAbortContext({
      workerSessionPlacementService: {
        listAsync: async () => [placement],
        prepareRuntimeRefresh: async () => ({
          placement,
          assertCurrent: () => {},
          release: () => {},
        }),
      },
      workerEnvironmentService: { observeProcesses },
    }),
    request: { sessionKey: placement.sessionKey },
    handler: async ({ context }) => {
      let lifetime!: Parameters<PluginGatewayAccessPolicyV2["bindLifetime"]>[0];
      bindPluginGatewayAccessPolicy(
        {
          version: 2,
          bindLifetime: (value) => {
            lifetime = value;
          },
          authorize: () => undefined,
        },
        createOwnedTestInstance("grant-owner"),
        () => context,
      );
      await expect(lifetime.terminateGrant("A")).resolves.toEqual({
        status: "unconfirmed",
        workerIds: [placement.environmentId],
      });
      await expect(
        stopWorkStartedBy(context, {
          profileId: "ordinary-member",
          stopReason: "access-reduced",
        }),
      ).resolves.toEqual({ status: "unconfirmed", workerIds: [placement.environmentId] });
      observeProcesses.mockResolvedValueOnce(undefined);
      await expect(lifetime.terminateGrant("A")).resolves.toEqual({ status: "stopped" });
    },
  });
  expect(observeProcesses).toHaveBeenCalledTimes(3);
});
