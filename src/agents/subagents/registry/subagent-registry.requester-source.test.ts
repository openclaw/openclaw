import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { setRuntimeConfigSnapshot } from "../../../config/config.js";
import { callGateway } from "../../../gateway/call.js";
import { captureQueuedOperatorRecoverySource } from "../../../gateway/operator-run-recovery-source.js";
import {
  createOperatorRecoveryFixture,
  pairedOperator,
  restoreFixture,
} from "../../../gateway/operator-run-recovery.test-support.js";
import { bindGatewayLifecycleRequest } from "../../../gateway/server-lifecycle-runtime-context.js";
import { createContext } from "../../../gateway/server-plugin-in-process-dispatch.test-support.js";
import { createSyntheticPluginRuntimeClient } from "../../../gateway/server-plugin-runtime-client.js";
import { reactivateCompletedSubagentSession } from "../../../gateway/session-subagent-reactivation.js";
import { onAgentEvent } from "../../../infra/agent-events.js";
import { withPluginRuntimeGatewayRequestScope } from "../../../plugins/runtime/gateway-request-scope.js";
import { ensureProfileForEmail } from "../../../state/user-profiles.js";
import { withOpenClawTestState } from "../../../test-utils/openclaw-test-state.js";
import { loadSubagentRegistryFromSqlite } from "./subagent-registry-state.fixture.test-support.js";
import { completeSubagentRunWithRecovery, registerSubagentRun } from "./subagent-registry.js";
import { resetSubagentRegistryForTests } from "./subagent-registry.test-helpers.js";

vi.mock("../../../gateway/call.js", { spy: true });
vi.mock("../../../gateway/server-lifecycle-runtime-context.js", { spy: true });
vi.mock("../../../infra/agent-events.js", { spy: true });

beforeEach(() => {
  vi.mocked(callGateway).mockResolvedValue({ status: "pending" });
  vi.mocked(bindGatewayLifecycleRequest).mockReturnValue(callGateway);
  vi.mocked(onAgentEvent).mockReturnValue(() => {});
});

afterEach(async () => {
  await resetSubagentRegistryForTests({ persist: false });
  vi.mocked(callGateway).mockReset();
  vi.mocked(bindGatewayLifecycleRequest).mockReset();
  vi.mocked(onAgentEvent).mockReset();
});

// Restart recovery re-admits this saved source for the woken parent turn.
it("saves the spawning requester's restart source on the registered run", () =>
  withOpenClawTestState({ scenario: "minimal" }, async ({ stateDir }) => {
    setRuntimeConfigSnapshot({});
    const profile = ensureProfileForEmail("spawn-requester@example.test");
    const requester = await createOperatorRecoveryFixture({
      stateDir,
      profileId: profile.id,
      context: createContext(),
      config: {},
      scopes: ["operator.read", "operator.write"],
      device: pairedOperator(),
    });
    using live = await restoreFixture(requester);
    const resolveGatewayContext = () => requester.context;
    const client = createSyntheticPluginRuntimeClient({
      operatorRunAuthority: live.authority,
      scopes: ["operator.read", "operator.write"],
    });
    await withPluginRuntimeGatewayRequestScope(
      { client, context: requester.context, resolveGatewayContext, isWebchatConnect: () => false },
      () =>
        registerSubagentRun({
          runId: "saved-requester-source",
          childSessionKey: "agent:main:subagent:saved-requester-source",
          childAgentId: "main",
          sessionEntry: { sessionId: "original-saved-requester-source" },
          requesterSessionKey: "agent:main:main",
          requesterDisplayKey: "main",
          task: "result",
          cleanup: "keep",
          expectsCompletionMessage: true,
          gatewayContextResolver: resolveGatewayContext,
        }),
    );
    const saved = loadSubagentRegistryFromSqlite().get("saved-requester-source");
    expect(saved?.requesterOperatorSource?.kind).toBe("gateway");
    expect(saved?.requesterOperatorSource).toEqual(
      captureQueuedOperatorRecoverySource(live.authority),
    );
  }));

it("records explicit System custody when the spawning request has no person", () =>
  withOpenClawTestState({ scenario: "minimal" }, async () => {
    setRuntimeConfigSnapshot({});
    const context = createContext();
    const resolveGatewayContext = () => context;
    await withPluginRuntimeGatewayRequestScope(
      {
        client: createSyntheticPluginRuntimeClient({ scopes: ["operator.write"] }),
        context,
        resolveGatewayContext,
        isWebchatConnect: () => false,
      },
      () =>
        registerSubagentRun({
          runId: "saved-system-source",
          childSessionKey: "agent:main:subagent:saved-system-source",
          childAgentId: "main",
          sessionEntry: { sessionId: "original-saved-system-source" },
          requesterSessionKey: "agent:main:main",
          requesterDisplayKey: "main",
          task: "result",
          cleanup: "keep",
          expectsCompletionMessage: true,
          gatewayContextResolver: resolveGatewayContext,
        }),
    );
    expect(
      loadSubagentRegistryFromSqlite().get("saved-system-source")?.requesterOperatorSource,
    ).toBe(null);
  }));

it("records the newly admitted requester when a completed child starts a new task", () =>
  withOpenClawTestState({ scenario: "minimal" }, async ({ stateDir }) => {
    setRuntimeConfigSnapshot({});
    const childSessionKey = "agent:main:subagent:new-requester";
    const make = async (name: string, scopes: string[]) =>
      createOperatorRecoveryFixture({
        stateDir,
        profileId: ensureProfileForEmail(`${name}@example.test`).id,
        context: createContext(),
        config: {},
        scopes,
        device: pairedOperator(),
        ...(name === "original"
          ? { sessionKey: childSessionKey, sessionId: "new-requester-child" }
          : {}),
      });
    const original = await make("original", ["operator.admin"]);
    const next = await make("next", ["operator.write"]);
    using originalLive = await restoreFixture(original);
    using nextLive = await restoreFixture(next);
    const under = <T>(
      source: typeof original,
      authority: typeof originalLive.authority,
      run: () => Promise<T>,
    ) =>
      withPluginRuntimeGatewayRequestScope(
        {
          client: createSyntheticPluginRuntimeClient({
            operatorRunAuthority: authority,
            scopes: [...authority.scopes],
          }),
          context: source.context,
          resolveGatewayContext: () => source.context,
          isWebchatConnect: () => false,
        },
        run,
      );
    await under(original, originalLive.authority, () =>
      registerSubagentRun({
        runId: "original-task",
        childSessionKey,
        childAgentId: "main",
        sessionEntry: { sessionId: "new-requester-child" },
        requesterSessionKey: "agent:main:main",
        requesterDisplayKey: "main",
        task: "original task",
        cleanup: "keep",
        spawnMode: "session",
        gatewayContextResolver: () => original.context,
      }),
    );
    await completeSubagentRunWithRecovery(
      {
        runId: "original-task",
        outcome: { status: "ok" },
        reason: "subagent-complete",
        triggerCleanup: false,
        suppressSessionEffects: true,
      },
      "requester-source-test",
    );
    expect(
      await under(next, nextLive.authority, () =>
        reactivateCompletedSubagentSession({
          sessionKey: childSessionKey,
          runId: "next-task",
          task: "next task",
          operatorAuthority: nextLive.authority,
          gatewayContextResolver: () => next.context,
        }),
      ),
    ).toBe(true);
    const rows = loadSubagentRegistryFromSqlite();
    expect(rows.get("original-task")?.requesterOperatorSource).toEqual(
      captureQueuedOperatorRecoverySource(original.sourceAuthority),
    );
    expect(rows.get("next-task")).toMatchObject({
      taskRunId: "next-task",
      task: "next task",
      requesterOperatorSource: captureQueuedOperatorRecoverySource(next.sourceAuthority),
    });
  }));
