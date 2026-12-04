/** Real handler and registry proof for session-wide descendant cancellation ownership. */
// Preserve module setup before modules that consume it.
// oxfmt-ignore
import { useChatAbortRegistryFixture } from "./chat.abort-registry.test-support.js";
import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core/expect";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { openFixtureReceiptChannel } from "../../../test/helpers/fixture-receipts.js";
import {
  awaitGateBeforeSettlement,
  createDeferred,
  withinTest,
} from "../../../test/helpers/promise.js";
import { createTestOperatorAuthority } from "../../agents/admitted-run-context.test-support.js";
import {
  acquireSessionMcpRuntime,
  disposeAllSessionMcpRuntimes,
} from "../../agents/agent-bundle-mcp-manager-api.js";
import { releaseSessionMcpRuntime } from "../../agents/agent-bundle-mcp-manager-cleanup.js";
import { bindSessionMcpRuntimeTestScheduler } from "../../agents/agent-bundle-mcp-manager.test-support.js";
import { writeListToolsMcpServer } from "../../agents/agent-bundle-mcp-stdio.test-support.js";
import type { AgentHarness } from "../../agents/harness/types.js";
import { isAgentRunDirectAbortReason } from "../../agents/run-termination.js";
import * as chatAbortDescendants from "../../agents/subagents/cancel-descendants.js";
import { getSubagentRunByChildSessionKey } from "../../agents/subagents/registry/subagent-registry.test-helpers.js";
import { releaseSwarmRun } from "../../agents/subagents/swarm/swarm-scheduler.js";
import { resolveSessionStorePathCore } from "../../config/sessions/paths.js";
import { loadSessionEntry, loadTranscriptEvents } from "../../config/sessions/session-accessor.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { registerInternalHook, unregisterInternalHook } from "../../hooks/internal-hooks.js";
import {
  captureExecRequestCustody,
  captureExecRequestOwners,
  withExecRequestOwners,
  withExecRequestTurn,
  type ExecRequestIdentity,
} from "../../infra/exec-request-context.js";
import {
  consumeSelectedSystemEventEntries,
  enqueueSystemEventEntry,
  peekSystemEventEntries,
  peekSystemEvents,
} from "../../infra/system-events.js";
import {
  initializeGlobalHookRunner,
  resetGlobalHookRunner,
} from "../../plugins/hook-runner-global.js";
import { createMockPluginRegistry } from "../../plugins/hooks.test-helpers.js";
import { createEmptyPluginRegistry } from "../../plugins/registry-empty.js";
import { resetPluginRuntimeStateForTest, setActivePluginRegistry } from "../../plugins/runtime.js";
import { chatRef } from "../../sessions/chat-ref.js";
import { beginSessionEffect } from "../../sessions/session-controller.lifecycle.js";
import { rpcSourceTesting } from "../../sessions/session-lifecycle-admission.test-support.js";
import { ensureProfileForEmail } from "../../state/user-profiles.js";
import { stopWorkStartedBy } from "../chat-abort-stop-work.js";
import { loadSessionEntryAsync } from "../session-entry-load.test-support.js";
import { createWorkerInferenceCancellationService } from "../worker-environments/inference-control.test-helpers.js";
import { handleChatAbortRequestWithLifecycle } from "./chat-abort-handler.js";
import * as transcriptInject from "./chat-transcript-inject.js";
import { requireLastRespondCall } from "./chat.abort-authorization.test-helpers.js";
import {
  collectAssistantRowsWithText,
  collectMessagesWithIdempotencyKey,
  type TranscriptLine,
} from "./chat.abort-persistence.test-helpers.js";
import {
  createActiveRun,
  createChatAbortContext,
  invokeChatAbortHandler,
  armTestProducer,
} from "./chat.abort.test-helpers.js";

const fixture = useChatAbortRegistryFixture();
const { writeSession } = fixture;
const mainIdentity = { sessionKey: "agent:main:main", sessionId: "main-session", agentId: "main" };
const requestOwner = { connId: "request-owner", connect: { scopes: ["operator.write"] } };

function requestIdentities(
  base: ExecRequestIdentity,
  variants: Record<string, Omit<Partial<ExecRequestIdentity>, "runId">>,
) {
  return Object.entries(variants).map(([runId, overrides]) =>
    Object.assign({}, base, { runId }, overrides),
  );
}

function stop(
  params: Omit<Parameters<typeof invokeChatAbortHandler>[0], "handler"> & {
    handler?: Parameters<typeof invokeChatAbortHandler>[0]["handler"];
  },
) {
  return invokeChatAbortHandler({ handler: handleChatAbortRequestWithLifecycle, ...params });
}

const cascade: Parameters<typeof invokeChatAbortHandler>[0]["handler"] = (options) =>
  handleChatAbortRequestWithLifecycle(options, { cascadeDescendants: true });

function mainRun(owner?: NonNullable<Parameters<typeof createActiveRun>[1]>["owner"]) {
  return createActiveRun(mainIdentity.sessionKey, { ...mainIdentity, owner });
}

function queueChild(groupId: string, runId: string, capacity: string, start: () => Promise<void>) {
  fixture.queueRun({ groupId, runId, activeRunIds: [capacity], start });
}

function registerDescendant(
  runId: string,
  childSessionKey: string,
  overrides: Partial<Parameters<typeof fixture.registerRun>[0]> = {},
) {
  return fixture.registerRun({
    runId,
    childSessionKey,
    childAgentId: "main",
    sessionEntry:
      overrides.sessionEntry ?? loadSessionEntry({ agentId: "main", sessionKey: childSessionKey }),
    requesterSessionKey: mainIdentity.sessionKey,
    ...overrides,
  });
}

afterEach(() => resetPluginRuntimeStateForTest());

function installNativeCancellation(
  withDescendantCancellation: NonNullable<AgentHarness["withDescendantCancellation"]>,
) {
  const registry = createEmptyPluginRegistry();
  registry.agentHarnesses.push({
    pluginId: "core",
    source: "runtime",
    harness: {
      id: "native-cancellation-test",
      label: "Native cancellation fixture",
      supports: () => ({ supported: false }),
      runAttempt: async () => {
        throw new Error("No inference in cancellation proof");
      },
      withDescendantCancellation,
    },
  });
  setActivePluginRegistry(registry);
}

describe("descendant cascade ownership", () => {
  it.for(["session", "exact run"] as const)(
    "tells the requester's next turn which children a %s Stop canceled",
    async (scope) => {
      const childKey = "agent:main:subagent:stopped-research";
      await writeSession(mainIdentity.sessionKey, mainIdentity.sessionId);
      await writeSession(childKey, "stopped-research");
      await registerDescendant("stopped-research", childKey, {
        label: "Layout research",
        // A session Stop also reaches children that an earlier, finished turn started.
        requesterTurnRunId: scope === "session" ? "earlier-turn" : "parent-turn",
      });
      const parent = mainRun({ connId: "request-owner" });
      const respond = await stop({
        // The session Stop arrives while only an unowned scheduled turn runs; the session's
        // creator still stops the whole session, including the earlier turn's child.
        handler: scope === "session" ? cascade : handleChatAbortRequestWithLifecycle,
        context: createChatAbortContext({
          sources:
            scope === "session" ? [["scheduled-turn", mainRun()]] : [["parent-turn", parent]],
        }),
        request:
          scope === "session"
            ? { sessionKey: mainIdentity.sessionKey }
            : { sessionKey: mainIdentity.sessionKey, runId: "parent-turn" },
        client: requestOwner,
      });

      expect(requireLastRespondCall(respond)[0]).toBe(true);
      expect(await getSubagentRunByChildSessionKey(childKey)).toMatchObject({
        endedReason: "subagent-killed",
      });
      expect(peekSystemEvents(mainIdentity.sessionKey)).toEqual([
        `${scope === "session" ? "An explicit session Stop from a connected app" : "An explicit Stop of your turn"} ` +
          "canceled 1 running sub-agent: Layout research. It won't report back. Check its session " +
          "before relying on any partial work, and don't restart it unless the user asks.",
      ]);
      consumeSelectedSystemEventEntries(
        mainIdentity.sessionKey,
        peekSystemEventEntries(mainIdentity.sessionKey),
      );
    },
  );

  it.for(["a run-less", "an exact-run"] as const)(
    "%s Stop cancels only the children of the turn it stops",
    async (scope) => {
      await writeSession(mainIdentity.sessionKey, mainIdentity.sessionId);
      const turn = mainRun({ connId: "request-owner" });
      const side = createActiveRun(mainIdentity.sessionKey, {
        ...mainIdentity,
        owner: { connId: "request-owner" },
        turnKind: "btw",
      });
      const context = createChatAbortContext({
        sources: [
          ["parent-turn", turn],
          ["side-turn", side],
        ],
      });
      const cancelInference = vi.fn(() => ["worker-turn"]);
      context.workerEnvironmentService = createWorkerInferenceCancellationService(
        mainIdentity.sessionId,
        ["worker-turn"],
        cancelInference,
      );
      // Children of the stopped turn, a preserved /btw side run, a worker run this Stop does
      // not cancel, and an earlier finished turn.
      const turns = ["parent-turn", "side-turn", "worker-turn", "earlier-turn"];
      for (const requesterTurnRunId of turns) {
        const childKey = `agent:main:subagent:child-of-${requesterTurnRunId}`;
        await writeSession(childKey, `${requesterTurnRunId}-child`);
        await registerDescendant(`${requesterTurnRunId}-child`, childKey, { requesterTurnRunId });
      }

      const respond = await stop({
        context,
        request:
          scope === "a run-less"
            ? { sessionKey: mainIdentity.sessionKey, preserveSideRuns: true }
            : { sessionKey: mainIdentity.sessionKey, runId: "parent-turn" },
        client: requestOwner,
      });

      expect(requireLastRespondCall(respond)[0]).toBe(true);
      expect(turn.input.abortSignal.aborted).toBe(true);
      expect(side.input.abortSignal.aborted).toBe(false);
      expect(cancelInference).not.toHaveBeenCalled();
      for (const requesterTurnRunId of turns) {
        const child = await getSubagentRunByChildSessionKey(
          `agent:main:subagent:child-of-${requesterTurnRunId}`,
        );
        if (requesterTurnRunId === "parent-turn") {
          expect(child, requesterTurnRunId).toMatchObject({ endedReason: "subagent-killed" });
        } else {
          expect(child?.execution.endedAt, requesterTurnRunId).toBeUndefined();
        }
      }
      consumeSelectedSystemEventEntries(
        mainIdentity.sessionKey,
        peekSystemEventEntries(mainIdentity.sessionKey),
      );
    },
  );

  it("cancels the native children of every turn a run-less Stop stops", async () => {
    await writeSession(mainIdentity.sessionKey, mainIdentity.sessionId);
    // Each live turn holds its native child's custody until the turn unwinds after Stop.
    const turns = ["first-turn", "second-turn"].map((runId) => {
      const identity: ExecRequestIdentity = {
        ...mainIdentity,
        runId,
        ownerConnId: "request-owner",
      };
      const run = mainRun({ connId: "request-owner" });
      const unwound = createDeferred();
      run.input.abortSignal.addEventListener("abort", () => unwound.resolve(), { once: true });
      const child = { runId, custody: undefined as unknown, cancel: vi.fn() };
      const live = withExecRequestTurn({ identity }, async () => {
        child.custody = expectDefined(captureExecRequestCustody(identity), "turn custody");
        await unwound.promise;
      });
      return { runId, run, child, live, unwound };
    });
    installNativeCancellation((params, run) =>
      run(async () => {
        const selected = turns.filter(
          ({ child }) =>
            !child.cancel.mock.calls.length && params.acceptsRequest(child.custody as never),
        );
        selected.forEach(({ child }) => child.cancel());
        return { killed: selected.length, cancelledRequesters: [] };
      }),
    );
    try {
      const respond = await stop({
        context: createChatAbortContext({ sources: turns.map(({ runId, run }) => [runId, run]) }),
        request: { sessionKey: mainIdentity.sessionKey },
        client: requestOwner,
      });

      expect(requireLastRespondCall(respond)).toMatchObject([
        true,
        { aborted: true, runIds: expect.arrayContaining(["first-turn", "second-turn"]) },
      ]);
      for (const { runId, child } of turns) {
        expect(child.cancel, runId).toHaveBeenCalledOnce();
      }
    } finally {
      turns.forEach(({ unwound }) => unwound.resolve());
      await Promise.all(turns.map(({ live }) => live));
      consumeSelectedSystemEventEntries(
        mainIdentity.sessionKey,
        peekSystemEventEntries(mainIdentity.sessionKey),
      );
    }
  });

  it("still cancels the stopped turn's children when a hidden run blocks a whole-session Stop", async () => {
    await writeSession(mainIdentity.sessionKey, mainIdentity.sessionId);
    const turn = mainRun({ connId: "request-owner" });
    const hidden = createActiveRun(mainIdentity.sessionKey, {
      ...mainIdentity,
      owner: { connId: "request-owner" },
      controlUiVisible: false,
    });
    for (const requesterTurnRunId of ["parent-turn", "earlier-turn"]) {
      const childKey = `agent:main:subagent:child-of-${requesterTurnRunId}`;
      await writeSession(childKey, `${requesterTurnRunId}-child`);
      await registerDescendant(`${requesterTurnRunId}-child`, childKey, { requesterTurnRunId });
    }
    const respond = await stop({
      handler: cascade,
      context: createChatAbortContext({
        sources: [
          ["parent-turn", turn],
          ["hidden-turn", hidden],
        ],
      }),
      request: { sessionKey: mainIdentity.sessionKey },
      client: requestOwner,
    });

    expect(requireLastRespondCall(respond)[0]).toBe(true);
    expect(turn.input.abortSignal.aborted).toBe(true);
    expect(hidden.input.abortSignal.aborted).toBe(false);
    expect(
      await getSubagentRunByChildSessionKey("agent:main:subagent:child-of-parent-turn"),
    ).toMatchObject({ endedReason: "subagent-killed" });
    expect(
      (await getSubagentRunByChildSessionKey("agent:main:subagent:child-of-earlier-turn"))
        ?.execution.endedAt,
    ).toBeUndefined();
    consumeSelectedSystemEventEntries(
      mainIdentity.sessionKey,
      peekSystemEventEntries(mainIdentity.sessionKey),
    );
  });

  it.for(["run-less", "exact-run"] as const)(
    "lets an invited member's %s Stop cancel their own turn's children only",
    async (scope) => {
      await writeSession(mainIdentity.sessionKey, mainIdentity.sessionId);
      const { id: memberId } = ensureProfileForEmail("stopping-member@example.test");
      const { id: otherId } = ensureProfileForEmail("other-member@example.test");
      const startedBy = (runId: string, profileId: string, connId: string) => {
        const run = mainRun({ connId });
        run.adapter.initiatingPersonalOperator = createTestOperatorAuthority({
          profileId,
          scopes: ["operator.write"],
        });
        return [runId, run] as const;
      };
      const own = startedBy("member-turn", memberId, "member-conn");
      const other = startedBy("other-turn", otherId, "other-conn");
      for (const [requesterTurnRunId] of [own, other]) {
        const childKey = `agent:main:subagent:child-of-${requesterTurnRunId}`;
        await writeSession(childKey, `${requesterTurnRunId}-child`);
        await registerDescendant(`${requesterTurnRunId}-child`, childKey, { requesterTurnRunId });
      }
      const respond = await stop({
        context: createChatAbortContext({ sources: [own, other] }),
        request:
          scope === "run-less"
            ? { sessionKey: mainIdentity.sessionKey }
            : { sessionKey: mainIdentity.sessionKey, runId: "member-turn" },
        client: {
          connId: "member-conn-2",
          connect: { role: "operator", scopes: ["operator.write"] },
          authenticatedUserProfile: { profileId: memberId },
          internal: { authenticatedOperator: true },
        } as never,
        handler: (options) =>
          handleChatAbortRequestWithLifecycle({
            ...options,
            sessionMutationAuthorization: {
              participationCeiling: {
                kind: "send",
                profileId: memberId,
                sessionKey: mainIdentity.sessionKey,
                tools: [],
                permission: "workspace",
              },
              admittedTarget: mainIdentity,
              assertCurrent: () => {},
              assertTargetCurrent: () => {},
            } as never,
          }),
      });

      expect(requireLastRespondCall(respond)).toMatchObject([
        true,
        { aborted: true, runIds: ["member-turn"] },
      ]);
      expect(own[1].input.abortSignal.aborted).toBe(true);
      expect(other[1].input.abortSignal.aborted).toBe(false);
      expect(
        await getSubagentRunByChildSessionKey("agent:main:subagent:child-of-member-turn"),
      ).toMatchObject({ endedReason: "subagent-killed" });
      expect(
        (await getSubagentRunByChildSessionKey("agent:main:subagent:child-of-other-turn"))
          ?.execution.endedAt,
      ).toBeUndefined();
      consumeSelectedSystemEventEntries(
        mainIdentity.sessionKey,
        peekSystemEventEntries(mainIdentity.sessionKey),
      );
    },
  );

  it("does not describe access-loss cancellation as an explicit Stop", async () => {
    const childKey = "agent:main:subagent:access-loss-child";
    const storePath = await writeSession(mainIdentity.sessionKey, mainIdentity.sessionId);
    await writeSession(childKey, "access-loss-child");
    await registerDescendant("access-loss-child", childKey, { requesterTurnRunId: "parent-turn" });
    const parent = mainRun({ connId: "request-owner" });
    const { id: profileId } = ensureProfileForEmail("removed-member@example.test");
    parent.adapter.initiatingPersonalOperator = createTestOperatorAuthority({
      profileId,
      scopes: [],
    });
    await stop({
      context: createChatAbortContext({ sources: [["parent-turn", parent]] }),
      request: { sessionKey: mainIdentity.sessionKey },
      handler: async ({ context }) => {
        await stopWorkStartedBy(context, {
          profileId,
          session: {
            ...chatRef({ ...mainIdentity, storePath }),
            sessionId: mainIdentity.sessionId,
          },
          stopReason: "access-removed",
        });
      },
    });

    expect(parent.input.abortSignal.aborted).toBe(true);
    expect(await getSubagentRunByChildSessionKey(childKey)).toMatchObject({
      endedReason: "subagent-killed",
    });
    expect(peekSystemEvents(mainIdentity.sessionKey)).toEqual([]);
  });

  it.for(["session", "exact run"])(
    "keeps text produced during %s Stop preparation",
    async (scope, { signal }) => {
      const initialText = "Before Stop. ";
      const sessionKey = "agent:main:main";
      const sessionId = "late-partial-session";
      const runId = "late-partial-run";
      await writeSession(sessionKey, sessionId);
      const parent = createActiveRun(sessionKey, { sessionId, agentId: "main" });
      const context = createChatAbortContext({ sources: [[runId, parent]] });
      context.chatRunState.getOrCreate(runId).buffer = initialText;
      armTestProducer(context, runId, parent);
      const entered = createDeferred();
      const proceed = createDeferred();
      const abortDescendants = chatAbortDescendants.abortControlledSubagents;
      const preparation = vi
        .spyOn(chatAbortDescendants, "abortControlledSubagents")
        .mockImplementation((params) =>
          abortDescendants({
            ...params,
            beforeKill: async (...args) => {
              entered.resolve();
              await proceed.promise;
              return (await params.beforeKill?.(...args)) !== false;
            },
          }),
        );
      const stopping = stop({
        handler: cascade,
        context,
        request: { sessionKey, ...(scope === "exact run" ? { runId } : {}) },
        client: { connect: { scopes: ["operator.admin"] } },
      });
      const fullText = `${initialText}Produced while Stop prepared.`;
      try {
        await withinTest(
          awaitGateBeforeSettlement(
            entered.promise,
            stopping,
            "Stop skipped descendant preparation",
          ),
          signal,
        );
        expect(parent.input.abortSignal.aborted).toBe(false);
        context.chatRunState.getOrCreate(runId).buffer = fullText;
        proceed.resolve();
        const respond = await stopping;
        expect(requireLastRespondCall(respond)[0]).toBe(true);
        expect(parent.input.abortSignal.aborted).toBe(true);
        expect(context.broadcast).toHaveBeenCalledWith(
          "chat",
          expect.objectContaining({
            runId,
            state: "aborted",
            message: expect.objectContaining({ content: [{ type: "text", text: fullText }] }),
          }),
          expect.anything(),
        );
        await parent.adapter.abortedPartialSave;
        const lines = (await loadTranscriptEvents({
          agentId: "main",
          sessionKey,
          sessionId,
        })) as TranscriptLine[];
        const persisted = collectMessagesWithIdempotencyKey(lines, `${runId}:assistant`);
        expect(persisted).toHaveLength(1);
        expect(collectAssistantRowsWithText(lines, fullText)).toHaveLength(1);
      } finally {
        proceed.resolve();
        await stopping.catch(() => {});
        preparation.mockRestore();
      }
    },
  );

  it.each(["connection", "device"] as const)(
    "preserves %s ownership when an exact command continues under another session key",
    async (ownerKind) => {
      const sessionKey = "agent:main:command-continuation";
      await writeSession(sessionKey, "continued-session");
      const identity: ExecRequestIdentity = {
        runId: "original-command",
        sessionKey: "agent:main:original-command",
        sessionId: "original-session",
        agentId: "main",
        ...(ownerKind === "connection"
          ? { ownerConnId: "command-owner" }
          : { ownerDeviceId: "command-device" }),
      };
      const owners = await withExecRequestTurn({ identity }, async () =>
        expectDefined(captureExecRequestOwners(identity), "original command owners"),
      );
      const owner = expectDefined(owners[0], "original command owner");
      await withExecRequestTurn(
        {
          identity: {
            ...identity,
            runId: "continued-command",
            sessionKey,
            sessionId: "continued-session",
          },
          owners,
        },
        async () => {
          const context = createChatAbortContext();
          const request = { sessionKey, runId: "continued-command" };
          const foreign = await stop({
            context,
            request,
            client: {
              connId: "foreign",
              connect: { device: { id: "foreign" }, scopes: ["operator.write"] },
            },
          });
          expect(requireLastRespondCall(foreign)[0]).toBe(false);
          expect(owner.signal.aborted).toBe(false);
          const response = await stop({
            context,
            request,
            client: {
              connId: "command-owner",
              connect: { device: { id: "command-device" }, scopes: ["operator.write"] },
            },
          });
          expect(requireLastRespondCall(response)).toMatchObject([
            true,
            { ok: true, aborted: true, runIds: ["continued-command"] },
          ]);
          expect(owner.signal.aborted).toBe(true);
        },
      );
    },
  );

  it("announces an exec-only Stop only once its command cancellation is accepted", async () => {
    const sessionKey = "agent:main:command-stop";
    await writeSession(sessionKey, "command-session");
    const identity: ExecRequestIdentity = {
      ...mainIdentity,
      runId: "command-run",
      sessionKey,
      sessionId: "command-session",
      ownerConnId: "command-owner",
    };
    let hooksCompleted = 0;
    let owner: { signal: AbortSignal } | undefined;
    const runStopped = vi.fn(() => ({ hooksCompleted, aborted: owner?.signal.aborted }));
    initializeGlobalHookRunner(
      createMockPluginRegistry([{ hookName: "run_stopped", handler: runStopped }]),
    );
    onTestFinished(resetGlobalHookRunner);
    const commandStop = vi.fn(async () => {
      await Promise.resolve();
      hooksCompleted++;
    });
    registerInternalHook("command:stop", commandStop);
    onTestFinished(() => unregisterInternalHook("command:stop", commandStop));
    await withExecRequestTurn({ identity }, async () => {
      owner = expectDefined(captureExecRequestOwners(identity)?.[0], "command owner");
      const context = createChatAbortContext();
      const request = { sessionKey, runId: "command-run" };
      const client = { connId: "command-owner", connect: { scopes: ["operator.write"] } };
      expect(requireLastRespondCall(await stop({ context, request, client }))).toMatchObject([
        true,
        { ok: true, aborted: true, runIds: ["command-run"] },
      ]);
      expect(commandStop).toHaveBeenCalledOnce();
      expect(owner.signal.aborted).toBe(true);
      expect(runStopped.mock.results).toEqual([
        { type: "return", value: { hooksCompleted: 1, aborted: false } },
      ]);
    });
  });

  it("announces overlapping exact Stops of one exec-only run once, for the Stop that cancels", async () => {
    const sessionKey = "agent:main:command-stop-twice";
    await writeSession(sessionKey, "command-twice-session");
    const identity: ExecRequestIdentity = {
      ...mainIdentity,
      runId: "command-twice-run",
      sessionKey,
      sessionId: "command-twice-session",
      ownerConnId: "command-twice-owner",
    };
    let owner: { signal: AbortSignal } | undefined;
    const runStopped = vi.fn(() => owner?.signal.aborted);
    initializeGlobalHookRunner(
      createMockPluginRegistry([{ hookName: "run_stopped", handler: runStopped }]),
    );
    onTestFinished(resetGlobalHookRunner);
    const bothHeld = Promise.withResolvers<void>();
    const hooks = Promise.withResolvers<void>();
    let held = 0;
    const commandStop = vi.fn(() => {
      if (++held === 2) {
        bothHeld.resolve();
      }
      return hooks.promise;
    });
    registerInternalHook("command:stop", commandStop);
    onTestFinished(() => unregisterInternalHook("command:stop", commandStop));
    await withExecRequestTurn({ identity }, async () => {
      owner = expectDefined(captureExecRequestOwners(identity)?.[0], "command owner");
      const context = createChatAbortContext();
      const request = { sessionKey, runId: "command-twice-run" };
      const client = { connId: "command-twice-owner", connect: { scopes: ["operator.write"] } };
      const stops = [stop({ context, request, client }), stop({ context, request, client })];
      await bothHeld.promise;
      hooks.resolve();
      const replies = (await Promise.all(stops)).map((respond) => requireLastRespondCall(respond));
      expect(replies).toEqual(
        expect.arrayContaining([
          [true, { ok: true, aborted: true, runIds: ["command-twice-run"] }],
          [true, { ok: true, aborted: false, runIds: [] }],
        ]),
      );
      expect(runStopped.mock.results).toEqual([{ type: "return", value: false }]);
    });
  });

  it("announces an invited member's exact Stop of their own reserved turn and cancels its children", async () => {
    await writeSession(mainIdentity.sessionKey, mainIdentity.sessionId);
    const runStopped = vi.fn();
    initializeGlobalHookRunner(
      createMockPluginRegistry([{ hookName: "run_stopped", handler: runStopped }]),
    );
    onTestFinished(resetGlobalHookRunner);
    const { id: memberId } = ensureProfileForEmail("reserved-member@example.test");
    const reserved = createActiveRun(mainIdentity.sessionKey, {
      ...mainIdentity,
      runId: "member-turn",
      owner: { connId: "member-conn" },
    });
    reserved.adapter.initiatingPersonalOperator = createTestOperatorAuthority({
      profileId: memberId,
      scopes: ["operator.write"],
    });
    const childKey = "agent:main:subagent:child-of-member-turn";
    await writeSession(childKey, "member-turn-child");
    await registerDescendant("member-turn-child", childKey, { requesterTurnRunId: "member-turn" });
    const respond = await stop({
      context: createChatAbortContext(),
      request: { sessionKey: mainIdentity.sessionKey, runId: "member-turn" },
      client: {
        connId: "member-conn-2",
        connect: { role: "operator", scopes: ["operator.write"] },
        authenticatedUserProfile: { profileId: memberId },
        internal: { authenticatedOperator: true },
      } as never,
      handler: (options) =>
        handleChatAbortRequestWithLifecycle({
          ...options,
          sessionMutationAuthorization: {
            participationCeiling: {
              kind: "send",
              profileId: memberId,
              sessionKey: mainIdentity.sessionKey,
              tools: [],
              permission: "workspace",
            },
            admittedTarget: mainIdentity,
            assertCurrent: () => {},
            assertTargetCurrent: () => {},
          } as never,
        }),
    });

    expect(requireLastRespondCall(respond)).toMatchObject([
      true,
      { aborted: true, runIds: ["member-turn"] },
    ]);
    expect(reserved.input.abortSignal.aborted).toBe(true);
    expect(await getSubagentRunByChildSessionKey(childKey)).toMatchObject({
      endedReason: "subagent-killed",
    });
    expect(runStopped.mock.calls).toEqual([
      [
        {
          source: "client",
          sessions: [{ agentId: "main", sessionKey: mainIdentity.sessionKey }],
          runIds: ["member-turn"],
        },
        { agentId: "main", sessionKey: mainIdentity.sessionKey },
      ],
    ]);
    consumeSelectedSystemEventEntries(
      mainIdentity.sessionKey,
      peekSystemEventEntries(mainIdentity.sessionKey),
    );
  });

  it("keeps foreign, protected, and side-run native work during session-wide Stop", async () => {
    const sessionKey = "agent:main:main";
    await writeSession(sessionKey, "main-session");
    const session = await loadSessionEntryAsync(sessionKey);
    const identity: ExecRequestIdentity = {
      ...mainIdentity,
      storePath: expectDefined(session.readSource, "native request store").path,
      ownerConnId: "request-owner",
    };
    const requests = requestIdentities(identity, {
      allowed: {},
      foreign: { ownerConnId: "other" },
      protected: { controlUiVisible: false },
      "side-run": { turnKind: "btw" },
    });
    const children = await Promise.all(
      requests.map(async (requestIdentity) => ({
        label: requestIdentity.runId,
        custody: await withExecRequestTurn({ identity: requestIdentity }, async () =>
          expectDefined(captureExecRequestCustody(requestIdentity), "native request custody"),
        ),
        cancel: vi.fn(),
      })),
    );
    installNativeCancellation((params, run) =>
      run(async () => {
        const selected = children.filter((child) => params.acceptsRequest(child.custody));
        selected.forEach((child) => child.cancel());
        return { killed: selected.length, cancelledRequesters: [] };
      }),
    );
    const parent = mainRun({ connId: "request-owner" });
    const respond = await stop({
      handler: cascade,
      context: createChatAbortContext({ sources: [["parent", parent]] }),
      request: { sessionKey, preserveSideRuns: true },
      client: requestOwner,
    });
    expect(requireLastRespondCall(respond)[0]).toBe(true);
    expect(parent.input.abortSignal.aborted).toBe(true);
    expect(
      children.filter((child) => child.cancel.mock.calls.length).map((child) => child.label),
    ).toEqual(["allowed"]);
  });

  it.each([false, true])(
    "preserves standalone effect ownership and side-run protection during Stop (admin=%s)",
    async (isAdmin) => {
      const sessionKey = "agent:main:effect-stop";
      const sessionId = "effect-stop-session";
      const storePath = await writeSession(sessionKey, sessionId);
      const identity = { sessionKey, sessionId, agentId: "main" };
      const runs = requestIdentities(identity, {
        unowned: {},
        connection: { ownerConnId: "request-owner" },
        device: {
          ownerConnId: "previous-connection",
          ownerDeviceId: "request-device",
        },
        "foreign-connection": { ownerConnId: "other" },
        "foreign-device": { ownerDeviceId: "other" },
        "side-run": { ownerConnId: "request-owner", turnKind: "btw" },
        hidden: { ownerConnId: "request-owner", controlUiVisible: false },
      });
      const producers = await Promise.all(
        runs.map(async (run) => {
          const finish = createDeferred();
          const interrupt = vi.fn(() => {
            finish.resolve();
            return { runId: run.runId };
          });
          const admission = await beginSessionEffect({
            scope: storePath,
            identities: [sessionKey, sessionId],
            run,
            onInterrupt: interrupt,
            assertAllowed: () => {},
          });
          const settled = finish.promise.finally(() => admission.release());
          return { run, finish, interrupt, settled };
        }),
      );
      try {
        const respond = await stop({
          context: createChatAbortContext(),
          request: { sessionKey, preserveSideRuns: true },
          client: {
            connId: "request-owner",
            connect: {
              device: { id: "request-device" },
              scopes: [isAdmin ? "operator.admin" : "operator.write"],
            },
          },
        });
        const expected = isAdmin
          ? ["connection", "device", "foreign-connection", "foreign-device", "unowned"]
          : ["connection", "device", "unowned"];
        expect(
          producers
            .filter((producer) => producer.interrupt.mock.calls.length > 0)
            .map((producer) => producer.run.runId)
            .toSorted(),
        ).toEqual(expected);
        expect(requireLastRespondCall(respond)).toMatchObject([
          true,
          { ok: true, aborted: true, runIds: expect.arrayContaining(expected) },
        ]);
        const response = asOptionalRecord(requireLastRespondCall(respond)[1]);
        expect(response?.runIds).toHaveLength(expected.length);
      } finally {
        producers.forEach((producer) => producer.finish.resolve());
        await Promise.all(producers.map((producer) => producer.settled));
      }
    },
  );

  for (const nativeFails of [false, true]) {
    it(`preserves a later human child while native settlement fails=${nativeFails}`, async ({
      signal,
    }) => {
      const sessionKey = "agent:main:main";
      const continuationChildKey = "agent:main:subagent:exec-continuation-child";
      const laterChildKey = "agent:main:subagent:later-human-child";
      await writeSession(sessionKey, "main-session");
      await writeSession(continuationChildKey, "exec-continuation-child");
      await writeSession(laterChildKey, "later-human-child");
      const originalIdentity = {
        ...mainIdentity,
        runId: "original-command-request",
        ownerConnId: "request-owner",
      };
      const originalOwners = await withExecRequestTurn({ identity: originalIdentity }, async () =>
        expectDefined(captureExecRequestOwners(originalIdentity), "original command owners"),
      );
      const completion = expectDefined(
        enqueueSystemEventEntry(
          "Exec completed (original-command, code 0) :: Continue original work",
          withExecRequestOwners({ sessionKey }, originalOwners),
        ),
        "original completion occurrence",
      );
      const continuationStart = vi.fn(async () => {
        releaseSwarmRun("exec-continuation-child");
      });
      const laterStarted = createDeferred();
      const laterStart = vi.fn(async () => {
        laterStarted.resolve();
        releaseSwarmRun("later-human-child");
      });
      const reserveChild = async (
        runId: string,
        childSessionKey: string,
        requesterTurnRunId: string,
        start: () => Promise<void>,
      ) => {
        await registerDescendant(runId, childSessionKey, {
          sessionEntry: { sessionId: runId },
          requesterTurnRunId,
          queued: true,
        });
        queueChild("exec-continuation-ownership", runId, "held-continuation-capacity", start);
      };
      try {
        await withExecRequestTurn(
          {
            identity: { ...originalIdentity, runId: "command-continuation" },
            owners: originalOwners,
          },
          () =>
            reserveChild(
              "exec-continuation-child",
              continuationChildKey,
              "command-continuation",
              continuationStart,
            ),
        );
        const laterIdentity = { ...originalIdentity, runId: "later-human-request" };
        const laterOwners = await withExecRequestTurn({ identity: laterIdentity }, async () => {
          await reserveChild("later-human-child", laterChildKey, "later-human-request", laterStart);
          return expectDefined(captureExecRequestOwners(laterIdentity), "later human owners");
        });
        const laterRun = mainRun({ connId: "request-owner" });
        const context = createChatAbortContext({
          sources: [["later-human-request", laterRun]],
        });
        const nativeEntered = createDeferred();
        const nativeSettled = createDeferred();
        const cancelNative = vi.fn(async () => {
          nativeEntered.resolve();
          await nativeSettled.promise;
          if (nativeFails) {
            throw new Error("Native terminal could not be confirmed");
          }
          return { killed: 1, cancelledRequesters: [] };
        });
        installNativeCancellation((params, run) => {
          expect(params.acceptsRequest(withExecRequestOwners({}, originalOwners))).toBe(true);
          expect(params.acceptsRequest(withExecRequestOwners({}, laterOwners))).toBe(false);
          return run(cancelNative);
        });
        const respond = vi.fn();
        const stopping = stop({
          context,
          request: { sessionKey, runId: "original-command-request" },
          client: requestOwner,
          respond,
        });
        try {
          await awaitGateBeforeSettlement(
            nativeEntered.promise,
            stopping,
            "Stop bypassed the registered native owner",
          );
          expect(respond).not.toHaveBeenCalled();
        } finally {
          nativeSettled.resolve();
          await stopping;
        }
        if (nativeFails) {
          expect(requireLastRespondCall(respond).slice(0, 3)).toEqual([
            false,
            undefined,
            expect.objectContaining({
              code: "UNAVAILABLE",
              message: expect.stringContaining("Native terminal could not be confirmed"),
            }),
          ]);
        } else {
          expect(requireLastRespondCall(respond).slice(0, 2)).toEqual([
            true,
            { ok: true, aborted: true, runIds: ["original-command-request"] },
          ]);
        }
        expect(
          (await getSubagentRunByChildSessionKey(laterChildKey))?.execution.endedAt,
        ).toBeUndefined();
        expect(laterRun.input.abortSignal.aborted).toBe(false);
        expect(laterOwners.every((owner) => !owner.signal.aborted)).toBe(true);
        expect(originalOwners.every((owner) => owner.signal.aborted)).toBe(true);

        releaseSwarmRun("held-continuation-capacity");
        await withinTest(laterStarted.promise, signal);
        expect(laterStart).toHaveBeenCalledOnce();
        expect(continuationStart).not.toHaveBeenCalled();
        expect(await getSubagentRunByChildSessionKey(continuationChildKey)).toMatchObject({
          runId: "exec-continuation-child",
          requesterTurnRunId: "command-continuation",
          endedReason: "subagent-killed",
          execution: { status: "terminal" },
        });
        expect(await getSubagentRunByChildSessionKey(laterChildKey)).toMatchObject({
          runId: "later-human-child",
          requesterTurnRunId: "later-human-request",
        });
      } finally {
        consumeSelectedSystemEventEntries(sessionKey, [completion]);
        releaseSwarmRun("held-continuation-capacity");
        releaseSwarmRun("exec-continuation-child");
        releaseSwarmRun("later-human-child");
      }
    });
  }

  it.each([
    "owned",
    "orphan",
    "all foreign",
    "all foreign hidden",
    "late descendant",
    "mixed active",
    "mixed queued",
    "hidden",
    "preserved",
    "unrepresented worker",
    "represented worker",
    "hidden worker",
  ])("does not kill or inhibit excluded queued descendants: %s", async (kind) => {
    const worker = kind.includes("worker");
    const late = kind === "late descendant";
    const hidden = ["hidden", "hidden worker", "all foreign hidden"].includes(kind);
    const allForeign = kind.startsWith("all foreign");
    const mixedOwner = kind === "mixed active" || kind === "mixed queued";
    const sessionKey = worker ? "global" : "agent:main:main";
    const orchestratorKey = "agent:main:subagent:orchestrator";
    const cfg: OpenClawConfig = sessionKey === "global" ? { session: { scope: "global" } } : {};
    const childKey = "agent:main:subagent:cascade-ownership";
    const storePath = await writeSession(sessionKey, "main-session");
    await writeSession(childKey, "cascade-queued");
    const canCascade = ["owned", "orphan", "represented worker", "late descendant"].includes(kind);
    const hasOwnedActive = kind !== "orphan" && !allForeign;
    const runIdentity = { storeScope: storePath, sessionId: "main-session", agentId: "main" };
    const mine = createActiveRun(sessionKey, {
      ...runIdentity,
      owner: { connId: "conn-owner", deviceId: "dev-owner" },
    });
    const foreign = createActiveRun(sessionKey, {
      ...runIdentity,
      queued: kind === "mixed queued",
      owner: { connId: "conn-foreign", deviceId: "dev-foreign" },
      controlUiVisible: hidden ? false : undefined,
      turnKind: kind === "preserved" ? "btw" : undefined,
    });
    const context = createChatAbortContext({ getRuntimeConfig: () => cfg });
    if (hasOwnedActive) {
      rpcSourceTesting.set("run-mine", mine);
      context.chatRunState.getOrCreate("run-mine").buffer = "partial parent reply";
      if (!late) {
        armTestProducer(context, "run-mine", mine);
      }
      mine.input.abortSignal.addEventListener("abort", () => {
        if (!late) {
          releaseSwarmRun("capacity");
        }
      });
    }
    if (allForeign || mixedOwner || hidden || kind === "preserved") {
      rpcSourceTesting.set("run-foreign", foreign);
    }
    const cancelInferenceForSession = vi.fn(() => ["worker-run"]);
    if (worker) {
      const workerRunId =
        kind === "represented worker"
          ? "run-mine"
          : kind === "hidden worker"
            ? "run-foreign"
            : "worker-run";
      context.workerEnvironmentService = createWorkerInferenceCancellationService(
        "main-session",
        [workerRunId],
        cancelInferenceForSession,
      );
    }
    const registerChild = () =>
      registerDescendant("cascade-queued", childKey, {
        requesterSessionKey: late ? orchestratorKey : sessionKey,
        requesterDisplayKey: sessionKey,
        queued: true,
      });
    if (late) {
      await writeSession(orchestratorKey, "orchestrator");
      await registerDescendant("orchestrator", orchestratorKey, {
        requesterSessionKey: sessionKey,
        requesterTurnRunId: "run-mine",
      });
    } else {
      await registerChild();
    }
    const start = vi.fn(async () => {});
    queueChild("cascade-ownership", "cascade-queued", "capacity", start);
    const entered = createDeferred();
    const proceed = createDeferred();
    const admission = late
      ? await beginSessionEffect({
          scope: resolveSessionStorePathCore(undefined, { agentId: "main" }),
          identities: [orchestratorKey],
          run: {
            runId: "orchestrator",
            sessionKey: orchestratorKey,
            sessionId: "orchestrator",
            agentId: "main",
          },
          assertAllowed: () => {},
          onInterrupt: () => entered.resolve(),
        })
      : undefined;
    const append = vi
      .spyOn(transcriptInject, "appendInjectedAssistantMessageToTranscript")
      .mockImplementationOnce(async () => {
        if (late) {
          releaseSwarmRun("capacity");
        }
        entered.resolve();
        await proceed.promise;
        return { ok: true, messageId: "aborted-partial" };
      });
    if (!hasOwnedActive && kind !== "orphan") {
      releaseSwarmRun("capacity");
    }
    const pending = stop({
      handler: cascade,
      context,
      request: {
        sessionKey,
        agentId: "main",
        preserveSideRuns: kind === "preserved",
        ...(late ? { runId: "run-mine" } : {}),
      },
      client: {
        connId: "conn-owner",
        connect: {
          device: { id: "dev-owner" },
          scopes:
            kind === "hidden worker" ? ["operator.admin"] : ["operator.read", "operator.write"],
        },
      },
    });
    try {
      if (hasOwnedActive) {
        await entered.promise;
        if (late) {
          expect(
            (await getSubagentRunByChildSessionKey(orchestratorKey))?.execution.endedAt,
          ).toBeUndefined();
          await registerChild();
        }
        if (canCascade) {
          expect(
            start,
            "selected queued work does not dispatch during parent partial persistence",
          ).not.toHaveBeenCalled();
        } else {
          expect(
            start,
            "foreign/protected/ordinary work must not be held during partial persistence",
          ).toHaveBeenCalledOnce();
        }
      }
      admission?.release();
      proceed.resolve();
      const respond = await pending;
      if (kind === "orphan") {
        releaseSwarmRun("capacity");
      }
      expect(requireLastRespondCall(respond)[0]).toBe(!allForeign);
      if (mixedOwner) {
        expect(requireLastRespondCall(respond)[1]).toMatchObject({
          aborted: true,
          runIds: ["run-mine"],
        });
        expect(mine.input.abortSignal.aborted).toBe(true);
        // The run retires once its producer's partial save settles.
        await mine.input.settlement.promise;
        expect(rpcSourceTesting.has("run-mine")).toBe(false);
        expect(rpcSourceTesting.get("run-foreign")).toBe(foreign);
      }
      const child = await getSubagentRunByChildSessionKey(childKey);
      if (canCascade) {
        expect(child).toMatchObject({
          endedReason: "subagent-killed",
          execution: { status: "terminal" },
        });
        expect(start).not.toHaveBeenCalled();
      } else {
        expect(child?.execution.endedAt).toBeUndefined();
        expect(start).toHaveBeenCalledOnce();
      }
      if (mine.input.abortSignal.aborted) {
        expect(isAgentRunDirectAbortReason(mine.input.abortSignal.reason)).toBe(true);
      }
      expect(foreign.input.abortSignal.aborted).toBe(false);
      expect(cancelInferenceForSession).not.toHaveBeenCalled();
    } finally {
      admission?.release();
      proceed.resolve();
      await pending;
      append.mockRestore();
      releaseSwarmRun("capacity");
    }
  });
});

it.for([
  { exact: false, peer: false },
  { exact: true, peer: false },
  { exact: false, peer: true },
  { exact: true, peer: true },
])(
  "retires stopped MCP transports without closing surviving leases ($exact, $peer)",
  async ({ exact, peer }, { signal }) => {
    await bindSessionMcpRuntimeTestScheduler();
    const receipts = await openFixtureReceiptChannel();
    const sessionKey = "agent:main:stopped-mcp";
    const sessionId = "stopped-mcp";
    await fixture.writeSession(sessionKey, sessionId);
    const acquire = async (id: string) => {
      const filePath = path.join(fixture.stateDir, `${id}.mjs`);
      const logPath = path.join(fixture.stateDir, `${id}.log`);
      await writeListToolsMcpServer({ filePath, logPath }, receipts.endpoint);
      const params = {
        sessionId: id,
        sessionKey: `agent:main:${id}`,
        workspaceDir: fixture.stateDir,
        manifestRegistry: { plugins: [] },
        cfg: {
          plugins: { enabled: false },
          mcp: { servers: { fixture: { command: process.execPath, args: [filePath] } } },
        },
      };
      const acquired = await acquireSessionMcpRuntime(params);
      await acquired.runtime.getCatalog();
      return { ...acquired, params, logPath };
    };
    const call = (runtime: Awaited<ReturnType<typeof acquire>>["runtime"]) =>
      runtime.callTool("fixture", "slow_tool", {});
    try {
      const target = await acquire(sessionId);
      const control = await acquire("continuing-mcp");
      await expect(call(target.runtime)).resolves.toMatchObject({ isError: false });
      await expect(call(control.runtime)).resolves.toMatchObject({ isError: false });
      await releaseSessionMcpRuntime(target);
      await releaseSessionMcpRuntime(control);
      await expect(call(target.runtime)).resolves.toMatchObject({ isError: false });
      const peerLease = peer ? await acquireSessionMcpRuntime(target.params) : undefined;
      const active = createActiveRun(sessionKey, { sessionId, owner: { connId: "request-owner" } });
      const respond = await invokeChatAbortHandler({
        handler: handleChatAbortRequestWithLifecycle,
        context: createChatAbortContext({ sources: [["stopped-run", active]] }),
        request: { sessionKey, userInitiated: true, ...(exact ? { runId: "stopped-run" } : {}) },
        client: { connId: "request-owner", connect: { scopes: ["operator.write"] } },
      });
      expect(requireLastRespondCall(respond)).toMatchObject([
        true,
        { aborted: true, runIds: ["stopped-run"] },
      ]);
      if (peerLease) {
        await expect(call(peerLease.runtime)).resolves.toMatchObject({ isError: false });
        await releaseSessionMcpRuntime(peerLease);
      }
      await expect(call(target.runtime)).rejects.toThrow();
      await withinTest(receipts.waitForExit(target.logPath), signal);
      await expect(call(control.runtime)).resolves.toMatchObject({ isError: false });
    } finally {
      await disposeAllSessionMcpRuntimes();
      await receipts.close();
    }
  },
);
