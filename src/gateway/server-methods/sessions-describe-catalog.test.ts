import { expectDefined } from "@openclaw/normalization-core/expect";
import { expect, it, vi } from "vitest";
import { createDeferred, withinTest } from "../../../test/helpers/promise.js";
import { createQueueTestRun } from "../../auto-reply/reply/queue.test-helpers.js";
import { enqueueFollowupRun } from "../../auto-reply/reply/queue/enqueue.js";
import { upsertSessionEntryCore } from "../../config/sessions/session-accessor.js";
import { registerAgentRunCapacityWait } from "../../infra/agent-run-capacity-wait.js";
import {
  clearAgentRunContext,
  getAgentRunLifecycleGeneration,
  registerAgentRunContext,
} from "../../infra/agent-run-registry.js";
import { withPluginRuntimeGatewayContextResolver } from "../../plugins/runtime/gateway-request-scope.js";
import { captureSessionTarget } from "../../sessions/session-controller.lifecycle.js";
import {
  bindSessionControllerSource,
  retireSessionControllerInput,
} from "../../sessions/session-controller.mailbox.js";
import { ensureProfileForEmail } from "../../state/user-profiles.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { prepareAgentRequestPreflight } from "../agent-turn/agent-request-preflight.js";
import { registerAgentTurnSourceAdmission } from "../agent-turn/agent-turn-source-admission.js";
import { registerChatAbortController } from "../chat-abort.js";
import { createSessionGoalFixture } from "../session-goal.test-support.js";
import { getSessionRowProjection } from "../session-row-projection-access.js";
import { claimRpcSourceForTest } from "../test-helpers.rpc-source.js";
import { captureRpcTargetForTest } from "./rpc-source-fixtures.test-support.js";
import { sessionReader } from "./sessions-keyed-read.test-support.js";
import {
  identifiedClient,
  initializeSessionReadContext,
  listSessions,
  requestContext,
  seedSessions,
} from "./sessions-read-cache.test-support.js";
import type { GatewayClient, GatewayRequestContext } from "./types.js";

const key = "agent:main:active";
const scope = { sessionKey: key, agentId: "main" };
const identity = { ...scope, sessionId: "main-active" };
function registerSource(runId: string, target = captureRpcTargetForTest(identity)) {
  return registerChatAbortController({
    target,
    runId,
    ...identity,
    timeoutMs: 60_000,
    kind: "agent",
  });
}

function activityReader(
  context: GatewayRequestContext,
  client: GatewayClient,
  runId: string,
  projected = false,
) {
  const read = sessionReader(context, client, key);
  return async (status: "queued" | "running" | "done", active: boolean, filter = false) => {
    const expected = {
      key,
      status,
      hasActiveRun: active,
      ...(!projected || !active ? { activeRunIds: active ? [runId] : [] } : {}),
    };
    const described = await read();
    expect(described).toMatchObject({ session: expected });
    if (projected && active) {
      expect(described).not.toHaveProperty("session.activeRunIds");
    }
    if (filter) {
      const filtered = await listSessions({
        context,
        client,
        request: { search: key, activeOnly: true },
      });
      expect(filtered.sessions).toEqual(active ? [expect.objectContaining(expected)] : []);
    }
  };
}

it.each(["chat", "projected"] as const)(
  "describes current %s activity independently of the goal",
  async (owner) => {
    await withOpenClawTestState({ scenario: "minimal" }, async () => {
      const cfg = await seedSessions();
      const context = requestContext(cfg);
      const client = identifiedClient("owner@example.com");
      const runId = `describe-${owner}-run`;
      await upsertSessionEntryCore(scope, {
        status: "done",
        goal: createSessionGoalFixture("active-goal", "Finish the task"),
      });
      await initializeSessionReadContext(context);
      const assertActivity = activityReader(context, client, runId, owner === "projected");
      const chat = owner === "chat" ? registerSource(runId) : undefined;
      const releaseSource = chat?.entry
        ? await claimRpcSourceForTest(chat.entry, { executionStarted: false })
        : undefined;
      registerAgentRunContext(runId, {
        ...identity,
        ...(owner === "projected" ? { projectSessionActive: true } : {}),
      });
      let releaseWait: ReturnType<typeof registerAgentRunCapacityWait>;
      const cleanup = () => {
        releaseSource?.();
        chat?.cleanup();
        clearAgentRunContext(runId);
      };
      try {
        if (chat?.entry) {
          const operation = expectDefined(chat.entry.input.claim?.operation, "admitted chat turn");
          await assertActivity("running", true);
          operation.markWaitingForGlobalLane();
          await assertActivity("queued", true);
          operation.markGlobalLaneWaitEnded();
          await assertActivity("running", true);
        }
        releaseWait = registerAgentRunCapacityWait(runId, getAgentRunLifecycleGeneration());
        await assertActivity("queued", true);
        releaseWait?.();
        await assertActivity("running", true);
        cleanup();
        await assertActivity("done", false);
      } finally {
        releaseWait?.();
        cleanup();
      }
    });
  },
);

it("projects configured-locator admissions through preparation and queuing without foreign-store activity", async ({
  signal,
}) => {
  await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    const cfg = await seedSessions();
    const context = requestContext(cfg);
    const resolveGatewayContext = () => context;
    context.resolveGatewayContext = resolveGatewayContext;
    const client = identifiedClient("owner@example.com");
    const runId = "configured-admission";
    const sourceWork = createDeferred();
    const registrations: ReturnType<typeof registerChatAbortController>[] = [];
    await upsertSessionEntryCore(scope, { status: "done" });
    await initializeSessionReadContext(context);
    const foreign = withPluginRuntimeGatewayContextResolver(resolveGatewayContext, () =>
      registerSource(
        "foreign-admission",
        captureSessionTarget({
          storeScope: state.statePath("foreign.sqlite"),
          ...scope,
          incarnation: identity.sessionId,
        }),
      ),
    );
    const foreignInput = expectDefined(foreign.entry, "foreign source").input;
    const assertActivity = activityReader(context, client, runId);
    try {
      // Identical logical identity in another physical store cannot activate this row.
      await assertActivity("done", false, true);
      const io = { emitAcceptance: vi.fn(), emitFinal: vi.fn() };
      const preflight = expectDefined(
        await prepareAgentRequestPreflight({
          request: { message: "Continue the task", sessionKey: key, idempotencyKey: runId },
          context,
          client,
          io,
        }),
        "agent preflight",
      );
      await withPluginRuntimeGatewayContextResolver(resolveGatewayContext, () =>
        registerAgentTurnSourceAdmission({
          preflight,
          io,
          sourceWork: sourceWork.promise,
          lifecycleGeneration: getAgentRunLifecycleGeneration(),
          principal: client,
          sessionKey: key,
          assertRequestCurrent: () => {},
          isSourcePreparationComplete: () => false,
          onCancelled: vi.fn(),
          onRegistered: (registration) => registrations.push(registration),
        }),
      );
      expect(io.emitAcceptance).not.toHaveBeenCalled();
      const entry = expectDefined(registrations[0]?.entry, "configured source");
      const projection = expectDefined(getSessionRowProjection(context), "row projection");
      const row = expectDefined(projection.capture({ key, agentId: "main" }), "physical row");
      expect(entry.input.target?.storeScope).not.toBe(row.storeTarget.storePath);
      // Reads occur outside the admission's ambient scope and must use their declared Gateway.
      await assertActivity("running", true, true);

      const queued = createQueueTestRun({ prompt: "Continue the task" });
      queued.run = { ...queued.run, ...identity, config: cfg };
      queued.abortSignal = entry.input.abortSignal;
      bindSessionControllerSource(entry.input, queued);
      expect(enqueueFollowupRun(key, queued, { mode: "followup" }, "none", undefined, false)).toBe(
        true,
      );
      await assertActivity("queued", true, true);

      retireSessionControllerInput(entry.input);
      sourceWork.resolve();
      await withinTest(entry.input.settlement.promise, signal);
      // The foreign source remains registered after the visible source settles.
      expect(foreignInput.phase).toBe("preparing");
      await assertActivity("done", false, true);
    } finally {
      sourceWork.resolve();
      for (const registration of registrations) {
        if (registration.entry) {
          retireSessionControllerInput(registration.entry.input);
        }
        registration.cleanup();
      }
      foreign.cleanup();
      await withinTest(
        Promise.all(
          [...registrations, foreign].flatMap(({ entry }) =>
            entry ? [entry.input.settlement.promise] : [],
          ),
        ),
        signal,
      );
    }
  });
});

it.each(["replacement", "draft", "failure"] as const)(
  "preserves current session visibility through catalog lookup: %s",
  async (change) => {
    await withOpenClawTestState({ scenario: "minimal" }, async () => {
      const config = await seedSessions();
      if (change === "draft") {
        config.gateway = {
          roles: {
            default: "reader",
            definitions: {
              reader: { agents: "*", scopes: ["operator.read"], sessions: { others: "view" } },
            },
          },
        };
        await upsertSessionEntryCore(scope, {
          createdActor: {
            type: "human",
            source: "profile",
            id: ensureProfileForEmail("owner@example.com").id,
          },
        });
      }
      const context = {
        ...requestContext(config),
        readPreparedGatewayModelCatalog: async () => {
          if (change === "failure") {
            throw new Error("prepared owner retired");
          }
          await upsertSessionEntryCore(
            scope,
            change === "draft"
              ? { visibility: "draft" }
              : { sessionId: "replacement-session", label: "Current conversation" },
          );
          return undefined;
        },
      };
      const client = identifiedClient(
        change === "draft" ? ensureProfileForEmail("viewer@example.com").id : "owner@example.com",
      );
      await initializeSessionReadContext(context);
      const result = await sessionReader(context, client, key)();
      if (change === "draft") {
        expect(result).toEqual({ session: null });
      } else {
        expect(result).toMatchObject({
          session:
            change === "replacement"
              ? { sessionId: "replacement-session", displayName: "Current conversation" }
              : { sessionId: "main-active" },
        });
      }
    });
  },
);
