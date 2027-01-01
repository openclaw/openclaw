import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import {
  createSubagentRunRecord,
  type SubagentRunRecordOverrides,
} from "../agents/subagent-test-fixtures.test-helpers.js";
import { subagentRuns } from "../agents/subagents/registry/subagent-registry-memory.js";
import * as registry from "../agents/subagents/registry/subagent-registry.js";
import { setRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import { resolveSessionStorePathCore } from "../config/sessions/paths.js";
import { replaceSessionEntrySync } from "../config/sessions/session-accessor.sqlite-entry.js";
import { readSessionQueuedInputPage } from "../config/sessions/session-pending-input-history.js";
import { readSessionSubmittedInput } from "../config/sessions/session-pending-input-source.js";
import type { InternalSessionEntry } from "../config/sessions/types.js";
import * as workAdmission from "../process/gateway-work-admission.js";
import { createDeferredCore } from "../shared/deferred.js";
import { openOpenClawAgentDatabase } from "../state/openclaw-agent-db.js";
import { ensureSessionPendingInputsSchema } from "../state/openclaw-agent-pending-inputs-schema.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { continueSessionQueuedInputs } from "./queued-chat-inputs.js";
import { createContext } from "./server-plugin-in-process-dispatch.test-support.js";
import { prepareRestartCompletionCustody } from "./session-restart-resume-custody.js";
import { prepareRestartStores } from "./session-restart-resume-discovery.js";

const sessionKey = "agent:main:dashboard:parent";
const chat: InternalSessionEntry = {
  sessionId: "parent",
  lifecycleRevision: "original",
  updatedAt: 1,
};
const target = () => ({
  agentId: "main",
  physicalAgentId: "main",
  storePath: resolveSessionStorePathCore(undefined, { agentId: "main" }),
});

let resumed: MockInstance<typeof registry.resumeSubagentRun>;
beforeEach(() => {
  resumed = vi.spyOn(registry, "resumeSubagentRun").mockImplementation(() => {});
});
afterEach(() => {
  resumed.mockRestore();
  subagentRuns.clear();
  vi.unstubAllEnvs();
});

const withParent = (entry: Partial<InternalSessionEntry>, run: () => Promise<void>) =>
  withOpenClawTestState({ scenario: "minimal" }, async () => {
    setRuntimeConfigSnapshot({});
    replaceSessionEntrySync({ ...target(), sessionKey }, chat);
    replaceSessionEntrySync({ ...target(), sessionKey }, { ...chat, ...entry });
    await run();
  });

function storedHelper(runId: string, overrides: Partial<SubagentRunRecordOverrides> = {}) {
  const helper = createSubagentRunRecord({
    runId,
    childSessionKey: `agent:main:subagent:${runId}`,
    requesterSessionKey: sessionKey,
    requesterAgentId: "main",
    requesterStorePath: target().storePath,
    completionRequesterSessionId: chat.sessionId,
    completionRequesterLifecycleRevision: chat.lifecycleRevision,
    expectsCompletionMessage: true,
    endedAt: 1,
    ...overrides,
  });
  subagentRuns.set(runId, helper);
  subagentRuns.retireCompletionAuthority(helper);
  return helper;
}

async function afterRestart(controller = new AbortController()) {
  const context = createContext();
  context.resolveGatewayContext = () => context;
  const params = { context, signal: controller.signal, log: { warn: vi.fn() } };
  const stores = await prepareRestartStores(params, [target()]);
  return { params, custody: prepareRestartCompletionCustody(params, stores![0]!) };
}
const resumedRuns = () => resumed.mock.calls.map(([runId]) => runId);

describe("which results go on after a restart", () => {
  it.each([
    { name: "still owed", overrides: {}, goesOn: true },
    {
      name: "of a helper paused for its own helpers",
      overrides: { pauseReason: "sessions_yield" },
      goesOn: true,
    },
    {
      name: "already read and cleaned up",
      overrides: { delivery: { status: "delivered" }, cleanupCompletedAt: 2 },
      goesOn: false,
    },
    { name: "for another agent's chat", overrides: { requesterAgentId: "other" }, goesOn: false },
  ] as const)("a result $name: $goesOn", ({ overrides, goesOn }) =>
    withParent({}, async () => {
      const helper = storedHelper("helper", overrides);
      const { custody } = await afterRestart();
      expect(subagentRuns.isCompletionAuthorityRetired(helper)).toBe(!goesOn);
      custody.resume();
      expect(resumedRuns()).toEqual(goesOn ? ["helper"] : []);
    }),
  );

  it.each([
    { cleanupCompletedAt: undefined, finishes: true },
    { cleanupCompletedAt: 2, finishes: false },
  ])("a result the cut-off turn had read finishes its cleanup: $finishes", (row) =>
    withParent({ lifecycleRunId: "cut-off" }, async () => {
      storedHelper("helper", {
        delivery: { status: "delivered", readByRunId: "cut-off" },
        cleanupCompletedAt: row.cleanupCompletedAt,
      });
      (await afterRestart()).custody.resume();
      expect(resumedRuns()).toEqual(row.finishes ? ["helper"] : []);
    }),
  );

  it("a result its parent had finished with is cleaned up on the next start", () =>
    withParent({ status: "done" }, async () => {
      storedHelper("helper", { delivery: { status: "delivered" }, cleanupCompletedAt: undefined });
      (await afterRestart()).custody.resume();
      expect(resumedRuns()).toEqual(["helper"]);
    }));

  it("a result stays open until the turn that goes on with it has ended", () =>
    withParent({}, async () => {
      storedHelper("read", { delivery: { status: "pending", readByRunId: "cut-off" } });
      storedHelper("other");
      const turn = createDeferredCore();
      const { custody } = await afterRestart();
      custody.holdReadBy("cut-off", turn.promise);
      custody.resume();
      expect(resumedRuns()).toEqual(["other"]);
      turn.resolve();
      await vi.waitFor(() => expect(resumedRuns()).toEqual(["other", "read"]));
    }));

  it.each([
    { stored: "token-a", marker: undefined, startup: "token-a", goesOn: true },
    { stored: "token-a", marker: undefined, startup: "token-b", goesOn: false },
    { stored: undefined, marker: undefined, startup: "token-b", goesOn: false },
    { stored: "token-b", marker: "token-a", startup: "token-b", goesOn: false },
    { stored: undefined, marker: undefined, startup: undefined, goesOn: true },
  ])(
    "work from scope $marker/$stored at startup scope $startup: $goesOn",
    ({ stored, marker, startup, goesOn }) =>
      withParent(
        {
          ...(stored ? { lifecycleRestartScope: stored } : {}),
          ...(marker ? { resumeAfterRestart: { scope: marker } } : {}),
        },
        async () => {
          storedHelper("helper");
          vi.stubEnv("OPENCLAW_GATEWAY_RESTART_RESUME_SCOPE", startup);
          const { custody } = await afterRestart();
          custody.resume();
          expect(resumedRuns()).toEqual(goesOn ? ["helper"] : []);
        },
      ),
  );

  it("an archived chat gets nothing", () =>
    withParent({}, async () => {
      const helper = storedHelper("helper");
      const { params } = await afterRestart();
      subagentRuns.retireCompletionAuthority(helper);
      const custody = prepareRestartCompletionCustody(params, {
        target: target(),
        entries: [{ sessionKey, entry: { ...chat, archivedAt: 2 } }],
      });
      custody.resume();
      expect(resumedRuns()).toEqual([]);
      expect(subagentRuns.isCompletionAuthorityRetired(helper)).toBe(true);
    }));
});

describe("when things change before delivery goes on", () => {
  it("a helper that was replaced meanwhile is left alone, the others go on", () =>
    withParent({}, async () => {
      const replaced = storedHelper("replaced");
      storedHelper("other");
      const { custody } = await afterRestart();
      subagentRuns.set("replaced", { ...replaced, generation: (replaced.generation ?? 0) + 1 });
      custody.resume();
      expect(resumedRuns()).toEqual(["other"]);
    }));

  it("another restart leaves every result for the next start", () =>
    withParent({}, async () => {
      storedHelper("helper");
      const { custody } = await afterRestart();
      using _ = vi.spyOn(workAdmission, "isGatewayRestartDraining").mockReturnValue(true);
      custody.resume();
      expect(resumedRuns()).toEqual([]);
      expect(() => custody.assertCurrent()).toThrow(workAdmission.GatewayDrainingError);
    }));

  it("a cancelled startup delivers nothing", () =>
    withParent({}, async () => {
      storedHelper("helper");
      const controller = new AbortController();
      const { custody } = await afterRestart(controller);
      controller.abort(new Error("startup cancelled"));
      expect(() => custody.resume()).toThrow("startup cancelled");
      expect(resumedRuns()).toEqual([]);
    }));
});

it("a message queued by an older version isn't sent, its result comes from the helper's row", () =>
  withParent({}, async () => {
    storedHelper("helper");
    const parent = { ...target(), sessionKey, sessionId: chat.sessionId };
    const runId = `announce:requester-settle:main:${sessionKey}:helper`;
    const message = {
      role: "user",
      content: "The helper's result",
      timestamp: 2,
      idempotencyKey: `${runId}:user`,
      provenance: {
        kind: "inter_session",
        sourceTool: "subagent_settle",
        sourceSessionKey: "agent:main:subagent:helper",
      },
    };
    const { db } = openOpenClawAgentDatabase({ agentId: "main" });
    ensureSessionPendingInputsSchema(db);
    db.prepare(
      `INSERT INTO session_pending_inputs (
        input_id, session_key, session_id, idempotency_key, run_id, request_hash,
        message_json, lifecycle_generation, state, accepted_at, consumed_event_id
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'queued', ?, NULL)`,
    ).run(
      "old-input",
      sessionKey,
      chat.sessionId,
      message.idempotencyKey,
      runId,
      "request:old",
      JSON.stringify(message),
      "old-generation",
      2,
    );

    const { params, custody } = await afterRestart();
    await continueSessionQueuedInputs(params.context, parent, {
      ...params,
      assertCurrent: custody.assertCurrent,
    });
    custody.resume();

    expect((await readSessionQueuedInputPage(parent)).rows).toEqual([]);
    expect(
      await readSessionSubmittedInput(parent, message.idempotencyKey, { includeSource: true }),
    ).toMatchObject({ state: "cancelled", endCause: "restart-unrecoverable" });
    expect(resumedRuns()).toEqual(["helper"]);
  }));
