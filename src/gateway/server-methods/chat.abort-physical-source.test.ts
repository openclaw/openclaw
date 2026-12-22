// oxfmt-ignore
import { useChatAbortRegistryFixture } from "./chat.abort-registry.test-support.js";
import { expect, it, vi } from "vitest";
import { createTestOperatorAuthority } from "../../agents/admitted-run-context.test-support.js";
import { loadTranscriptEvents } from "../../config/sessions/session-accessor.js";
import { preparePhysicalSessionStorePath } from "../../config/sessions/session-store-path.js";
import { bindPluginGatewayAccessPolicy } from "../../plugins/gateway-access-policy-registration.js";
import type { PluginGatewayAccessPolicyV2 } from "../../plugins/gateway-access-policy.types.js";
import { createOwnedTestInstance } from "../../plugins/plugin-instance.test-support.js";
import { chatRef } from "../../sessions/chat-ref.js";
import { getRpcSource } from "../../sessions/session-controller.rpc-sources.js";
import { ensureProfileForEmail } from "../../state/user-profiles.js";
import type { WorkerProcessRequestersResult } from "../../worker/worker-process-observation.js";
import { stopWorkStartedBy } from "../chat-abort-stop-work.js";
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

it("holds an ID switch while a legacy worker retains processes without lineage", async () => {
  const placement = {
    state: "active",
    executionMode: "worker-turn",
    agentId: "main",
    sessionKey: "agent:main:legacy",
    sessionId: "legacy",
    environmentId: "worker",
    activeOwnerEpoch: 2,
    generation: 3,
  };
  const observeProcesses = vi
    .fn()
    .mockResolvedValueOnce({
      processes: [{ status: "running", processId: "build-1", tail: "private" }],
      truncated: false,
    })
    .mockResolvedValueOnce({ processes: [], truncated: false });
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
      const stop = () =>
        stopWorkStartedBy(context, {
          openclawIdLineage: { clawId: "old", rootPub: "root" },
          stopReason: "access-removed",
        });
      expect(await stop()).toEqual({
        status: "unconfirmed",
        workerIds: [placement.environmentId],
        runningProcesses: [{ workerId: "worker", processId: "build-1" }],
      });
      expect(await stop()).toEqual({ status: "stopped" });
    },
  });
  expect(observeProcesses.mock.calls.map(([call]) => call.operation)).toEqual([
    { action: "list" },
    { action: "list" },
  ]);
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

it("does not cancel a captured local source when the audience incarnation fence changes", async () => {
  const { id: profileId } = ensureProfileForEmail("audience-fence@example.test");
  const key = "agent:main:audience-fence";
  const storePath = await preparePhysicalSessionStorePath({
    agentId: "main",
    sessionKey: key,
    storePath: await writeSession(key, "same-session", "main"),
  });
  const active = createActiveRun(key, { agentId: "main", sessionId: "same-session", storePath });
  active.adapter.initiatingPersonalOperator = createTestOperatorAuthority({
    profileId,
    scopes: [],
  });
  const context = createChatAbortContext({ sources: [["audience-fence-run", active]] });
  let checks = 0;
  await invokeChatAbortHandler({
    context,
    request: { sessionKey: key },
    handler: async ({ context: owner }) => {
      await expect(
        stopWorkStartedBy(owner, {
          profileId,
          session: {
            ...chatRef({ agentId: "main", storePath, sessionKey: key }),
            sessionId: "same-session",
          },
          stopReason: "access-removed",
          sessionLifecycleFence: {
            lifecycleRevision: "old-revision",
            assertCurrent: () => {
              if (++checks === 2) {
                throw new Error("same session id, new lifecycle");
              }
            },
          },
        }),
      ).rejects.toThrow("new lifecycle");
      expect(active.input.abortSignal.aborted).toBe(false);
    },
  });
});

it("does not dispatch an unfenced delayed worker Stop for audience loss", async () => {
  const listAsync = vi.fn(async () => []);
  const observeProcesses = vi.fn();
  const context = createChatAbortContext({
    workerSessionPlacementService: { listAsync },
    workerEnvironmentService: { observeProcesses },
  });
  await invokeChatAbortHandler({
    context,
    request: { sessionKey: "agent:main:audience-fence" },
    handler: async ({ context: owner }) => {
      const result = await stopWorkStartedBy(owner, {
        profileId: "person",
        session: {
          ...chatRef({
            agentId: "main",
            storePath: "/isolated/store",
            sessionKey: "agent:main:audience-fence",
          }),
          sessionId: "same-session",
        },
        stopReason: "access-removed",
        sessionLifecycleFence: { lifecycleRevision: "old-revision", assertCurrent: () => {} },
      });
      expect(result).toMatchObject({ status: "unconfirmed" });
      expect(listAsync).not.toHaveBeenCalled();
      expect(observeProcesses).not.toHaveBeenCalled();
    },
  });
});
