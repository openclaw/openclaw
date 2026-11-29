/** Real handler and registry proof for turn-scoped descendant cancellation. */
// Preserve module setup before modules that consume it.
// oxfmt-ignore
import { useChatAbortRegistryFixture } from "./chat.abort-registry.test-support.js";
import { expectDefined } from "@openclaw/normalization-core/expect";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDeferred } from "../../../test/helpers/promise.js";
import { createTestOperatorAuthority } from "../../agents/admitted-run-context.test-support.js";
import type { AgentHarness } from "../../agents/harness/types.js";
import { getSubagentRunByChildSessionKey } from "../../agents/subagents/registry/subagent-registry.test-helpers.js";
import { loadSessionEntry } from "../../config/sessions/session-accessor.js";
import {
  captureExecRequestCustody,
  withExecRequestTurn,
  type ExecRequestIdentity,
} from "../../infra/exec-request-context.js";
import { createEmptyPluginRegistry } from "../../plugins/registry-empty.js";
import { resetPluginRuntimeStateForTest, setActivePluginRegistry } from "../../plugins/runtime.js";
import { ensureProfileForEmail } from "../../state/user-profiles.js";
import { createWorkerInferenceCancellationService } from "../worker-environments/inference-control.test-helpers.js";
import { handleChatAbortRequestWithLifecycle } from "./chat-abort-handler.js";
import { requireLastRespondCall } from "./chat.abort-authorization.test-helpers.js";
import {
  createActiveRun,
  createChatAbortContext,
  invokeChatAbortHandler,
} from "./chat.abort.test-helpers.js";

const fixture = useChatAbortRegistryFixture();
const { writeSession } = fixture;
const mainIdentity = { sessionKey: "agent:main:main", sessionId: "main-session", agentId: "main" };
const requestOwner = { connId: "request-owner", connect: { scopes: ["operator.write"] } };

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
    },
  );
});
