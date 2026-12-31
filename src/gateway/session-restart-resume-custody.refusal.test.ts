import { afterEach, beforeEach, expect, it, vi, type MockInstance } from "vitest";
import { createSubagentRunRecord } from "../agents/subagent-test-fixtures.test-helpers.js";
import {
  recordRequesterDelivery,
  recordRequesterHandoff,
} from "../agents/subagents/registry/subagent-delivery-state.js";
import { subagentRuns } from "../agents/subagents/registry/subagent-registry-memory.js";
import { restoreSubagentRunsFromDisk } from "../agents/subagents/registry/subagent-registry-persistence.js";
import { saveSubagentRegistryChangesToSqlite } from "../agents/subagents/registry/subagent-registry-state.fixture.test-support.js";
import { clearSubagentRunsReadCacheForTest } from "../agents/subagents/registry/subagent-registry-state.js";
import type { SubagentRunRecord } from "../agents/subagents/registry/subagent-registry.types.js";
import { setRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import { resolveSessionStorePathCore } from "../config/sessions/paths.js";
import * as sessionAccessor from "../config/sessions/session-accessor.js";
import { replaceSessionEntrySync } from "../config/sessions/session-accessor.sqlite-entry.js";
import { loadSessionTranscriptEvents } from "../config/sessions/session-transcript-events.js";
import { GatewayOperatorAccessUnavailableError } from "../infra/operator-authority-error.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { GatewayOperatorAccessDeniedError } from "./operator-access-policy.js";
import { OperatorRefusalError } from "./operator-refusal.js";
import * as operatorRecovery from "./operator-run-recovery.js";
import { createContext } from "./server-plugin-in-process-dispatch.test-support.js";
import { prepareRestartCompletionCustody } from "./session-restart-resume-custody.js";
import { prepareRestartStores } from "./session-restart-resume-discovery.js";

let restore: MockInstance<typeof operatorRecovery.restoreGatewayQueuedOperatorRecovery>;
beforeEach(() => {
  restore = vi.spyOn(operatorRecovery, "restoreGatewayQueuedOperatorRecovery");
});

const DAY_MS = 24 * 60 * 60_000;
const NOTICE =
  "OpenClaw did not deliver a background task's result. The access of the person who started it has ended. Ask them or a Gateway admin to restore that access, then start the task again.";
const MISSING_SOURCE_NOTICE =
  "OpenClaw did not deliver a background task's result. The original requester's sign-in was not saved, so its permissions cannot be checked. Send a new message to start the task with your current permissions.";
const target = () => ({
  agentId: "main",
  physicalAgentId: "main",
  storePath: resolveSessionStorePathCore(undefined, { agentId: "main" }),
});
const refusal = (cause: GatewayOperatorAccessDeniedError["accessCause"]) => {
  const denied = new GatewayOperatorAccessDeniedError(cause);
  return new OperatorRefusalError("access-ended", { cause: denied });
};

const created: string[] = [];
afterEach(() => {
  for (const runId of created.splice(0)) {
    subagentRuns.delete(runId);
  }
  clearSubagentRunsReadCacheForTest();
  restore.mockRestore();
});

function openChat(name: string) {
  const sessionKey = `agent:main:dashboard:${name}`;
  const entry = { sessionId: name, lifecycleRevision: `${name}-rev`, updatedAt: 1 };
  replaceSessionEntrySync({ ...target(), sessionKey }, entry);
  return { sessionKey, ...entry };
}

function owedChild(
  chat: ReturnType<typeof openChat>,
  runId: string,
  endedAt: number,
  capturedAt?: number,
) {
  const child = createSubagentRunRecord({
    runId,
    childSessionKey: `agent:main:subagent:${runId}`,
    requesterSessionKey: chat.sessionKey,
    requesterAgentId: "main",
    requesterStorePath: target().storePath,
    completionRequesterSessionId: chat.sessionId,
    completionRequesterLifecycleRevision: chat.lifecycleRevision,
    expectsCompletionMessage: true,
    spawnMode: "session",
    completionTarget: "parent",
    createdAt: endedAt - 1_000,
    endedAt,
    delivery: { status: "pending" },
    completion: { required: true, resultText: `Saved output for ${runId}` },
    requesterOperatorSource: { kind: "unavailable", reason: runId } as never,
  });
  if (capturedAt !== undefined) {
    child.completion = { ...child.completion, required: true, capturedAt };
  }
  subagentRuns.set(child.runId, child);
  subagentRuns.retireCompletionAuthority(child);
  saveSubagentRegistryChangesToSqlite(subagentRuns, [child.runId]);
  created.push(child.runId);
  return child;
}

async function restartRecovery() {
  const context = createContext();
  context.resolveGatewayContext = () => context;
  const restart = { context, signal: new AbortController().signal, log: { warn: vi.fn() } };
  const stores = await prepareRestartStores(restart, [target()]);
  await prepareRestartCompletionCustody(restart, stores![0]!);
  return restart.log.warn.mock.calls.map(([line]) => String(line));
}

async function notices(chat: ReturnType<typeof openChat>, text = NOTICE) {
  const events = await loadSessionTranscriptEvents({
    agentId: "main",
    sessionId: chat.sessionId,
    sessionKey: chat.sessionKey,
    storePath: target().storePath,
  });
  return events.filter((event) => JSON.stringify(event).includes(text));
}

function attemptsFor(child: SubagentRunRecord) {
  return restore.mock.calls.filter(
    ([params]) => JSON.stringify(params.source) === JSON.stringify(child.requesterOperatorSource),
  ).length;
}

const withState = (run: () => Promise<void>) =>
  withOpenClawTestState(
    { scenario: "minimal", env: { OPENCLAW_TEST_READ_SUBAGENT_RUNS_FROM_SQLITE: "1" } },
    async () => {
      setRuntimeConfigSnapshot({});
      await run();
    },
  );

it.for([
  { name: "grant-revoked", failure: () => refusal("grant-revoked"), notice: NOTICE },
  {
    name: "access-record-inactive",
    failure: () => refusal("access-record-inactive"),
    notice: NOTICE,
  },
  {
    name: "missing requester source",
    failure: () => new OperatorRefusalError("requester-source-unavailable"),
    notice: MISSING_SOURCE_NOTICE,
  },
])(
  "settles refused children once with one notice to their requesting chat ($name)",
  ({ failure, notice }) =>
    withState(async () => {
      const requesting = openChat("requesting");
      const other = openChat("other");
      const children = [1, 2].map((n) =>
        owedChild(requesting, `refused-${n}`, Date.now() - DAY_MS),
      );
      restore.mockRejectedValue(failure());

      await restartRecovery();
      await restartRecovery();

      for (const child of children) {
        expect(attemptsFor(child)).toBe(1);
        const settled = subagentRuns.get(child.runId);
        expect(settled?.delivery?.status).toBe("discarded");
        expect(settled?.suppressCompletionDelivery).toBe(true);
        expect(settled?.completion).toEqual(child.completion);
      }
      const shown = await notices(requesting, notice);
      expect(shown).toHaveLength(1);
      expect(await notices(other, notice)).toEqual([]);
      for (const child of children) {
        expect(JSON.stringify(shown[0])).not.toContain(child.childSessionKey);
        expect(JSON.stringify(shown[0])).not.toContain(child.runId);
        expect(JSON.stringify(shown[0])).not.toContain(`Saved output for ${child.runId}`);
      }
    }),
);

it.each([
  { evidence: "consumed", delivered: true },
  { evidence: "linked correction", delivered: true },
  { evidence: "committed input", delivered: true },
  { evidence: "private successor", delivered: true },
  { evidence: "public successor", delivered: true },
  { evidence: "empty successor", delivered: false },
  { evidence: "different child", delivered: false },
  { evidence: "waiting", delivered: false },
])(
  "reports a missing requester source only for results still owed ($evidence)",
  ({ evidence, delivered }) =>
    withState(async () => {
      const original = openChat("settled-before-restart");
      const child = owedChild(original, "settled-child", Date.now());
      child.spawnMode = "run";
      if (evidence === "public successor") {
        delete child.completionTarget;
      }
      const chat = evidence.endsWith("successor")
        ? { ...original, sessionId: "successor", lifecycleRevision: "successor-rev" }
        : original;
      if (chat !== original) {
        replaceSessionEntrySync(
          { ...target(), sessionKey: chat.sessionKey },
          {
            sessionId: chat.sessionId,
            lifecycleRevision: chat.lifecycleRevision,
            updatedAt: Date.now(),
          },
        );
      }
      const runId = `announce:requester-settle:main:${chat.sessionKey}:${child.runId}`;
      child.requesterSettleWake = {
        status: "dispatching",
        attemptCount: 1,
        batchRunIds: [child.runId],
      };
      const consumed = evidence === "consumed" || evidence === "linked correction";
      child.delivery = {
        status: "pending",
        requesterDelivery: { state: consumed ? "consumed" : "waiting", runId },
      };
      if (evidence === "linked correction") {
        child.watchdogStopped = true;
        child.execution.outcome = { status: "error", error: "run stalled" };
        child.lateExecCompletion = { runId: "late-command" };
      }
      if (
        evidence === "committed input" ||
        evidence === "private successor" ||
        evidence === "public successor" ||
        evidence === "different child"
      ) {
        await sessionAccessor.appendTranscriptMessage(
          { ...target(), ...chat },
          {
            message: {
              role: "user",
              content: "Captured child result",
              timestamp: Date.now(),
              idempotencyKey: `${runId}:user`,
              provenance: {
                kind: "inter_session",
                sourceTool: "subagent_settle",
                sourceSessionKey:
                  evidence === "different child"
                    ? "agent:main:subagent:other"
                    : child.childSessionKey,
              },
            },
          },
        );
      }
      saveSubagentRegistryChangesToSqlite(subagentRuns, [child.runId]);
      restore.mockRejectedValue(new OperatorRefusalError("requester-source-unavailable"));

      await restartRecovery();
      await restartRecovery();

      const settled = subagentRuns.get(child.runId);
      expect(await notices(chat, MISSING_SOURCE_NOTICE)).toHaveLength(delivered ? 0 : 1);
      expect(settled?.delivery?.status).toBe(delivered ? "delivered" : "discarded");
      if (delivered) {
        expect(settled?.delivery?.requesterDelivery).toMatchObject({ state: "consumed", runId });
      }
      expect(settled?.lateExecCompletion).toEqual(child.lateExecCompletion);
      expect(settled?.requesterSettleWake).toBeUndefined();
    }),
);

it.for([
  {
    name: "grant-revoked",
    failure: () => refusal("grant-revoked"),
    notice: NOTICE,
  },
  {
    name: "missing requester source",
    failure: () => new OperatorRefusalError("requester-source-unavailable"),
    notice: MISSING_SOURCE_NOTICE,
  },
])(
  "settles a direct result its parent already read and refuses only the unread one ($name)",
  ({ failure, notice }) =>
    withState(async () => {
      const read = openChat("read-only");
      const mixed = openChat("mixed");
      const old = owedChild(read, "read-old", Date.now() - 30 * DAY_MS);
      const fresh = owedChild(read, "read-fresh", Date.now() - DAY_MS);
      const recent = owedChild(mixed, "read-recent", Date.now() - DAY_MS);
      const unread = owedChild(mixed, "unread", Date.now() - DAY_MS);
      for (const child of [old, fresh, recent, unread]) {
        recordRequesterHandoff(child);
      }
      for (const child of [old, fresh, recent]) {
        const runId = `announce:v1:${child.childSessionKey}:${child.runId}`;
        recordRequesterDelivery(child, { state: "consumed", runId, at: Date.now() });
      }
      const runIds = [old.runId, fresh.runId, recent.runId, unread.runId];
      saveSubagentRegistryChangesToSqlite(subagentRuns, runIds);
      for (const runId of runIds) {
        subagentRuns.delete(runId);
      }
      clearSubagentRunsReadCacheForTest();
      await restoreSubagentRunsFromDisk({ runs: subagentRuns });
      restore.mockRejectedValue(failure());

      const warnings = await restartRecovery();
      await restartRecovery();

      for (const child of [old, fresh, recent]) {
        const settled = subagentRuns.get(child.runId);
        expect(settled?.delivery).toMatchObject({
          status: "delivered",
          requesterDelivery: { state: "consumed" },
        });
        expect(settled?.delivery?.discardedAt).toBeUndefined();
        expect(settled?.delivery?.lastError).toBeUndefined();
        expect(settled?.completion).toEqual(child.completion);
        expect(attemptsFor(child)).toBe(1);
      }
      expect(subagentRuns.get(unread.runId)?.delivery).toMatchObject({
        status: "discarded",
        lastError: notice,
      });
      expect(await notices(read, notice)).toEqual([]);
      expect(await notices(mixed, notice)).toHaveLength(1);
      expect(warnings.some((line) => line.includes("older than 7 days"))).toBe(false);
    }),
);

it("retains a committed batch across an interruption between child recoveries", () =>
  withState(async () => {
    const chat = openChat("committed-batch");
    const first = owedChild(chat, "alpha", Date.now());
    const second = owedChild(chat, "beta", Date.now());
    const batchRunIds = [first.runId, second.runId];
    const runId = `announce:requester-settle:main:${chat.sessionKey}:alpha,beta`;
    for (const child of [first, second]) {
      child.requesterSettleWake = { status: "dispatching", attemptCount: 1, batchRunIds };
      child.delivery = { status: "pending", requesterDelivery: { state: "waiting", runId } };
    }
    saveSubagentRegistryChangesToSqlite(subagentRuns, batchRunIds);
    await sessionAccessor.appendTranscriptMessage(
      { ...target(), ...chat },
      {
        message: {
          role: "user",
          content: "Both results",
          timestamp: Date.now(),
          idempotencyKey: runId + ":user",
          provenance: {
            kind: "inter_session",
            sourceTool: "subagent_settle",
            sourceSessionKey: first.childSessionKey,
          },
        },
      },
    );
    const unavailable = new OperatorRefusalError("requester-source-unavailable");
    restore
      .mockRejectedValueOnce(unavailable)
      .mockRejectedValueOnce(new GatewayOperatorAccessUnavailableError())
      .mockRejectedValue(unavailable);
    await restartRecovery();
    for (const id of batchRunIds) {
      subagentRuns.delete(id);
    }
    clearSubagentRunsReadCacheForTest();
    await restoreSubagentRunsFromDisk({ runs: subagentRuns });
    expect(subagentRuns.get(second.runId)?.delivery).toMatchObject({
      status: "pending",
      requesterDelivery: { state: "consumed", runId },
    });
    await restartRecovery();
    expect(await notices(chat, MISSING_SOURCE_NOTICE)).toHaveLength(0);
    for (const id of batchRunIds) {
      expect(subagentRuns.get(id)?.delivery).toMatchObject({
        status: "delivered",
        requesterDelivery: { state: "consumed", runId },
      });
    }
  }));

it("settles a refused result older than 7 days without a chat notice", () =>
  withState(async () => {
    const chat = openChat("stale");
    const stale = owedChild(chat, "stale-child", Date.now() - 30 * DAY_MS);
    const fresh = owedChild(openChat("fresh"), "fresh-child", Date.now() - DAY_MS);
    restore.mockRejectedValue(refusal("grant-revoked"));

    const warnings = await restartRecovery();

    expect(subagentRuns.get(stale.runId)?.delivery?.status).toBe("discarded");
    expect(subagentRuns.get(fresh.runId)?.delivery?.status).toBe("discarded");
    expect(await notices(chat)).toEqual([]);
    expect(
      await notices({ ...chat, sessionKey: fresh.requesterSessionKey, sessionId: "fresh" }),
    ).toHaveLength(1);
    expect(warnings.filter((line) => line.includes("older than 7 days"))).toEqual([
      "Restart completion recovery settled 1 refused results older than 7 days without a chat notice; their results remain in the subagent run records.",
    ]);
  }));

it("keeps a refused child pending when its notice cannot be written, without failing the chat", () =>
  withState(async () => {
    const chat = openChat("notice-failure");
    const child = owedChild(chat, "notice-failure-child", Date.now() - DAY_MS);
    const read = owedChild(chat, "notice-failure-read", Date.now() - DAY_MS);
    recordRequesterHandoff(read);
    recordRequesterDelivery(read, {
      state: "consumed",
      runId: `announce:v1:${read.childSessionKey}:${read.runId}`,
      at: Date.now(),
    });
    saveSubagentRegistryChangesToSqlite(subagentRuns, [read.runId]);
    restore.mockRejectedValue(refusal("grant-revoked"));
    const append = vi
      .spyOn(sessionAccessor, "appendSessionTranscriptReport")
      .mockResolvedValueOnce({
        ok: false,
        error: {
          code: "session-entry-missing",
          agentIdHash: "-",
          expectedSessionIdHash: "-",
          sessionKeyHash: "-",
        },
      });
    try {
      const warnings = await restartRecovery();

      expect(subagentRuns.get(child.runId)?.delivery?.status).toBe("pending");
      expect(subagentRuns.get(read.runId)?.delivery?.status).toBe("delivered");
      expect(warnings).toContainEqual(
        expect.stringContaining("Restart completion refusal settlement failed in"),
      );
      expect(warnings).not.toContainEqual(
        expect.stringContaining(`Restart completion recovery failed for ${chat.sessionKey}:`),
      );
    } finally {
      append.mockRestore();
    }
    await restartRecovery();
    expect(subagentRuns.get(child.runId)?.delivery?.status).toBe("discarded");
    expect(await notices(chat)).toHaveLength(1);
  }));

it("notifies for an old row whose result was captured recently", () =>
  withState(async () => {
    const chat = openChat("recaptured");
    const child = owedChild(
      chat,
      "recaptured-child",
      Date.now() - 30 * DAY_MS,
      Date.now() - DAY_MS,
    );
    restore.mockRejectedValue(refusal("grant-revoked"));

    const warnings = await restartRecovery();

    expect(subagentRuns.get(child.runId)?.delivery?.status).toBe("discarded");
    expect(await notices(chat)).toHaveLength(1);
    expect(warnings.some((line) => line.includes("older than 7 days"))).toBe(false);
  }));

it.for([
  ["role change", () => new OperatorRefusalError("role-denies")],
  ["thrown policy error", () => refusal("policy-check-failed")],
  ["refusal without an ended-access cause", () => new OperatorRefusalError("sign-in-ended")],
  ["unavailable owner", () => new GatewayOperatorAccessUnavailableError()],
  ["database error", () => new Error("database is locked")],
] as const)("keeps a child pending after a %s", ([, failure]) =>
  withState(async () => {
    const chat = openChat("transient");
    const child = owedChild(chat, "transient-child", Date.now() - DAY_MS);
    restore.mockRejectedValue(failure());

    await restartRecovery();
    await restartRecovery();

    expect(attemptsFor(child)).toBe(2);
    expect(subagentRuns.get(child.runId)?.delivery?.status).toBe("pending");
    expect(await notices(chat)).toEqual([]);
  }),
);
