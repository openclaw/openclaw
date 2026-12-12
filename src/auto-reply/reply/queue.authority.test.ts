import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { awaitGateBeforeSettlement, withinTest } from "../../../test/helpers/promise.js";
import {
  readAdmittedRunOperatorAuthority,
  readPreparedRunOperatorAuthority,
  resolveAdmittedRunActiveAssertion,
  type AdmittedRunOperatorAuthority,
} from "../../agents/admitted-run-context.js";
import { createTestOperatorAuthority } from "../../agents/admitted-run-context.test-support.js";
import { resolveRequesterToolPolicies } from "../../agents/requester-tool-policy.js";
import { DEFAULT_TOOL_DENY } from "../../agents/sandbox/constants.js";
import * as sandboxRuntime from "../../agents/sandbox/runtime-status.js";
import { isToolAllowedByPolicies } from "../../agents/tool-policy-match.js";
import { attachToolAllowlistIntersection } from "../../agents/tool-policy.js";
import { upsertSessionEntryCore } from "../../config/sessions/session-accessor.js";
import * as sessionFacts from "../../config/sessions/session-entry-read-facts.js";
import * as sessionReaders from "../../config/sessions/session-transcript-worker-runtime.js";
import { defaultRuntime } from "../../runtime.js";
import { createDeferredCore } from "../../shared/deferred.js";
import { observeMainThreadSql } from "../../test-utils/main-thread-sql-spies.test-support.js";
import {
  withOpenClawTestState,
  type OpenClawTestState,
} from "../../test-utils/openclaw-test-state.js";
import { cleanupSessionStateForTest } from "../../test-utils/session-state-cleanup.js";
import { buildEmbeddedRunExecutionParams } from "./agent-runner-utils.js";
import { prepareChannelRunAdmission } from "./channel-run-admission.js";
import { createQueueCase as makeQueueCase } from "./queue.case.test-support.js";
import { enqueueFollowupRun, scheduleFollowupDrain } from "./queue.js";
import {
  createQueueTestRun as createRun,
  createQueueSettings,
  installQueueRuntimeErrorSilencer,
} from "./queue.test-helpers.js";
import { resolveFollowupDeliveryStorageKey } from "./queue/delivery-context.js";
import { admitFollowupRunLifecycle, completeFollowupRunLifecycle } from "./queue/lifecycle.js";
import { clearFollowupQueue, getExistingFollowupQueue } from "./queue/state.js";
import { resolveFollowupAbortSignal, type FollowupRun } from "./queue/types.js";
import { replyCallbackCustody } from "./reply-callback-custody.js";
import { resolveStrandedReplyRecovery } from "./stranded-reply-recovery.js";
installQueueRuntimeErrorSilencer();
const keys = new Set<string>();
const queueKey = (key: string) => {
  keys.add(key);
  return key;
};
const createQueueCase = (...args: Parameters<typeof makeQueueCase>) => {
  const q = makeQueueCase(...args);
  queueKey(q.key);
  return q;
};
afterEach(() => {
  keys.forEach((key) => clearFollowupQueue(key, "reset"));
  keys.clear();
});
const webchatRun = (prompt: string, execution: Partial<FollowupRun["run"]> = {}) =>
  createRun({ prompt, originatingChannel: "webchat" }, execution);

async function prepareCollectPolicyRuns(
  state: OpenClawTestState,
  {
    restrictedIndex = 0,
    ownSandbox,
  }: { restrictedIndex?: number; ownSandbox?: "required" | "optional" } = {},
) {
  const sessionKey = "agent:main:collect-policy";
  const policySessionKey = "agent:policy:collect-policy";
  const firstStore = state.statePath("collect-main.sqlite");
  const secondStore = state.statePath("collect-policy.sqlite");
  const storeTemplate = state.statePath("collect-{agentId}.sqlite");
  for (const storePath of ownSandbox ? [firstStore] : [firstStore, secondStore]) {
    await upsertSessionEntryCore(
      { agentId: "policy", sessionKey: policySessionKey, storePath, env: state.env },
      { sessionId: "collect-policy", updatedAt: 1, sandboxMode: "off" },
    );
  }
  if (ownSandbox) {
    await upsertSessionEntryCore(
      { agentId: "main", sessionKey, storePath: firstStore, env: state.env },
      {
        sessionId: "collect-execution",
        updatedAt: 1,
        sandboxMode: "off",
        ...(ownSandbox === "required" ? { sandbox: "required" as const } : {}),
      },
    );
  }
  // Settle setup owners before observing reads, including their WAL maintenance.
  await cleanupSessionStateForTest({ stateDir: state.stateDir, rootPath: state.root });
  // Both runs use main's physical store. A template resolves independently for the policy agent.
  const sources = [firstStore, ownSandbox ? firstStore : storeTemplate].map((store, index) =>
    webchatRun(`policy selection ${index}`, {
      agentId: "main",
      sessionKey,
      runtimePolicySessionKey: policySessionKey,
      senderIsOwner: true,
      gatewayUiCommandTarget: { connId: "shared-browser", profileId: "viewer" },
      clientCaps: ["ui-commands"],
      config: {
        session: { store },
        agents: { defaults: { sandbox: { mode: "all" } }, entries: { main: {}, policy: {} } },
        tools: {
          sandbox: {
            tools: { allow: ["*"], deny: index === restrictedIndex ? ["screen", "theme"] : [] },
          },
        },
      },
    }),
  );
  return { sources, firstStore, secondStore, policySessionKey };
}

async function collectPolicyDeliveries(sources: FollowupRun[], signal: AbortSignal) {
  const q = createQueueCase();
  sources.forEach((source) => q.add(source));
  const sql = observeMainThreadSql();
  try {
    q.start();
    // Wait for both source settlements, even if a regression combined them into one call.
    await withinTest(
      Promise.all(sources.map((source) => source.controllerInput!.settlement.promise)),
      signal,
    );
    sql.expectIdle();
    return q.calls.map(({ prompt, run }) => ({
      prompts: prompt.match(/policy selection [01]/g),
      configFrom: sources.findIndex((source) => source.run.config === run.config),
    }));
  } finally {
    sql.restore();
  }
}

const separatePolicyDeliveries = [
  { prompts: ["policy selection 0"], configFrom: 0 },
  { prompts: ["policy selection 1"], configFrom: 1 },
];
const mergedPolicyDeliveries = [
  { prompts: ["policy selection 0", "policy selection 1"], configFrom: 1 },
];

function createOperatorAuthority() {
  let references = 1;
  const controller = new AbortController();
  const authority: AdmittedRunOperatorAuthority = createTestOperatorAuthority({
    profileId: "guest",
    scopes: ["operator.read", "operator.write"],
    source: {},
    signal: controller.signal,
    retain: () => {
      references += 1;
      return () => {
        references -= 1;
      };
    },
  });
  return {
    authority,
    controller,
    references: () => references,
    releaseRequest: () => {
      references -= 1;
    },
  };
}

function prepareOperatorAdmission(run: FollowupRun, runId: string) {
  return prepareChannelRunAdmission({
    cfg: {},
    runId,
    agentId: "agent",
    ingressKind: "channel",
    boundary: "auto-reply.agent-runner",
    operatorAuthority: run.operatorAuthority,
  });
}

describe("followup queue authority", () => {
  it.each([false, true])(
    "keeps different requesters separate when requests are identical=%s",
    async (identical) => {
      const q = createQueueCase({ mode: "collect", debounceMs: 0 }, 2);
      for (const [index, senderId] of ["alice", "bob", "bob"].entries()) {
        q.enqueue(
          {
            prompt: identical ? "Summarize report.txt" : `${senderId} request ${index}`,
            originatingChannel: "telegram",
            originatingTo: "shared-chat",
          },
          {
            senderId: "shared-receiver",
            requesterOrigin: {
              sessionKey: "agent:research:telegram:group:requesters",
              messageProvider: "telegram",
              senderId,
            },
          },
        );
      }
      await q.drain();
      if (identical) {
        expect(q.calls.map(({ prompt }) => prompt.match(/Summarize report\.txt/g)?.length)).toEqual(
          [1, 2],
        );
      } else {
        expect(q.calls.map(({ prompt }) => prompt.match(/(?:alice|bob) request \d/g))).toEqual([
          ["alice request 0"],
          ["bob request 1", "bob request 2"],
        ]);
        expect(q.calls[0]?.prompt).not.toContain("bob request");
        expect(q.calls[1]?.prompt).not.toContain("alice request");
      }
      expect(q.calls[0]?.run.requesterOrigin?.senderId).toBe("alice");
      expect(q.calls[1]?.run.requesterOrigin?.senderId).toBe("bob");
    },
  );

  it("keeps a restricted sender's tool policy and task root through a collect drain", async () => {
    const q = createQueueCase({ mode: "collect" }, 2);
    const conversationToolPolicy = {
      allow: ["read", "sessions_spawn", "sessions_yield", "subagents"],
      deny: ["exec"],
    };
    for (const restricted of [true, false]) {
      q.enqueue(
        {
          prompt: restricted ? "guest request" : "later unrestricted request",
          originatingChannel: "telegram",
          originatingTo: "chat-1",
        },
        {
          senderId: "sender-1",
          senderIsOwner: false,
          conversationToolPolicy: restricted ? conversationToolPolicy : undefined,
          sessionRoot: "/tmp/requester-task",
          workspaceDir: "/tmp/requester-task",
          thinkingCatalog: [{ provider: "openai", id: "gpt-test", input: ["text"] }],
          skipProviderRuntimeHints: true,
        },
      );
    }
    await q.drain();
    expect(q.calls).toHaveLength(2);
    for (const [index, queued] of q.calls.entries()) {
      const params = await buildEmbeddedRunExecutionParams({
        run: queued.run,
        provider: "openai",
        model: "gpt-test",
        runId: `queued-${index}`,
        sessionCtx: {},
        hasRepliedRef: undefined,
      });
      const policy = resolveRequesterToolPolicies({
        config: params.config,
        agentId: queued.run.agentId,
        senderId: queued.run.senderId,
        conversationPolicy: params.conversationToolPolicy,
      });
      expect(queued.run.senderId).toBe("sender-1");
      expect(params).toMatchObject({
        senderIsOwner: false,
        sessionRoot: "/tmp/requester-task",
        workspaceDir: "/tmp/requester-task",
      });
      expect([
        policy.inheritedToolPolicySource,
        isToolAllowedByPolicies("sessions_spawn", [policy.groupPolicy]),
        isToolAllowedByPolicies("exec", [policy.groupPolicy]),
      ]).toEqual([index === 0 ? "sender" : undefined, true, index !== 0]);
    }
  });

  it("admits consecutive compatible operator input in FIFO order after its request returns", async () => {
    const key = queueKey("test-collect-original-operator");
    const source = createOperatorAuthority();
    const authority = source.authority;
    const variants = [
      authority,
      createTestOperatorAuthority({
        ...authority,
        scopes: ["operator.write", "operator.read", "operator.write"],
      }),
      createTestOperatorAuthority({ ...authority, signal: new AbortController().signal }),
      createTestOperatorAuthority({ ...authority, profileId: "maintainer" }),
      createTestOperatorAuthority({ ...authority, scopes: ["operator.admin"] }),
      createTestOperatorAuthority({ ...authority, source: {} }),
      undefined,
      authority,
    ];
    const observed: Array<{ prompt: string; profileId?: string; scopes?: readonly string[] }> = [];
    const failures: unknown[] = [];
    for (const [index, operatorAuthority] of variants.entries()) {
      enqueueFollowupRun(
        key,
        { ...webchatRun(`request ${index}`), operatorAuthority },
        createQueueSettings(),
      );
    }
    source.releaseRequest();
    scheduleFollowupDrain(key, async (run) => {
      const prepared = prepareOperatorAdmission(run, `queued-operator-${observed.length}`);
      try {
        await admitFollowupRunLifecycle(run);
        const beforeAdmission = readPreparedRunOperatorAuthority(prepared);
        const context = await prepared.admit("embedded");
        const admitted = readAdmittedRunOperatorAuthority(context);
        resolveAdmittedRunActiveAssertion(context)?.();
        observed.push({
          prompt: run.prompt,
          profileId: admitted?.profileId,
          scopes: beforeAdmission?.scopes,
        });
      } catch (error) {
        failures.push(error);
      } finally {
        prepared.close();
        completeFollowupRunLifecycle(run);
      }
    });
    await vi.waitFor(() => expect(getExistingFollowupQueue(key)).toBeUndefined());
    expect(failures).toEqual([]);
    expect(observed.map((run) => [run.profileId, run.prompt.match(/request \d/g)])).toEqual([
      ["guest", ["request 0", "request 1", "request 2"]],
      ["maintainer", ["request 3"]],
      ["guest", ["request 4"]],
      ["guest", ["request 5"]],
      [undefined, ["request 6"]],
      ["guest", ["request 7"]],
    ]);
    expect(observed[2]?.scopes).toEqual(["operator.admin"]);
    expect(source.references()).toBe(0);
  });

  it.for(["older client", "latest client"] as const)(
    "honors %s cancellation ownership after collect admission",
    async (cancellation, { signal }) => {
      const key = queueKey(`test-collect-operator-cancellation-${cancellation}`);
      const source = createOperatorAuthority();
      const firstCancel = new AbortController();
      const secondCancel = new AbortController();
      const done = createDeferredCore();
      const effects: string[] = [];
      for (const [index, abortSignal] of [firstCancel.signal, secondCancel.signal].entries()) {
        enqueueFollowupRun(
          key,
          {
            ...createRun({ prompt: `request ${index}` }),
            operatorAuthority: source.authority,
            abortSignal,
          },
          createQueueSettings(),
        );
      }
      source.releaseRequest();
      scheduleFollowupDrain(key, async (run) => {
        const abortSignal = resolveFollowupAbortSignal(run);
        const prepared = prepareOperatorAdmission(run, "collected-operator-cancellation");
        try {
          await admitFollowupRunLifecycle(run);
          const context = await prepared.admit("embedded");
          const assertCurrent = resolveAdmittedRunActiveAssertion(context)!;
          const performEffect = (label: string) => {
            assertCurrent();
            abortSignal?.throwIfAborted();
            effects.push(label);
          };
          performEffect("before cancellation");
          if (cancellation === "older client") {
            firstCancel.abort();
            expect(abortSignal?.aborted).toBe(false);
            performEffect("after older client cancellation");
          }
          secondCancel.abort();
          expect(() => performEffect("after cancellation")).toThrow();
        } catch (error) {
          done.reject(error);
        } finally {
          prepared.close();
          completeFollowupRunLifecycle(run);
          done.resolve();
        }
      });
      await withinTest(done.promise, signal);
      expect(effects).toEqual(
        cancellation === "older client"
          ? ["before cancellation", "after older client cancellation"]
          : ["before cancellation"],
      );
      expect(source.references()).toBe(0);
    },
  );

  it.each(["old", "new", "summarize"] as const)(
    "releases original source holds exactly once across %s overflow and queue clearing",
    async (dropPolicy) => {
      const key = queueKey(`test-operator-overflow-${dropPolicy}`);
      const source = createOperatorAuthority();
      const runs: ReturnType<typeof createRun>[] = [];
      for (let index = 0; index < 5; index += 1) {
        const run = createRun({ prompt: "request " + index });
        run.operatorAuthority = source.authority;
        runs.push(run);
        enqueueFollowupRun(key, run, createQueueSettings({ cap: 1, dropPolicy }));
      }
      source.releaseRequest();
      await Promise.all(
        runs
          .filter((run) => run.controllerInput?.custody.completed)
          .map((run) => run.controllerInput!.settlement.promise),
      );
      expect(source.references()).toBe(dropPolicy === "summarize" ? 5 : 1);
      clearFollowupQueue(key, "reset");
      clearFollowupQueue(key, "reset");
      await Promise.all(runs.map((run) => run.controllerInput!.settlement.promise));
      expect(source.references()).toBe(0);
    },
  );

  it("retains independent operator and callback holds for a stranded delivery retry", async () => {
    const key = queueKey("test-operator-delivery-retry");
    const source = createOperatorAuthority();
    const parent = createRun({ prompt: "original request" });
    parent.operatorAuthority = source.authority;
    let callbackReferences = 1;
    parent[replyCallbackCustody] = {
      retain: () => {
        callbackReferences++;
        return () => {
          callbackReferences--;
        };
      },
    };
    parent.turnAdoptionLifecycle = {
      onAdopted: () => {},
      onSettled: () => {
        source.releaseRequest();
        callbackReferences--;
      },
    };
    const recovery = resolveStrandedReplyRecovery({
      base: parent,
      payloads: [],
      finalText: "The answer is ready.",
      terminalReply: { disposition: "visible", text: "The answer is ready." },
      sourceReplyDeliveryMode: "message_tool_only",
      sendPolicyDenied: false,
      successfulSourceReplyDelivery: false,

      isRoomEvent: false,
    });
    if (recovery.kind !== "retry") {
      throw new Error("expected source delivery recovery");
    }
    let delivered = false;
    const failures: unknown[] = [];
    enqueueFollowupRun(key, recovery.run, createQueueSettings());
    completeFollowupRunLifecycle(parent);
    await parent.controllerInput!.settlement.promise;
    expect(source.references()).toBe(1);
    expect(callbackReferences).toBe(1);
    expect(recovery.run.turnAdoptionLifecycle).toBeUndefined();
    scheduleFollowupDrain(key, async (run) => {
      try {
        expect(callbackReferences).toBe(1);
        delivered = run.operatorAuthority?.profileId === "guest";
      } catch (error) {
        failures.push(error);
      } finally {
        completeFollowupRunLifecycle(run);
      }
    });
    await vi.waitFor(() => expect(getExistingFollowupQueue(key)).toBeUndefined());
    expect(failures).toEqual([]);
    expect(delivered).toBe(true);
    expect(source.references()).toBe(0);
    expect(callbackReferences).toBe(0);
  });

  it("splits collect batches when queued authority facts change", async () => {
    const q = createQueueCase({ mode: "collect", debounceMs: 0 }, 3);
    const route = { originatingChannel: "slack" as const, originatingTo: "channel:A" };
    const pluginGrant = createRun({ prompt: "plugin grant", ...route });
    pluginGrant.run.runtimePluginToolGrant = {
      pluginId: "workboard",
      toolNames: ["workboard_complete"],
    };
    const scheduled = createRun({ prompt: "scheduled authority", ...route });
    scheduled.run.scheduledToolPolicy = { version: 1, mode: "trusted" };
    const handoff = createRun({ prompt: "trusted handoff", ...route });
    handoff.run.trustedInternalHandoff = {
      kind: "subagent-completion",
      sourceSessionKey: "agent:child",
      targetSessionKey: "agent:parent",
      targetSessionId: "session-1",
      provider: "openai",
      model: "gpt-5.6-luna",
    };
    q.add(pluginGrant);
    q.add(scheduled);
    q.add(handoff);
    q.start();
    await q.done.promise;
    expect(q.calls.map((call) => call.prompt)).toEqual([
      expect.stringContaining("plugin grant"),
      expect.stringContaining("scheduled authority"),
      expect.stringContaining("trusted handoff"),
    ]);
    expect(q.calls[0]?.run.runtimePluginToolGrant).toEqual(pluginGrant.run.runtimePluginToolGrant);
    expect(q.calls[1]?.run.scheduledToolPolicy).toEqual(scheduled.run.scheduledToolPolicy);
    expect(q.calls[2]?.run.trustedInternalHandoff).toEqual(handoff.run.trustedInternalHandoff);
  });

  it.each([
    { mode: "enabled", groups: [[0], [1, 2], [3], [4], [5]] },
    { mode: "disabled", groups: [[0, 1, 2, 3, 4, 5]] },
    { mode: "policy-deny", groups: [[0, 1, 2], [3], [4], [5]] },
  ])(
    "collects turns in order within effective screen and theme authority: $mode",
    async ({ mode, groups }) => {
      const q = createQueueCase({}, 1);
      const targets = [
        { connId: "browser-a", profileId: "profile-a" },
        { connId: "browser-b", profileId: "profile-a" },
        { connId: "browser-b", profileId: "profile-a" },
        { connId: "browser-b", profileId: "profile-b" },
        { connId: "browser-b" },
        { connId: "browser-b", profileId: "profile-a" },
      ];
      for (const [index, gatewayUiCommandTarget] of targets.entries()) {
        const run = webchatRun(`selection ${index + 1}`);
        run.run.gatewayUiCommandTarget = gatewayUiCommandTarget;
        run.run.clientCaps = ["ui-commands"];
        run.run.senderIsOwner = true;
        run.run.approvalReviewerDeviceId = "shared-device";
        run.disableTools = mode === "disabled";
        if (mode === "policy-deny") {
          run.run.config = { tools: { deny: ["screen"] } };
        }
        q.add(run);
      }
      q.start();
      await vi.waitFor(() => expect(getExistingFollowupQueue(q.key)).toBeUndefined());
      expect(q.calls).toHaveLength(groups.length);
      for (const [callIndex, group] of groups.entries()) {
        const call = q.calls[callIndex];
        expect(call?.run.gatewayUiCommandTarget).toEqual(targets[group.at(-1)!]);
        expect(call?.prompt.match(/selection \d+/g)).toEqual(
          group.map((index) => `selection ${index + 1}`),
        );
      }
    },
  );

  it.each(["collect", "overflow"] as const)(
    "rechecks screen policy after an earlier %s delivery waits",
    async (mode) => {
      const entered = createDeferredCore();
      const release = createDeferredCore();
      const settled = createDeferredCore();
      const q = createQueueCase({ cap: mode === "overflow" ? 3 : 50 });
      const sources = Array.from({ length: mode === "overflow" ? 9 : 3 }, (_, index) =>
        webchatRun(`selection ${index}`),
      );
      sources[0]!.run.provider = "earlier-provider";
      for (const index of [1, 2]) {
        const source = sources[index]!;
        source.run.config = { tools: { deny: ["screen", "theme"] } };
        source.run.gatewayUiCommandTarget = { connId: `browser-${index}`, profileId: "viewer" };
        source.run.clientCaps = ["ui-commands"];
        source.run.senderIsOwner = true;
      }
      sources.at(-1)!.turnAdoptionLifecycle = {
        admission: "cancel-only",
        onAdopted: () => {},
        onSettled: settled.resolve,
      };
      try {
        sources.forEach((source) => q.add(source));
        q.start(async (run) => {
          q.calls.push(run);
          if (q.calls.length === 1) {
            entered.resolve();
            await release.promise;
          }
        });
        await entered.promise;
        sources[1]!.run.config = {};
        sources[2]!.run.config = {};
        release.resolve();
        await settled.promise;
        const selected = q.calls.filter((run) => /selection [12]/.test(run.prompt));
        expect(selected.map((run) => run.prompt.match(/selection [12]/g))).toEqual([
          ["selection 1"],
          ["selection 2"],
        ]);
        expect(selected.map((run) => run.run.gatewayUiCommandTarget?.connId)).toEqual([
          "browser-1",
          "browser-2",
        ]);
      } finally {
        release.resolve();
        clearFollowupQueue(q.key, "reset");
      }
    },
  );

  it("rechecks the first collect policy while the second store admission awaits", async ({
    signal,
  }) => {
    await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
      const { sources, firstStore, secondStore, policySessionKey } =
        await prepareCollectPolicyRuns(state);
      const q = createQueueCase({ debounceMs: 0 }, 2);
      const entered = createDeferredCore();
      const resume = createDeferredCore();
      const firstDelivery = createDeferredCore();
      const failed = createDeferredCore<never>();
      void failed.promise.catch(() => {});
      const awaitProgress = <T>(progress: PromiseLike<T>) =>
        withinTest(Promise.race([progress, failed.promise]), signal);
      const reportFailure = vi.spyOn(defaultRuntime, "error").mockImplementation((message) => {
        if (String(message).includes(q.key)) {
          clearFollowupQueue(q.key, "reset");
          failed.reject(new Error(String(message)));
        }
      });
      const read = sessionReaders.withSessionHistoryWorkerDatabase;
      let delayed = false;
      const admission = vi
        .spyOn(sessionReaders, "withSessionHistoryWorkerDatabase")
        .mockImplementation(async (options, consume, lane) => {
          if (!delayed && options.path === secondStore) {
            delayed = true;
            entered.resolve();
            await resume.promise;
          }
          return read(options, consume, lane);
        });
      sources.forEach((source) => q.add(source));
      const calls = observeMainThreadSql();
      try {
        q.start(async (run) => {
          await q.runFollowup(run);
          firstDelivery.resolve();
        });
        await awaitProgress(
          awaitGateBeforeSettlement(
            entered.promise,
            firstDelivery.promise,
            "Second policy store was not admitted",
          ),
        );
        calls.expectIdle();
        const foreign = new DatabaseSync(firstStore);
        try {
          const { changes } = foreign
            .prepare(
              "UPDATE session_nodes SET entry_json = json_remove(entry_json, '$.sandboxMode') WHERE session_key = ?",
            )
            .run(policySessionKey);
          expect(changes).toBe(1);
        } finally {
          foreign.close();
        }
        calls.clear();
        resume.resolve();
        await awaitProgress(firstDelivery.promise);
        expect(q.calls[0]?.prompt).not.toContain("policy selection 1");
        await awaitProgress(q.done.promise);
        expect(q.calls.map((run) => run.prompt.match(/policy selection [01]/g))).toEqual([
          ["policy selection 0"],
          ["policy selection 1"],
        ]);
        expect(q.calls[0]?.run.config).toBe(sources[0]!.run.config);
        expect(q.calls[1]?.run.config).toBe(sources[1]!.run.config);
        calls.expectIdle();
      } finally {
        resume.resolve();
        clearFollowupQueue(q.key, "reset");
        calls.restore();
        admission.mockRestore();
        reportFailure.mockRestore();
      }
    });
  });

  it.for([
    { boundary: "first row read", item: 0 },
    { boundary: "batch read", item: 0 },
    { boundary: "batch read", item: 1 },
  ])(
    "isolates collect policy tightened after $boundary (item $item)",
    async ({ boundary, item }, { signal }) => {
      await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
        const { sources, firstStore, secondStore, policySessionKey } =
          await prepareCollectPolicyRuns(state, { restrictedIndex: item });
        using foreign = new DatabaseSync(item === 0 ? firstStore : secondStore);
        const update = foreign.prepare(
          "UPDATE session_nodes SET entry_json = json_remove(entry_json, '$.sandboxMode') WHERE session_key = ? AND json_extract(entry_json, '$.sandboxMode') = 'off'",
        );
        // Bind only the external writer before observing Gateway-thread SQLite work.
        const write = update.run.bind(update);
        let changed: number | undefined;
        const tightenPolicy = () => {
          changed ??= Number(write(policySessionKey).changes);
        };
        const retain = sessionFacts.retainSessionEntryReadFacts;
        const read = sandboxRuntime.readSandboxRuntimeStatusesForDelivery;
        const injection =
          boundary === "first row read"
            ? vi
                .spyOn(sessionFacts, "retainSessionEntryReadFacts")
                .mockImplementation((...args) => {
                  retain(...args);
                  const [database, , result] = args;
                  if (
                    database.path === firstStore &&
                    result.entries.some((entry) => entry.sessionKey === policySessionKey)
                  ) {
                    tightenPolicy();
                  }
                })
            : vi
                .spyOn(sandboxRuntime, "readSandboxRuntimeStatusesForDelivery")
                .mockImplementationOnce(async (...args) => {
                  const statuses = await read(...args);
                  tightenPolicy();
                  return statuses;
                });
        try {
          const deliveries = await collectPolicyDeliveries(sources, signal);
          expect(changed, "external write matched the opted-out policy row").toBe(1);
          expect(deliveries).toEqual(separatePolicyDeliveries);
        } finally {
          injection.mockRestore();
        }
      });
    },
  );

  it.for(
    [true, false].flatMap((browserTarget) =>
      [
        { setting: "mode", off: true, split: true },
        { setting: "tool policy", deny: [["exec"], []], split: true },
        {
          setting: "explicit desktop deny",
          deny: [[...DEFAULT_TOOL_DENY], undefined],
          defaultAllow: true,
          split: true,
        },
        { setting: "workspace access", rw: true, split: true },
        {
          setting: "equivalent tool lists",
          deny: [
            ["exec", "write"],
            ["write", "exec"],
          ],
          split: false,
        },
        { setting: "identical settings", split: false },
      ].map((policy) => ({ policy, browserTarget })),
    ),
  )(
    "collects by effective sandbox $policy.setting on the same rows (browser target: $browserTarget)",
    async ({ browserTarget, policy: { off, deny, defaultAllow, rw, split } }, { signal }) => {
      await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
        const store = state.statePath("collect-mode.sqlite");
        const sessionKey = "agent:main:collect-mode";
        const policyKey = "agent:policy:collect-mode";
        for (const [agentId, key] of [
          ["main", sessionKey],
          ["policy", policyKey],
        ] as const) {
          await upsertSessionEntryCore(
            { agentId, sessionKey: key, storePath: store, env: state.env },
            { sessionId: key, updatedAt: 1 },
          );
        }
        const sources = [0, 1].map((index) =>
          webchatRun(`policy selection ${index}`, {
            agentId: "main",
            sessionKey,
            runtimePolicySessionKey: policyKey,
            senderIsOwner: true,
            gatewayUiCommandTarget: browserTarget
              ? { connId: "browser", profileId: "viewer" }
              : undefined,
            clientCaps: ["ui-commands"],
            config: {
              session: { store },
              agents: {
                defaults: {
                  sandbox: {
                    mode: off && index === 1 ? "off" : "all",
                    workspaceAccess: rw && index === 1 ? "rw" : "ro",
                  },
                },
                entries: { main: {}, policy: {} },
              },
              tools: {
                sandbox: {
                  tools: { allow: defaultAllow ? undefined : ["*"], deny: deny ? deny[index] : [] },
                },
              },
            },
          }),
        );
        expect(await collectPolicyDeliveries(sources, signal)).toEqual(
          split ? separatePolicyDeliveries : mergedPolicyDeliveries,
        );
      });
    },
  );

  it.for(["required", "optional"] as const)(
    "honors the run's own %s sandbox with an opted-out peer policy and equal UI targets",
    async (ownSandbox, { signal }) => {
      await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
        const { sources } = await prepareCollectPolicyRuns(state, { ownSandbox });
        const deliveries = await collectPolicyDeliveries(sources, signal);
        expect(deliveries).toEqual(
          ownSandbox === "required" ? separatePolicyDeliveries : mergedPolicyDeliveries,
        );
      });
    },
  );

  it("keys collect batches by turn allowlists, intersections, disablement, and roles", () => {
    const keyFor = (
      overrides: Partial<FollowupRun> = {},
      runOverrides: Partial<FollowupRun["run"]> = {},
    ) =>
      resolveFollowupDeliveryStorageKey(
        createRun(
          {
            prompt: "authority",
            originatingChannel: "slack",
            originatingTo: "channel:A",
            ...overrides,
          },
          runOverrides,
        ),
      );
    const baselineKey = keyFor();
    expect(keyFor({ toolsAllow: ["exec"] })).not.toBe(baselineKey);
    expect(keyFor({ disableTools: true })).not.toBe(baselineKey);
    expect(keyFor({}, { memberRoleIds: ["operator"] })).not.toBe(baselineKey);
    expect(keyFor({ toolsAllow: attachToolAllowlistIntersection(["exec"], [["exec"]]) })).not.toBe(
      keyFor({ toolsAllow: attachToolAllowlistIntersection(["exec"], [["exec"], ["message"]]) }),
    );
  });
});

it("keeps collected messages with different reply languages in separate turns", async () => {
  const q = createQueueCase({ mode: "collect", debounceMs: 0 }, 2);
  for (const locale of ["de", "en"] as const) {
    q.enqueue(
      { prompt: `request-${locale}`, originatingChannel: "webchat" },
      { messageLocale: locale },
    );
  }
  await q.drain();
  expect(q.calls.map((run) => run.run.messageLocale)).toEqual(["de", "en"]);
  expect(q.calls[0]?.prompt).not.toContain("request-en");
  expect(q.calls[1]?.prompt).not.toContain("request-de");
});
