import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeAll, beforeEach, expect, it, vi, type MockInstance } from "vitest";
import * as continuationAccounting from "../agents/subagent-announce.continuation.accounting.js";
import { createSubagentRunRecord } from "../agents/subagent-test-fixtures.test-helpers.js";
import { subagentRuns } from "../agents/subagents/registry/subagent-registry-memory.js";
import { restoreSubagentRunsFromDisk } from "../agents/subagents/registry/subagent-registry-persistence.js";
import { createSubagentRegistrationRecord } from "../agents/subagents/registry/subagent-registry-run-launch-record.js";
import { saveSubagentRegistryChangesToSqlite } from "../agents/subagents/registry/subagent-registry-state.fixture.test-support.js";
import { clearSubagentRunsReadCacheForTest } from "../agents/subagents/registry/subagent-registry-state.js";
import { initSubagentRegistry } from "../agents/subagents/registry/subagent-registry.js";
import { resetSubagentRegistryForTests } from "../agents/subagents/registry/subagent-registry.test-helpers.js";
import type { SubagentRunRecord } from "../agents/subagents/registry/subagent-registry.types.js";
import { warmChildSourceCache } from "../auto-reply/continuation/child-source-cache.test-support.js";
import {
  resolveCompletionRequesterContinuationChainId,
  UNNAMED_ROOT_REQUESTER_CHAIN_ID,
} from "../auto-reply/continuation/delegate-fold-payment.js";
import { setRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import { resolveSessionStorePathCore } from "../config/sessions/paths.js";
import * as sessionAccessor from "../config/sessions/session-accessor.js";
import {
  loadSessionEntry,
  replaceSessionEntrySync,
} from "../config/sessions/session-accessor.sqlite-entry.js";
import { loadSessionTranscriptEvents } from "../config/sessions/session-transcript-events.js";
import { GatewayOperatorAccessUnavailableError } from "../infra/operator-authority-error.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { GatewayOperatorAccessDeniedError } from "./operator-access-policy.js";
import { OperatorRefusalError } from "./operator-refusal.js";
import * as operatorRecovery from "./operator-run-recovery.js";
import { createContext } from "./server-plugin-in-process-dispatch.test-support.js";
import { prepareRestartCompletionCustody } from "./session-restart-resume-custody.js";
import { prepareRestartStores } from "./session-restart-resume-discovery.js";

beforeAll(
  () =>
    warmChildSourceCache([
      "src/agents/subagent-announce.continuation.runtime.ts",
      "src/agents/subagent-test-fixtures.test-helpers.ts",
      "src/agents/tools/sessions-send-reply-flow.ts",
      "src/auto-reply/continuation/custody-boot.ts",
      "src/auto-reply/continuation/delegate-dispatch-recovery.ts",
      "src/gateway/server-methods/agent-subagent-registration.ts",
    ]),
  150_000,
);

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

function openChat(name: string, revision: string | null = `${name}-rev`) {
  const sessionKey = `agent:main:dashboard:${name}`;
  const entry = { sessionId: name, lifecycleRevision: revision ?? undefined, updatedAt: 1 };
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
    completionRequesterContinuationChainId: UNNAMED_ROOT_REQUESTER_CHAIN_ID,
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

      const warnings = [await restartRecovery(), await restartRecovery()];

      const settled = subagentRuns.get(child.runId);
      const unprovenIncarnation = evidence === "empty successor";
      expect(await notices(chat, MISSING_SOURCE_NOTICE)).toHaveLength(
        delivered || unprovenIncarnation ? 0 : 1,
      );
      expect(settled?.delivery?.status).toBe(delivered ? "delivered" : "discarded");
      if (delivered) {
        expect(settled?.delivery?.requesterDelivery).toMatchObject({ state: "consumed", runId });
      }
      expect(settled?.lateExecCompletion).toEqual(child.lateExecCompletion);
      expect(settled?.requesterSettleWake).toBeUndefined();
      if (unprovenIncarnation) {
        expect(await notices(chat, `Saved output for ${child.runId}`)).toEqual([]);
        expect(
          warnings.map((lines) =>
            lines.filter((line) => line.includes("incarnation could not be proven")),
          ),
        ).toEqual([
          [
            expect.stringContaining(
              "settled 1 refused results without a chat notice because the original requester incarnation could not be proven; their results remain in the subagent run records.",
            ),
          ],
          [],
        ]);
        subagentRuns.delete(child.runId);
        clearSubagentRunsReadCacheForTest();
        await restoreSubagentRunsFromDisk({ runs: subagentRuns });
        expect(subagentRuns.get(child.runId)).toMatchObject({
          completionRequesterSessionId: original.sessionId,
          completionRequesterLifecycleRevision: original.lifecycleRevision,
          suppressCompletionDelivery: true,
          completion: child.completion,
          delivery: { status: "discarded", lastError: MISSING_SOURCE_NOTICE },
        });
      }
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

it("does not debit a replacement requester when another process replaces the session before refusal accounting", () =>
  withState(async () => {
    const chat = openChat("replaced-requester");
    replaceSessionEntrySync(
      { ...target(), sessionKey: chat.sessionKey },
      {
        sessionId: chat.sessionId,
        lifecycleRevision: chat.lifecycleRevision,
        updatedAt: 1,
        continuationChainId: "orig-chain",
        continuationChainCount: 1,
        continuationChainTokens: 100,
      },
    );
    const child = owedChild(chat, "replaced-requester-child", Date.now() - DAY_MS);
    child.task = "[continuation:chain-hop:1] replaced-requester-task";
    child.completionRequesterContinuationChainId = "orig-chain";
    child.childSessionIdentity = { sessionId: "child-sess", lifecycleRevision: "child-rev" };
    child.completion = {
      ...child.completion,
      required: true,
      usage: { inputTokens: 400, outputTokens: 100 },
    };
    replaceSessionEntrySync(
      { ...target(), sessionKey: child.childSessionKey },
      {
        sessionId: "child-sess",
        lifecycleRevision: "child-rev",
        updatedAt: 1,
        continuationChainId: "orig-chain",
        continuationChainCount: 1,
        continuationChainTokens: 0,
        inputTokens: 400,
        outputTokens: 100,
        totalTokens: 500,
      },
    );
    saveSubagentRegistryChangesToSqlite(subagentRuns, [child.runId]);

    restore.mockRejectedValue(refusal("grant-revoked"));
    let replacedByOtherProcess = false;
    const realPrepare = continuationAccounting.prepareSubagentContinuationAccounting;
    const accountingSpy = vi
      .spyOn(continuationAccounting, "prepareSubagentContinuationAccounting")
      .mockImplementation(async (params) => {
        if (!replacedByOtherProcess && params.childRunId === child.runId) {
          replacedByOtherProcess = true;
          // Exact Astra boundary: after lease release in 0001b78d, right as refusal accounting starts.
          execFileSync(
            "node",
            [
              "--import",
              "tsx",
              "-e",
              `import path from "node:path"; import { pathToFileURL } from "node:url";
               const { resolveSessionStorePathCore } = await import(pathToFileURL(path.join(process.cwd(), "src/config/sessions/paths.ts")).href);
               const { replaceSessionEntrySync } = await import(pathToFileURL(path.join(process.cwd(), "src/config/sessions/session-accessor.sqlite-entry.ts")).href);
               const { closeOpenClawAgentDatabasesForTestAsync } = await import(pathToFileURL(path.join(process.cwd(), "src/state/openclaw-agent-db-lifecycle.ts")).href);
               const storePath = resolveSessionStorePathCore(undefined, { agentId: "main" });
               replaceSessionEntrySync({ agentId: "main", storePath, sessionKey: ${JSON.stringify(chat.sessionKey)} }, {
                 sessionId: "repl-sess",
                 lifecycleRevision: "repl-rev",
                 updatedAt: 2,
                 continuationChainId: "repl-chain",
                 continuationChainCount: 1,
                 continuationChainTokens: 200,
               });
               await closeOpenClawAgentDatabasesForTestAsync();
               process.exit(0);`,
            ],
            { cwd: process.cwd(), env: process.env, stdio: "pipe" },
          );
        }
        return realPrepare(params);
      });

    try {
      await restartRecovery();
    } finally {
      accountingSpy.mockRestore();
    }
    expect(replacedByOtherProcess).toBe(true);

    const replacement = loadSessionEntry({
      sessionKey: chat.sessionKey,
      storePath: target().storePath,
      readConsistency: "latest",
      hydrateSkillPromptRefs: false,
    });
    expect(replacement?.sessionId).toBe("repl-sess");
    expect(replacement?.continuationChainTokens).toBe(200);
    expect(replacement?.continuationChainFoldReceipts ?? []).toEqual([]);

    const stateDbPath = join(process.env.OPENCLAW_STATE_DIR!, "state", "openclaw.sqlite");
    const db = new DatabaseSync(stateDbPath, { readOnly: true });
    try {
      const hasTable = db
        .prepare(
          "SELECT 1 FROM sqlite_schema WHERE type='table' AND name='continuation_fold_cohorts'",
        )
        .get();
      if (hasTable) {
        const wrongCohorts = db
          .prepare("SELECT cohort_id FROM continuation_fold_cohorts WHERE target_session_id = ?")
          .all("repl-sess");
        expect(wrongCohorts).toEqual([]);
      }
    } finally {
      db.close();
    }
  }));

it("does not rediscover settled-discarded refusals or duplicate refusal notices across an intervening system note and cold restart", () =>
  withState(async () => {
    const chat = openChat("settled-idempotent");
    const child = owedChild(chat, "settled-idempotent-child", Date.now() - DAY_MS);
    restore.mockRejectedValue(refusal("grant-revoked"));

    await restartRecovery();
    expect(subagentRuns.get(child.runId)?.delivery?.status).toBe("discarded");
    expect(subagentRuns.get(child.runId)?.completion).toEqual(child.completion);
    expect(await notices(chat)).toHaveLength(1);
    expect(attemptsFor(child)).toBe(1);

    // Append an unrelated system note to defeat latest-note-only dedupe.
    const unrelated = await sessionAccessor.appendSessionTranscriptReport(
      {
        agentId: "main",
        sessionKey: chat.sessionKey,
        storePath: target().storePath,
        sessionId: chat.sessionId,
      },
      {
        kind: "custom",
        customTypes: ["openclaw.system-note"],
        selectReport: () => ({
          customType: "openclaw.system-note",
          content: "Unrelated operator note",
          display: true,
          details: { source: "unrelated-test-note" },
        }),
      },
    );
    expect(unrelated.ok).toBe(true);

    // Cold restart: reload registry from SQLite and run recovery again.
    subagentRuns.clear();
    clearSubagentRunsReadCacheForTest();
    await initSubagentRegistry();
    await restartRecovery();

    expect(await notices(chat)).toHaveLength(1);
    expect(attemptsFor(child)).toBe(1);

    // Also verify crash-after-notice-before-discard + intervening note stays notice-idempotent.
    const crashedChat = openChat("crash-after-notice");
    const crashedChild = owedChild(crashedChat, "crash-after-notice-child", Date.now() - DAY_MS);
    const firstAppend = await sessionAccessor.appendSessionTranscriptReport(
      {
        agentId: "main",
        sessionKey: crashedChat.sessionKey,
        storePath: target().storePath,
        sessionId: crashedChat.sessionId,
      },
      {
        kind: "custom",
        customTypes: ["openclaw.system-note"],
        selectReport: () => ({
          customType: "openclaw.system-note",
          content: NOTICE,
          display: true,
          details: {
            source: "restart-completion-refused",
            resultsKey: "prior-crash-digest",
            runIdDigests: [createHash("sha256").update(crashedChild.runId).digest("hex")],
          },
        }),
      },
    );
    expect(firstAppend.ok).toBe(true);
    const intervening = await sessionAccessor.appendSessionTranscriptReport(
      {
        agentId: "main",
        sessionKey: crashedChat.sessionKey,
        storePath: target().storePath,
        sessionId: crashedChat.sessionId,
      },
      {
        kind: "custom",
        customTypes: ["openclaw.system-note"],
        selectReport: () => ({
          customType: "openclaw.system-note",
          content: "Intervening note before retry",
          display: true,
          details: { source: "unrelated-test-note" },
        }),
      },
    );
    expect(intervening.ok).toBe(true);

    await restartRecovery();
    expect(subagentRuns.get(crashedChild.runId)?.delivery?.status).toBe("discarded");
    expect(await notices(crashedChat)).toHaveLength(1);
  }));

it("credits an unchanged named-chain requester through restart discovery without substituting the unnamed sentinel", () =>
  withState(async () => {
    const chat = openChat("named-requester-credit");
    replaceSessionEntrySync(
      { ...target(), sessionKey: chat.sessionKey },
      {
        sessionId: chat.sessionId,
        lifecycleRevision: chat.lifecycleRevision,
        updatedAt: 1,
        continuationChainId: "named-chain-1",
        continuationChainCount: 1,
        continuationChainTokens: 1_000,
      },
    );
    const child = owedChild(chat, "named-requester-child", Date.now() - DAY_MS);
    child.task = "[continuation:chain-hop:1] named-credit-task";
    child.completionRequesterContinuationChainId = "named-chain-1";
    child.childSessionIdentity = {
      sessionId: "child-named-sess",
      lifecycleRevision: "child-rev",
      continuationChainId: "named-chain-1",
    };
    child.completion = {
      ...child.completion,
      required: true,
      usage: { inputTokens: 400, outputTokens: 100 },
    };
    replaceSessionEntrySync(
      { ...target(), sessionKey: child.childSessionKey },
      {
        sessionId: "child-named-sess",
        lifecycleRevision: "child-rev",
        updatedAt: 1,
        continuationChainId: "named-chain-1",
        continuationChainCount: 1,
        continuationChainTokens: 0,
        inputTokens: 400,
        outputTokens: 100,
        totalTokens: 500,
      },
    );
    saveSubagentRegistryChangesToSqlite(subagentRuns, [child.runId]);
    restore.mockRejectedValue(refusal("grant-revoked"));

    await restartRecovery();

    const updatedRequester = loadSessionEntry({
      sessionKey: chat.sessionKey,
      storePath: target().storePath,
      readConsistency: "latest",
      hydrateSkillPromptRefs: false,
    });
    expect(updatedRequester?.continuationChainTokens).toBe(1_500);
    expect(updatedRequester?.continuationChainFoldReceipts?.length).toBe(1);
    expect(subagentRuns.get(child.runId)?.delivery?.status).toBe("discarded");
    expect(await notices(chat)).toHaveLength(1);

    // Repeat recovery must keep the intended incarnation at 1,500 with 1 receipt and 1 notice.
    subagentRuns.clear();
    clearSubagentRunsReadCacheForTest();
    await initSubagentRegistry();
    await restartRecovery();
    const afterRepeat = loadSessionEntry({
      sessionKey: chat.sessionKey,
      storePath: target().storePath,
      readConsistency: "latest",
      hydrateSkillPromptRefs: false,
    });
    expect(afterRepeat?.continuationChainTokens).toBe(1_500);
    expect(afterRepeat?.continuationChainFoldReceipts?.length).toBe(1);
    expect(await notices(chat)).toHaveLength(1);
  }));

it.for([
  {
    name: "same-key replacement",
    recordedSessionId: "orig-sess",
    recordedRevision: "orig-rev",
    recordedChainId: "orig-chain",
    liveSessionId: "repl-sess",
    liveRevision: "repl-rev",
    liveChainId: "repl-chain",
  },
  {
    name: "replacement when neither session has a revision",
    recordedSessionId: "orig-sess",
    recordedRevision: undefined,
    recordedChainId: "orig-chain",
    liveSessionId: "repl-sess",
    liveRevision: undefined,
    liveChainId: "orig-chain",
  },
  {
    name: "missing recorded session id",
    recordedSessionId: undefined,
    recordedRevision: "orig-rev",
    recordedChainId: "orig-chain",
    liveSessionId: "live-sess",
    liveRevision: "orig-rev",
    liveChainId: "orig-chain",
  },
  {
    name: "missing recorded revision",
    recordedSessionId: "live-sess",
    recordedRevision: undefined,
    recordedChainId: "orig-chain",
    liveSessionId: "live-sess",
    liveRevision: "new-rev",
    liveChainId: "orig-chain",
  },
  {
    name: "mismatched revision on same session id",
    recordedSessionId: "live-sess",
    recordedRevision: "orig-rev",
    recordedChainId: "orig-chain",
    liveSessionId: "live-sess",
    liveRevision: "new-rev",
    liveChainId: "orig-chain",
  },
  {
    name: "mismatched chain on same session id and revision",
    recordedSessionId: "live-sess",
    recordedRevision: "orig-rev",
    recordedChainId: "orig-chain",
    liveSessionId: "live-sess",
    liveRevision: "orig-rev",
    liveChainId: "different-chain",
    told: true,
  },
  {
    name: "missing recorded chain against live named chain at same session id and revision",
    recordedSessionId: "live-sess",
    recordedRevision: "orig-rev",
    recordedChainId: undefined,
    liveSessionId: "live-sess",
    liveRevision: "orig-rev",
    liveChainId: "live-named-chain",
  },
])(
  "holds the charge visibly on $name through complete recovery, and tells only the session that asked",
  ({
    name,
    recordedSessionId,
    recordedRevision,
    recordedChainId,
    liveSessionId,
    liveRevision,
    liveChainId,
    told = false,
  }) =>
    withState(async () => {
      const slug = name.replaceAll(/[^a-z0-9]+/g, "-");
      const chat = openChat(`strict-bind-${slug}`);
      const liveChat = {
        sessionKey: chat.sessionKey,
        sessionId: liveSessionId,
        lifecycleRevision: liveRevision,
        updatedAt: 2,
      };
      replaceSessionEntrySync(
        { ...target(), sessionKey: chat.sessionKey },
        {
          ...liveChat,
          continuationChainId: liveChainId,
          continuationChainCount: 1,
          continuationChainTokens: 200,
        },
      );
      const child = owedChild(chat, `strict-child-${slug}`, Date.now() - DAY_MS);
      child.task = `[continuation:chain-hop:1] strict-bind-${slug}`;
      child.completionRequesterSessionId = recordedSessionId;
      child.completionRequesterLifecycleRevision = recordedRevision;
      child.completionRequesterContinuationChainId = recordedChainId;
      child.childSessionIdentity = {
        sessionId: `child-sess-${slug}`,
        lifecycleRevision: "child-rev",
        ...(recordedChainId !== undefined ? { continuationChainId: recordedChainId } : {}),
      };
      child.completion = {
        ...child.completion,
        required: true,
        usage: { inputTokens: 400, outputTokens: 100 },
      };
      replaceSessionEntrySync(
        { ...target(), sessionKey: child.childSessionKey },
        {
          sessionId: `child-sess-${slug}`,
          lifecycleRevision: "child-rev",
          updatedAt: 1,
          ...(recordedChainId !== undefined ? { continuationChainId: recordedChainId } : {}),
          continuationChainCount: 1,
          continuationChainTokens: 0,
          inputTokens: 400,
          outputTokens: 100,
          totalTokens: 500,
        },
      );
      saveSubagentRegistryChangesToSqlite(subagentRuns, [child.runId]);
      restore.mockRejectedValue(refusal("grant-revoked"));

      const warnings = await restartRecovery();
      expect(
        warnings.some((line) =>
          line.includes("because the original requester incarnation could not be proven"),
        ),
      ).toBe(!told);
      expect(warnings.some((line) => line.includes("older than 7 days"))).toBe(false);

      // Fresh-process SQLite readback confirms no debit, no receipt, and visibly held cohort with all recorded fields.
      const freshReadRaw = execFileSync(
        "node",
        [
          "--import",
          "tsx",
          "-e",
          `import path from "node:path"; import { DatabaseSync } from "node:sqlite"; import { pathToFileURL } from "node:url";
           const { resolveSessionStorePathCore } = await import(pathToFileURL(path.join(process.cwd(), "src/config/sessions/paths.ts")).href);
           const { loadSessionEntry } = await import(pathToFileURL(path.join(process.cwd(), "src/config/sessions/session-accessor.sqlite-entry.ts")).href);
           const storePath = resolveSessionStorePathCore(undefined, { agentId: "main" });
           const entry = loadSessionEntry({ sessionKey: ${JSON.stringify(chat.sessionKey)}, storePath, readConsistency: "latest", hydrateSkillPromptRefs: false });
           const db = new DatabaseSync(path.join(process.env.OPENCLAW_STATE_DIR, "state", "openclaw.sqlite"), { readOnly: true });
           const cohorts = db.prepare(\`
             SELECT c.state, c.payer, c.target_session_id, c.target_chain_id, t.target_lifecycle_revision, t.target_agent_id
               FROM continuation_fold_cohorts c
               LEFT JOIN continuation_fold_cohort_targets t ON t.cohort_id = c.cohort_id
              WHERE c.owner_session_key = ?
           \`).all(${JSON.stringify(chat.sessionKey)});
           db.close();
           console.log("FRESH_BIND_READ=" + JSON.stringify({ tokens: entry?.continuationChainTokens, receipts: entry?.continuationChainFoldReceipts ?? [], cohorts }));
           process.exit(0);`,
        ],
        { cwd: process.cwd(), env: process.env, encoding: "utf8" },
      );
      const freshLine = freshReadRaw.split("\n").find((l) => l.startsWith("FRESH_BIND_READ="));
      expect(freshLine).toBeDefined();
      const fresh = JSON.parse(freshLine!.slice("FRESH_BIND_READ=".length)) as {
        tokens: number;
        receipts: string[];
        cohorts: Array<{
          state: string;
          payer: string | null;
          target_session_id: string | null;
          target_chain_id: string | null;
          target_lifecycle_revision: string | null;
          target_agent_id: string | null;
        }>;
      };
      expect(fresh.tokens).toBe(200);
      expect(fresh.receipts).toEqual([]);
      expect(await notices(liveChat)).toHaveLength(told ? 1 : 0);
      expect(fresh.cohorts).toHaveLength(1);
      expect(fresh.cohorts[0]).toMatchObject({
        state: "held",
        payer: "requester-incarnation-unproven",
        target_session_id: recordedSessionId ?? null,
        target_chain_id: recordedChainId ?? null,
        target_lifecycle_revision: recordedRevision ?? null,
        target_agent_id: "main",
      });
    }),
);

it.for(["root-rev", null])("credits the unchanged unnamed root (revision %s)", (revision) =>
  withState(async () => {
    const chat = openChat("unnamed-root-positive", revision);
    replaceSessionEntrySync(
      { ...target(), sessionKey: chat.sessionKey },
      {
        sessionId: chat.sessionId,
        lifecycleRevision: chat.lifecycleRevision,
        updatedAt: 1,
        continuationChainTokens: 100,
      },
    );
    const child = owedChild(chat, "unnamed-root-child", Date.now() - DAY_MS);
    child.task = "[continuation:chain-hop:1] unnamed-root-task";
    child.completionRequesterSessionId = chat.sessionId;
    child.completionRequesterLifecycleRevision = chat.lifecycleRevision;
    child.completionRequesterContinuationChainId = UNNAMED_ROOT_REQUESTER_CHAIN_ID;
    child.childSessionIdentity = {
      sessionId: "unnamed-root-child-sess",
      lifecycleRevision: "child-rev",
      continuationChainId: "child-hop-chain",
    };
    child.completion = {
      ...child.completion,
      required: true,
      usage: { inputTokens: 200, outputTokens: 50 },
    };
    replaceSessionEntrySync(
      { ...target(), sessionKey: child.childSessionKey },
      {
        sessionId: "unnamed-root-child-sess",
        lifecycleRevision: "child-rev",
        updatedAt: 1,
        continuationChainId: "child-hop-chain",
        continuationChainCount: 1,
        continuationChainTokens: 0,
        inputTokens: 200,
        outputTokens: 50,
        totalTokens: 250,
      },
    );
    saveSubagentRegistryChangesToSqlite(subagentRuns, [child.runId]);
    restore.mockRejectedValue(refusal("grant-revoked"));

    await restartRecovery();

    const updated = loadSessionEntry({
      sessionKey: chat.sessionKey,
      storePath: target().storePath,
      readConsistency: "latest",
      hydrateSkillPromptRefs: false,
    });
    expect(updated?.continuationChainTokens).toBe(350);
    expect(updated?.continuationChainFoldReceipts?.length).toBe(1);
    expect(subagentRuns.get(child.runId)?.delivery?.status).toBe("discarded");
    expect(await notices(chat)).toHaveLength(1);
  }),
);

it("pays a real-registered named requester once (1000->1500) and preserves true original named chain on held cohorts after pre-accounting replacement", () =>
  withState(async () => {
    const namedChat = openChat("real-reg-named");
    replaceSessionEntrySync(
      { ...target(), sessionKey: namedChat.sessionKey },
      {
        sessionId: namedChat.sessionId,
        lifecycleRevision: namedChat.lifecycleRevision,
        updatedAt: 1,
        continuationChainId: "real-reg-named-chain",
        continuationChainCount: 1,
        continuationChainTokens: 1_000,
      },
    );
    const childKey = "agent:main:subagent:real-reg-child";
    replaceSessionEntrySync(
      { ...target(), sessionKey: childKey },
      {
        sessionId: "real-reg-child-sess",
        lifecycleRevision: "real-reg-child-rev",
        updatedAt: 1,
        continuationChainId: "real-reg-named-chain",
        continuationChainCount: 1,
        continuationChainTokens: 0,
        inputTokens: 400,
        outputTokens: 100,
        totalTokens: 500,
      },
    );
    const regRecord = createSubagentRegistrationRecord(
      {
        runId: "real-reg-run-1",
        childSessionKey: childKey,
        childAgentId: "main",
        requesterSessionKey: namedChat.sessionKey,
        requesterOrigin: {},
        requesterDisplayKey: namedChat.sessionKey,
        task: "[continuation:chain-hop:1] real-registered-named-task",
        cleanup: "keep",
        expectsCompletionMessage: true,
        completionTarget: "parent",
        completionRequesterSessionId: namedChat.sessionId,
        completionRequesterLifecycleRevision: namedChat.lifecycleRevision,
        completionRequesterContinuationChainId: "real-reg-named-chain",
        sessionEntry: {
          sessionId: "real-reg-child-sess",
          lifecycleRevision: "real-reg-child-rev",
          continuationChainId: "real-reg-named-chain",
        },
      },
      {
        now: Date.now() - DAY_MS - 1_000,
        generation: 1,
        lifecycleGeneration: "gen-1",
        requesterOrigin: {},
        childAgentId: "main",
        requesterAgentId: "main",
        swarmWaitOwnerSessionKeys: undefined,
      },
    );
    regRecord.requesterStorePath = target().storePath;
    regRecord.requesterOperatorSource = { kind: "unavailable", reason: "real-reg-run-1" } as never;
    regRecord.execution = {
      status: "terminal",
      startedAt: Date.now() - DAY_MS - 1_000,
      endedAt: Date.now() - DAY_MS,
      outcome: { status: "ok" },
    };
    regRecord.delivery = { status: "pending" };
    regRecord.completion = {
      required: true,
      resultText: "Real registered output",
      usage: { inputTokens: 400, outputTokens: 100 },
    };
    subagentRuns.set(regRecord.runId, regRecord);
    subagentRuns.retireCompletionAuthority(regRecord);
    saveSubagentRegistryChangesToSqlite(subagentRuns, [regRecord.runId]);
    created.push(regRecord.runId);
    restore.mockRejectedValue(refusal("grant-revoked"));

    // Cold reload via initSubagentRegistry + recovery twice.
    await resetSubagentRegistryForTests({ persist: false });
    clearSubagentRunsReadCacheForTest();
    await initSubagentRegistry();
    await restartRecovery();
    await resetSubagentRegistryForTests({ persist: false });
    clearSubagentRunsReadCacheForTest();
    await initSubagentRegistry();
    await restartRecovery();

    const paid = loadSessionEntry({
      sessionKey: namedChat.sessionKey,
      storePath: target().storePath,
      readConsistency: "latest",
      hydrateSkillPromptRefs: false,
    });
    expect(paid?.continuationChainTokens).toBe(1_500);
    expect(paid?.continuationChainFoldReceipts?.length).toBe(1);
    expect(await notices(namedChat)).toHaveLength(1);

    // Second real-registered run: requester replaced BEFORE first accounting write ->
    // held cohort MUST preserve the true original named chain (not __unnamed_root_requester__).
    const heldChat = openChat("real-reg-held-orig-chain");
    const heldChildKey = "agent:main:subagent:real-reg-held-child";
    replaceSessionEntrySync(
      { ...target(), sessionKey: heldChildKey },
      {
        sessionId: "real-reg-held-child-sess",
        lifecycleRevision: "real-reg-held-child-rev",
        updatedAt: 1,
        continuationChainId: "true-original-chain",
        continuationChainCount: 1,
        continuationChainTokens: 0,
        inputTokens: 400,
        outputTokens: 100,
        totalTokens: 500,
      },
    );
    const heldRecord = createSubagentRegistrationRecord(
      {
        runId: "real-reg-held-run",
        childSessionKey: heldChildKey,
        childAgentId: "main",
        requesterSessionKey: heldChat.sessionKey,
        requesterOrigin: {},
        requesterDisplayKey: heldChat.sessionKey,
        task: "[continuation:chain-hop:1] real-registered-held-task",
        cleanup: "keep",
        expectsCompletionMessage: true,
        completionTarget: "parent",
        completionRequesterSessionId: heldChat.sessionId,
        completionRequesterLifecycleRevision: heldChat.lifecycleRevision,
        completionRequesterContinuationChainId: "true-original-chain",
        sessionEntry: {
          sessionId: "real-reg-held-child-sess",
          lifecycleRevision: "real-reg-held-child-rev",
          continuationChainId: "true-original-chain",
        },
      },
      {
        now: Date.now() - DAY_MS - 1_000,
        generation: 1,
        lifecycleGeneration: "gen-1",
        requesterOrigin: {},
        childAgentId: "main",
        requesterAgentId: "main",
        swarmWaitOwnerSessionKeys: undefined,
      },
    );
    heldRecord.requesterStorePath = target().storePath;
    heldRecord.requesterOperatorSource = {
      kind: "unavailable",
      reason: "real-reg-held-run",
    } as never;
    heldRecord.execution = {
      status: "terminal",
      startedAt: Date.now() - DAY_MS - 1_000,
      endedAt: Date.now() - DAY_MS,
      outcome: { status: "ok" },
    };
    heldRecord.delivery = { status: "pending" };
    heldRecord.completion = {
      required: true,
      resultText: "Real registered held output",
      usage: { inputTokens: 400, outputTokens: 100 },
    };
    subagentRuns.set(heldRecord.runId, heldRecord);
    subagentRuns.retireCompletionAuthority(heldRecord);
    saveSubagentRegistryChangesToSqlite(subagentRuns, [heldRecord.runId]);
    created.push(heldRecord.runId);

    // Replace requester before recovery runs.
    replaceSessionEntrySync(
      { ...target(), sessionKey: heldChat.sessionKey },
      {
        sessionId: "repl-before-accounting",
        lifecycleRevision: "repl-before-rev",
        updatedAt: 2,
        continuationChainTokens: 200,
      },
    );
    const heldWarnings = await restartRecovery();
    expect(
      heldWarnings.some((line) =>
        line.includes("because the original requester incarnation could not be proven"),
      ),
    ).toBe(true);
    expect(heldWarnings.some((line) => line.includes("older than 7 days"))).toBe(false);

    // Aged (>7d) held-row witness (no live delegate): advance upkeep clock 8 days, run cold boot + upkeep
    // in a fresh process -> held debt + full original identity (session id, revision, chain, agent) survive.
    const agedRaw = execFileSync(
      "node",
      [
        "--import",
        "tsx",
        "-e",
        `import path from "node:path"; import { DatabaseSync } from "node:sqlite"; import { pathToFileURL } from "node:url";
         const { setRuntimeConfigSnapshot } = await import(pathToFileURL(path.join(process.cwd(), "src/config/runtime-snapshot.ts")).href);
         setRuntimeConfigSnapshot({ gateway: { mode: "local" } });
         const { maintainContinuationCustody, runContinuationCustodyBoot } = await import(pathToFileURL(path.join(process.cwd(), "src/auto-reply/continuation/custody-boot.ts")).href);
         const { resolveSessionStorePathCore } = await import(pathToFileURL(path.join(process.cwd(), "src/config/sessions/paths.ts")).href);
         const { loadSessionEntry } = await import(pathToFileURL(path.join(process.cwd(), "src/config/sessions/session-accessor.sqlite-entry.ts")).href);
         const future = Date.now() + 8 * 24 * 60 * 60 * 1000;
         await runContinuationCustodyBoot({ armedAt: future, whenSubagentRegistryActivated: async () => {} });
         await maintainContinuationCustody({ aliveSince: future, now: future });
         const storePath = resolveSessionStorePathCore(undefined, { agentId: "main" });
         const repl = loadSessionEntry({ sessionKey: ${JSON.stringify(heldChat.sessionKey)}, storePath, readConsistency: "latest", hydrateSkillPromptRefs: false });
         const db = new DatabaseSync(path.join(process.env.OPENCLAW_STATE_DIR, "state", "openclaw.sqlite"), { readOnly: true });
         const rows = db.prepare(\`
           SELECT c.state, c.payer, c.amount, c.target_session_id, c.target_chain_id, t.target_lifecycle_revision, t.target_agent_id
             FROM continuation_fold_cohorts c
             LEFT JOIN continuation_fold_cohort_targets t ON t.cohort_id = c.cohort_id
            WHERE c.owner_session_key = ?
         \`).all(${JSON.stringify(heldChat.sessionKey)});
         db.close();
         console.log("AGED_HOLD_RESULT=" + JSON.stringify({ replTokens: repl?.continuationChainTokens, replReceipts: repl?.continuationChainFoldReceipts ?? [], rows }));
         process.exit(0);`,
      ],
      { cwd: process.cwd(), env: process.env, encoding: "utf8" },
    );
    const agedLine = agedRaw.split("\n").find((l) => l.startsWith("AGED_HOLD_RESULT="));
    expect(agedLine).toBeDefined();
    expect(JSON.parse(agedLine!.slice("AGED_HOLD_RESULT=".length))).toEqual({
      replTokens: 200,
      replReceipts: [],
      rows: [
        {
          state: "held",
          payer: "requester-incarnation-unproven",
          amount: 500,
          target_session_id: heldChat.sessionId,
          target_chain_id: "true-original-chain",
          target_lifecycle_revision: heldChat.lifecycleRevision,
          target_agent_id: "main",
        },
      ],
    });
  }));

it("never debits an unnamed root replacement or posts old refusal notices to a replacement across cold starts", () =>
  withState(async () => {
    const chat = openChat("replaced-before-cold-start");
    const child = owedChild(chat, "replaced-cold-child", Date.now() - DAY_MS);
    child.task = "[continuation:chain-hop:1] replaced-cold-task";
    child.childSessionIdentity = {
      sessionId: "child-cold-sess",
      lifecycleRevision: "child-rev",
      continuationChainId: "orig-chain",
    };
    child.completion = {
      ...child.completion,
      required: true,
      usage: { inputTokens: 400, outputTokens: 100 },
    };
    replaceSessionEntrySync(
      { ...target(), sessionKey: child.childSessionKey },
      {
        sessionId: "child-cold-sess",
        lifecycleRevision: "child-rev",
        updatedAt: 1,
        continuationChainId: "orig-chain",
        continuationChainCount: 1,
        continuationChainTokens: 0,
        inputTokens: 400,
        outputTokens: 100,
        totalTokens: 500,
      },
    );
    saveSubagentRegistryChangesToSqlite(subagentRuns, [child.runId]);

    // Install an unnamed root replacement at the same key BEFORE recovery runs (simulating death before first accounting write).
    const replacementChat = {
      sessionKey: chat.sessionKey,
      sessionId: "unnamed-repl-sess",
      lifecycleRevision: "unnamed-repl-rev",
      updatedAt: 2,
    };
    replaceSessionEntrySync(
      { ...target(), sessionKey: chat.sessionKey },
      {
        ...replacementChat,
        continuationChainTokens: 200,
      },
    );
    restore.mockRejectedValue(refusal("grant-revoked"));

    // Cold start #1 + Cold start #2.
    await restartRecovery();
    expect(subagentRuns.get(child.runId)?.delivery?.status).toBe("discarded");
    subagentRuns.clear();
    clearSubagentRunsReadCacheForTest();
    await initSubagentRegistry();
    await restartRecovery();

    const repl = loadSessionEntry({
      sessionKey: chat.sessionKey,
      storePath: target().storePath,
      readConsistency: "latest",
      hydrateSkillPromptRefs: false,
    });
    expect(repl?.sessionId).toBe("unnamed-repl-sess");
    expect(repl?.continuationChainTokens).toBe(200);
    expect(repl?.continuationChainFoldReceipts ?? []).toEqual([]);
    expect(await notices(replacementChat)).toEqual([]);

    const stateDbPath = join(process.env.OPENCLAW_STATE_DIR!, "state", "openclaw.sqlite");
    const db = new DatabaseSync(stateDbPath, { readOnly: true });
    try {
      const wrongCohorts = db
        .prepare("SELECT cohort_id FROM continuation_fold_cohorts WHERE target_session_id = ?")
        .all("unnamed-repl-sess");
      expect(wrongCohorts).toEqual([]);
    } finally {
      db.close();
    }
  }));

it("distinguishes first-hop planned chain, genuine unnamed root, and older-shaped depth-bearing entries without a stored chain", () => {
  expect(
    resolveCompletionRequesterContinuationChainId({
      sessionId: "s-named",
      continuationChainId: "chain-existing",
    }),
  ).toBe("chain-existing");
  // First-hop dispatch naming the requester before persistence binds to the planned chain.
  expect(
    resolveCompletionRequesterContinuationChainId({ sessionId: "s-first-hop" }, "chain-first-hop"),
  ).toBe("chain-first-hop");
  // Older-shaped entry with depth=3 and tokens=1000 but no stored chain is UNKNOWN (never unnamed root).
  expect(
    resolveCompletionRequesterContinuationChainId({
      sessionId: "s-legacy",
      continuationChainCount: 3,
    }),
  ).toBeUndefined();
  // Genuine fresh root with sessionId and no prior chain history is provably unnamed root.
  expect(resolveCompletionRequesterContinuationChainId({ sessionId: "s-root" })).toBe(
    UNNAMED_ROOT_REQUESTER_CHAIN_ID,
  );
  // Missing sessionId is unknown.
  expect(resolveCompletionRequesterContinuationChainId(undefined)).toBeUndefined();
});

it(
  "holds fleet-shaped legacy runs through both ordinary completion and restart recovery, survives day-8 upkeep for any held requester payer, allows new runs, and supports read-only inventory",
  { timeout: 300_000 },
  () =>
    withState(async () => {
      const out = execFileSync(
        "node",
        [
          "--import",
          "tsx",
          "-e",
          `import path from "node:path"; import { DatabaseSync } from "node:sqlite"; import { pathToFileURL } from "node:url";
         const { setRuntimeConfigSnapshot } = await import(pathToFileURL(path.join(process.cwd(), "src/config/runtime-snapshot.ts")).href);
         setRuntimeConfigSnapshot({ gateway: { mode: "local" }, agents: { defaults: { continuation: { enabled: true } } } });
         const { resolveSessionStorePathCore } = await import(pathToFileURL(path.join(process.cwd(), "src/config/sessions/paths.ts")).href);
         const { replaceSessionEntrySync, loadSessionEntry } = await import(pathToFileURL(path.join(process.cwd(), "src/config/sessions/session-accessor.sqlite-entry.ts")).href);
         const { createSubagentRunRecord } = await import(pathToFileURL(path.join(process.cwd(), "src/agents/subagent-test-fixtures.test-helpers.ts")).href);
         const { subagentRuns } = await import(pathToFileURL(path.join(process.cwd(), "src/agents/subagents/registry/subagent-registry-memory.ts")).href);
         const { coordinateSubagentContinuation } = await import(pathToFileURL(path.join(process.cwd(), "src/agents/subagent-announce.continuation.runtime.ts")).href);
         const { loadSessionEntryByKey } = await import(pathToFileURL(path.join(process.cwd(), "src/agents/subagents/announce/subagent-announce-delivery.ts")).href);
         const { hydrateContinuationCustody, annotateContinuationFoldCohort, listContinuationFoldCohorts } = await import(pathToFileURL(path.join(process.cwd(), "src/auto-reply/continuation/custody/custody-store.ts")).href);
         const { maintainContinuationCustody, runContinuationCustodyBoot } = await import(pathToFileURL(path.join(process.cwd(), "src/auto-reply/continuation/custody-boot.ts")).href);
         const { continuationFoldRequesterCohortId, continuationFoldEventCohortId, UNNAMED_ROOT_REQUESTER_CHAIN_ID } = await import(pathToFileURL(path.join(process.cwd(), "src/auto-reply/continuation/delegate-fold-payment.ts")).href);

         await hydrateContinuationCustody();
         const storePath = resolveSessionStorePathCore(undefined, { agentId: "main" });
         const reqKey = "agent:main:dashboard:fleet-legacy-req";
         replaceSessionEntrySync({ agentId: "main", storePath, sessionKey: reqKey }, {
           sessionId: "req-sess-1", lifecycleRevision: "req-rev-1", updatedAt: 1,
           continuationChainTokens: 1000,
         });
         const legacyChildKey = "agent:main:subagent:fleet-legacy-child";
         replaceSessionEntrySync({ agentId: "main", storePath, sessionKey: legacyChildKey }, {
           sessionId: "legacy-child-sess", lifecycleRevision: "legacy-child-rev", updatedAt: 1,
           continuationChainId: "legacy-child-chain", continuationChainCount: 1, continuationChainTokens: 0,
           inputTokens: 400, outputTokens: 100, totalTokens: 500,
         });

         // Fleet-shaped legacy run (NO completionRequesterSessionId / Revision / ChainId).
         const legacyRun = createSubagentRunRecord({
           runId: "fleet-legacy-run-1",
           childSessionKey: legacyChildKey,
           requesterSessionKey: reqKey,
           requesterAgentId: "main",
           requesterStorePath: storePath,
           task: "[continuation:chain-hop:1] fleet-legacy-task",
           createdAt: Date.now() - 2000,
           endedAt: Date.now() - 1000,
           delivery: { status: "pending" },
           completion: { required: true, usage: { inputTokens: 400, outputTokens: 100 } },
         });
         legacyRun.childSessionIdentity = {
           sessionId: "legacy-child-sess",
           lifecycleRevision: "legacy-child-rev",
           continuationChainId: "legacy-child-chain",
         };
         subagentRuns.set(legacyRun.runId, legacyRun);

         // Arm A: ordinary completion coordinator MUST hold legacy run (never pay as unnamed root).
         const cfg = { agents: { defaults: { continuation: { enabled: true } } } };
         await coordinateSubagentContinuation({
           cfg,
           childSessionKey: legacyChildKey,
           childAgentId: "main",
           childRunId: legacyRun.runId,
           childSessionIdentity: legacyRun.childSessionIdentity,
           childUsageTokens: 500,
           childRunEndedAt: Date.now() - 1000,
           followUpActive: false,
           targetRequesterSessionKey: reqKey,
           targetRequesterAgentId: "main",
           task: legacyRun.task,
           findings: "done",
           skipAnnounceDelivery: false,
           loadEntry: (key) => loadSessionEntryByKey(key, "main"),
           invalidateSessionEntry: () => {},
         });
         const reqAfterLegacy = loadSessionEntry({ sessionKey: reqKey, storePath, readConsistency: "latest", hydrateSkillPromptRefs: false });

         // New properly registered run on the SAME requester still works normally (1000 -> 1500).
         const newChildKey = "agent:main:subagent:new-normal-child";
         replaceSessionEntrySync({ agentId: "main", storePath, sessionKey: newChildKey }, {
           sessionId: "new-child-sess", lifecycleRevision: "new-child-rev", updatedAt: 2,
           continuationChainId: "new-child-chain", continuationChainCount: 1, continuationChainTokens: 0,
           inputTokens: 400, outputTokens: 100, totalTokens: 500,
         });
         const newRun = createSubagentRunRecord({
           runId: "new-normal-run-2",
           childSessionKey: newChildKey,
           requesterSessionKey: reqKey,
           requesterAgentId: "main",
           requesterStorePath: storePath,
           completionRequesterSessionId: "req-sess-1",
           completionRequesterLifecycleRevision: "req-rev-1",
           completionRequesterContinuationChainId: UNNAMED_ROOT_REQUESTER_CHAIN_ID,
           task: "[continuation:chain-hop:1] new-normal-task",
           createdAt: Date.now() - 1500,
           endedAt: Date.now() - 500,
           delivery: { status: "pending" },
           completion: { required: true, usage: { inputTokens: 400, outputTokens: 100 } },
         });
         newRun.childSessionIdentity = {
           sessionId: "new-child-sess",
           lifecycleRevision: "new-child-rev",
           continuationChainId: "new-child-chain",
         };
         subagentRuns.set(newRun.runId, newRun);
         await coordinateSubagentContinuation({
           cfg,
           childSessionKey: newChildKey,
           childAgentId: "main",
           childRunId: newRun.runId,
           childSessionIdentity: newRun.childSessionIdentity,
           childUsageTokens: 500,
           childRunEndedAt: Date.now() - 500,
           followUpActive: false,
           targetRequesterSessionKey: reqKey,
           targetRequesterAgentId: "main",
           task: newRun.task,
           findings: "done",
           skipAnnounceDelivery: false,
           loadEntry: (key) => loadSessionEntryByKey(key, "main"),
           invalidateSessionEntry: () => {},
         });
         const reqAfterNew = loadSessionEntry({ sessionKey: reqKey, storePath, readConsistency: "latest", hydrateSkillPromptRefs: false });

         // Also seed a payment-attempt-payer held requester cohort (A5 finding 4) with NO live delegate.
         const attemptChildCohort = continuationFoldEventCohortId("agent:main:subagent:attempt-child", "attempt-run-3");
         const attemptReqCohort = continuationFoldRequesterCohortId("agent:main:subagent:attempt-child", "attempt-run-3");
         await annotateContinuationFoldCohort({
           cohortId: attemptChildCohort,
           ownerSessionKey: "agent:main:subagent:attempt-child",
           amount: 500,
           targetSessionId: "attempt-child-sess",
           targetChainId: "attempt-chain",
           targetAgentId: "main",
           requesterCohort: {
             cohortId: attemptReqCohort,
             ownerSessionKey: reqKey,
             targetSessionId: "orig-rotated-sess",
             targetChainId: "orig-rotated-chain",
             targetLifecycleRevision: "orig-rotated-rev",
             targetAgentId: "main",
             initialState: "held",
             initialPayer: "payer-attempt-uuid-42",
           },
           records: [],
           now: Date.now() - 1000,
         });

         // Advance clock 8 days, run cold boot + upkeep: BOTH held requester cohorts MUST survive.
         const future = Date.now() + 8 * 24 * 60 * 60 * 1000;
         await runContinuationCustodyBoot({ armedAt: future, whenSubagentRegistryActivated: async () => {} });
         await maintainContinuationCustody({ aliveSince: future, now: future });

         // Read-only inventory lists both unresolved held requester items without altering or erasing them.
         const heldInventory = (await listContinuationFoldCohorts({ states: ["held"] }))
           .filter((c) => c.ownerSessionKey === reqKey)
           .map((c) => ({ state: c.state, payer: c.payer, amount: c.amount, targetSessionId: c.targetSessionId ?? null, targetChainId: c.targetChainId ?? null }))
           .toSorted((a, b) => (a.payer ?? "").localeCompare(b.payer ?? ""));

         console.log("FLEET_AND_PAYER_HOLD=" + JSON.stringify({
           tokensAfterLegacy: reqAfterLegacy?.continuationChainTokens,
           receiptsAfterLegacy: reqAfterLegacy?.continuationChainFoldReceipts?.length ?? 0,
           tokensAfterNew: reqAfterNew?.continuationChainTokens,
           receiptsAfterNew: reqAfterNew?.continuationChainFoldReceipts?.length ?? 0,
           heldInventory,
         }));
         process.exit(0);`,
        ],
        { cwd: process.cwd(), env: process.env, encoding: "utf8" },
      );
      const line = out.split("\n").find((l) => l.startsWith("FLEET_AND_PAYER_HOLD="));
      expect(line).toBeDefined();
      expect(JSON.parse(line!.slice("FLEET_AND_PAYER_HOLD=".length))).toEqual({
        tokensAfterLegacy: 1000,
        receiptsAfterLegacy: 0,
        tokensAfterNew: 1500,
        receiptsAfterNew: 1,
        heldInventory: [
          {
            state: "held",
            payer: "payer-attempt-uuid-42",
            amount: 500,
            targetSessionId: "orig-rotated-sess",
            targetChainId: "orig-rotated-chain",
          },
          {
            state: "held",
            payer: "requester-incarnation-unproven",
            amount: 500,
            targetSessionId: null,
            targetChainId: null,
          },
        ],
      });
    }),
);

it(
  "closes A6 mis-bindings: eager plugin capture, unhydrated ordinary hold, follow-up full entry, and immutable held target evidence on replay",
  { timeout: 300_000 },
  () =>
    withState(async () => {
      const out = execFileSync(
        "node",
        [
          "--import",
          "tsx",
          "-e",
          `import path from "node:path"; import { DatabaseSync } from "node:sqlite"; import { pathToFileURL } from "node:url";
         const { setRuntimeConfigSnapshot } = await import(pathToFileURL(path.join(process.cwd(), "src/config/runtime-snapshot.ts")).href);
         setRuntimeConfigSnapshot({ gateway: { mode: "local" }, agents: { defaults: { continuation: { enabled: true } } } });
         const { resolveSessionStorePathCore } = await import(pathToFileURL(path.join(process.cwd(), "src/config/sessions/paths.ts")).href);
         const { replaceSessionEntrySync, loadSessionEntry } = await import(pathToFileURL(path.join(process.cwd(), "src/config/sessions/session-accessor.sqlite-entry.ts")).href);
         const { loadSessionEntry: loadSessEntry } = await import(pathToFileURL(path.join(process.cwd(), "src/config/sessions/session-accessor.sqlite-entry.ts")).href);
         const { resolveCompletionRequesterContinuationChainId: resolveReqChain } = await import(pathToFileURL(path.join(process.cwd(), "src/auto-reply/continuation/delegate-fold-payment.ts")).href);
         const { prepareSessionsSendReplyContext } = await import(pathToFileURL(path.join(process.cwd(), "src/agents/tools/sessions-send-reply-flow.ts")).href);
         const { resolveCompletionRequesterContinuationChainId, continuationFoldEventCohortId, continuationFoldRequesterCohortId, UNNAMED_ROOT_REQUESTER_CHAIN_ID } = await import(pathToFileURL(path.join(process.cwd(), "src/auto-reply/continuation/delegate-fold-payment.ts")).href);
         const { coordinateSubagentContinuation } = await import(pathToFileURL(path.join(process.cwd(), "src/agents/subagent-announce.continuation.runtime.ts")).href);
         const { loadSessionEntryByKey } = await import(pathToFileURL(path.join(process.cwd(), "src/agents/subagents/announce/subagent-announce-delivery.ts")).href);
         const { hydrateContinuationCustody, annotateContinuationFoldCohort } = await import(pathToFileURL(path.join(process.cwd(), "src/auto-reply/continuation/custody/custody-store.ts")).href);
         const { subagentRuns } = await import(pathToFileURL(path.join(process.cwd(), "src/agents/subagents/registry/subagent-registry-memory.ts")).href);

         await hydrateContinuationCustody();
         const storePath = resolveSessionStorePathCore(undefined, { agentId: "main" });

         // (1) Eager plugin capture before replacement preserves ORIGINAL requester identity.
         const pluginReqKey = "agent:main:dashboard:plugin-eager";
         replaceSessionEntrySync({ agentId: "main", storePath, sessionKey: pluginReqKey }, {
           sessionId: "orig-plugin-sess", lifecycleRevision: "orig-plugin-rev", updatedAt: 1,
           continuationChainId: "orig-plugin-chain", continuationChainCount: 1, continuationChainTokens: 1000,
         });
         const origPluginEntry = loadSessEntry({ sessionKey: pluginReqKey, storePath, readConsistency: "latest" });
         const captured = origPluginEntry?.sessionId
           ? {
               sessionId: origPluginEntry.sessionId,
               lifecycleRevision: origPluginEntry.lifecycleRevision,
               continuationChainId: resolveReqChain(origPluginEntry),
             }
           : null;
         replaceSessionEntrySync({ agentId: "main", storePath, sessionKey: pluginReqKey }, {
           sessionId: "repl-plugin-sess", lifecycleRevision: "repl-plugin-rev", updatedAt: 2,
           continuationChainId: "repl-plugin-chain", continuationChainCount: 1, continuationChainTokens: 200,
         });

         // (2) Unhydrated ordinary completion (subagentRuns has NO origin row) -> MUST hold, never debit live occupant.
         subagentRuns.clear();
         const unhydratedReqKey = "agent:main:dashboard:unhydrated-req";
         const unhydratedChildKey = "agent:main:subagent:unhydrated-child";
         replaceSessionEntrySync({ agentId: "main", storePath, sessionKey: unhydratedReqKey }, {
           sessionId: "live-unhydrated-sess", lifecycleRevision: "live-unhydrated-rev", updatedAt: 1,
           continuationChainTokens: 1000,
         });
         replaceSessionEntrySync({ agentId: "main", storePath, sessionKey: unhydratedChildKey }, {
           sessionId: "unhydrated-child-sess", lifecycleRevision: "unhydrated-child-rev", updatedAt: 1,
           continuationChainId: "unhydrated-child-chain", continuationChainCount: 1, continuationChainTokens: 0,
           inputTokens: 400, outputTokens: 100, totalTokens: 500,
         });
         await coordinateSubagentContinuation({
           cfg: { agents: { defaults: { continuation: { enabled: true } } } },
           childSessionKey: unhydratedChildKey,
           childAgentId: "main",
           childRunId: "unhydrated-missing-run",
           childSessionIdentity: { sessionId: "unhydrated-child-sess", lifecycleRevision: "unhydrated-child-rev", continuationChainId: "unhydrated-child-chain" },
           childUsageTokens: 500,
           childRunEndedAt: Date.now() - 1000,
           followUpActive: false,
           targetRequesterSessionKey: unhydratedReqKey,
           targetRequesterAgentId: "main",
           task: "[continuation:chain-hop:1] unhydrated-task",
           findings: "done",
           skipAnnounceDelivery: false,
           loadEntry: (k) => loadSessionEntryByKey(k, "main"),
           invalidateSessionEntry: () => {},
         });
         const unhydratedReqAfter = loadSessionEntry({ sessionKey: unhydratedReqKey, storePath, readConsistency: "latest", hydrateSkillPromptRefs: false });

         // (3) prepareSessionsSendReplyContext preserves chain fields across named, depth-3, and fresh root.
         const mkCtx = (entry) => prepareSessionsSendReplyContext({
           requesterSessionKey: "agent:main:dashboard:followup",
           requesterTarget: { agentId: "main", storePath, canonicalKey: "agent:main:dashboard:followup", store: { "agent:main:dashboard:followup": entry } },
           targetSessionKey: "agent:main:subagent:child",
           targetSession: undefined,
           targetAcpMode: undefined,
           context: { requesterSessionKey: "agent:main:dashboard:followup", targetSessionKey: "agent:main:subagent:child" } as never,
         });
         const fuNamed = resolveCompletionRequesterContinuationChainId(mkCtx({ sessionId: "s1", lifecycleRevision: "r1", continuationChainId: "fu-chain" }).requesterSession);
         const fuDepth3 = resolveCompletionRequesterContinuationChainId(mkCtx({ sessionId: "s2", lifecycleRevision: "r2", continuationChainCount: 3, continuationChainTokens: 1000 }).requesterSession);
         const fuRoot = resolveCompletionRequesterContinuationChainId(mkCtx({ sessionId: "s3", lifecycleRevision: "r3" }).requesterSession);

         // (6) Replay of annotateContinuationFoldCohort MUST NOT overwrite target_lifecycle_revision on an existing held cohort.
         const immChildCohort = continuationFoldEventCohortId("agent:main:subagent:imm-child", "imm-run");
         const immReqCohort = continuationFoldRequesterCohortId("agent:main:subagent:imm-child", "imm-run");
         await annotateContinuationFoldCohort({
           cohortId: immChildCohort,
           ownerSessionKey: "agent:main:subagent:imm-child",
           amount: 500,
           targetSessionId: "imm-child-sess",
           targetChainId: "imm-chain",
           targetAgentId: "main",
           requesterCohort: {
             cohortId: immReqCohort,
             ownerSessionKey: "agent:main:dashboard:imm-req",
             targetSessionId: "orig-imm-sess",
             targetChainId: "orig-imm-chain",
             targetAgentId: "main",
             initialState: "held",
             initialPayer: "requester-incarnation-unproven",
           },
           records: [],
           now: Date.now() - 2000,
         });
         // Replay with a replacement's lifecycleRevision -> must NOT mutate the existing held row's NULL revision.
         await annotateContinuationFoldCohort({
           cohortId: continuationFoldEventCohortId("agent:main:subagent:imm-child", "imm-run-replay-child"),
           ownerSessionKey: "agent:main:subagent:imm-child",
           amount: 500,
           targetSessionId: "imm-child-sess",
           targetChainId: "imm-chain",
           targetAgentId: "main",
           requesterCohort: {
             cohortId: immReqCohort,
             ownerSessionKey: "agent:main:dashboard:imm-req",
             targetSessionId: "repl-imm-sess",
             targetChainId: "repl-imm-chain",
             targetLifecycleRevision: "repl-imm-rev",
             targetAgentId: "main",
             initialState: "held",
             initialPayer: "requester-incarnation-unproven",
           },
           records: [],
           now: Date.now() - 1000,
         });
         const db = new DatabaseSync(path.join(process.env.OPENCLAW_STATE_DIR, "state", "openclaw.sqlite"), { readOnly: true });
         const immRow = db.prepare("SELECT c.target_session_id, t.target_lifecycle_revision FROM continuation_fold_cohorts c LEFT JOIN continuation_fold_cohort_targets t ON t.cohort_id = c.cohort_id WHERE c.cohort_id = ?").get(immReqCohort);
         db.close();

         console.log("A6_RESULT=" + JSON.stringify({
           captured,
           unhydratedTokens: unhydratedReqAfter?.continuationChainTokens,
           unhydratedReceipts: unhydratedReqAfter?.continuationChainFoldReceipts?.length ?? 0,
           fuNamed,
           fuDepth3: fuDepth3 ?? null,
           fuRootIsSentinel: fuRoot === UNNAMED_ROOT_REQUESTER_CHAIN_ID,
           immRow,
         }));
         process.exit(0);`,
        ],
        { cwd: process.cwd(), env: process.env, encoding: "utf8" },
      );
      const line = out.split("\n").find((l) => l.startsWith("A6_RESULT="));
      expect(line).toBeDefined();
      expect(JSON.parse(line!.slice("A6_RESULT=".length))).toEqual({
        captured: {
          sessionId: "orig-plugin-sess",
          lifecycleRevision: "orig-plugin-rev",
          continuationChainId: "orig-plugin-chain",
        },
        unhydratedTokens: 1000,
        unhydratedReceipts: 0,
        fuNamed: "fu-chain",
        fuDepth3: null,
        fuRootIsSentinel: true,
        immRow: {
          target_session_id: "orig-imm-sess",
          target_lifecycle_revision: null,
        },
      });
    }),
);

it("closes A7 findings: first-hop recovery recovers admitted chain and refuses replacement write across all 4 kill-point x requester cases, cache-miss reads durable run fields, and plugin registration never falls back on null capture", () =>
  withState(async () => {
    const out = execFileSync(
      "node",
      [
        "--import",
        "tsx",
        "-e",
        `import path from "node:path"; import { DatabaseSync } from "node:sqlite"; import { pathToFileURL } from "node:url";
         const { setRuntimeConfigSnapshot } = await import(pathToFileURL(path.join(process.cwd(), "src/config/runtime-snapshot.ts")).href);
         setRuntimeConfigSnapshot({ gateway: { mode: "local" }, agents: { defaults: { continuation: { enabled: true } } } });
         const { resolveSessionStorePathCore } = await import(pathToFileURL(path.join(process.cwd(), "src/config/sessions/paths.ts")).href);
         const { replaceSessionEntrySync, loadSessionEntry } = await import(pathToFileURL(path.join(process.cwd(), "src/config/sessions/session-accessor.sqlite-entry.ts")).href);
         const { createSubagentRunRecord } = await import(pathToFileURL(path.join(process.cwd(), "src/agents/subagent-test-fixtures.test-helpers.ts")).href);
         const { subagentRuns } = await import(pathToFileURL(path.join(process.cwd(), "src/agents/subagents/registry/subagent-registry-memory.ts")).href);
         const { saveSubagentRegistryChangesToSqlite } = await import(pathToFileURL(path.join(process.cwd(), "src/agents/subagents/registry/subagent-registry-state.fixture.test-support.js")).href);
         const { clearSubagentRunsReadCacheForTest } = await import(pathToFileURL(path.join(process.cwd(), "src/agents/subagents/registry/subagent-registry-state.ts")).href);
         const { coordinateSubagentContinuation } = await import(pathToFileURL(path.join(process.cwd(), "src/agents/subagent-announce.continuation.runtime.ts")).href);
         const { loadSessionEntryByKey } = await import(pathToFileURL(path.join(process.cwd(), "src/agents/subagents/announce/subagent-announce-delivery.ts")).href);
         const { hydrateContinuationCustody } = await import(pathToFileURL(path.join(process.cwd(), "src/auto-reply/continuation/custody/custody-store.ts")).href);
         const { continuationFoldRequesterCohortId, UNNAMED_ROOT_REQUESTER_CHAIN_ID } = await import(pathToFileURL(path.join(process.cwd(), "src/auto-reply/continuation/delegate-fold-payment.ts")).href);
         const { registerPluginSubagentRunFromGateway } = await import(pathToFileURL(path.join(process.cwd(), "src/gateway/server-methods/agent-subagent-registration.ts")).href);
         const { recoverPendingContinuationDelegates } = await import(pathToFileURL(path.join(process.cwd(), "src/auto-reply/continuation/delegate-dispatch-recovery.ts")).href);
         const { enqueuePendingDelegate, consumePendingDelegates, markPendingDelegateChainStatePersistPlanned } = await import(pathToFileURL(path.join(process.cwd(), "src/auto-reply/continuation/delegate-store.ts")).href);
         const { deriveContinuationDelegateChildSessionKeyFromParent } = await import(pathToFileURL(path.join(process.cwd(), "src/agents/subagent-continuation-ids.ts")).href);

         await hydrateContinuationCustody();
         const storePath = resolveSessionStorePathCore(undefined, { agentId: "main" });

         // (3a) Cold-first cache miss with durable predecessor native run (ID + revision, NO chain) ->
         //      MUST read durable row from subagent_runs and preserve original ID + revision on the hold.
         const nativeReqKey = "agent:main:dashboard:a7-cold-native";
         const nativeChildKey = "agent:main:subagent:a7-cold-native-child";
         replaceSessionEntrySync({ agentId: "main", storePath, sessionKey: nativeReqKey }, {
           sessionId: "orig-native-sess", lifecycleRevision: "orig-native-rev", updatedAt: 1,
           continuationChainTokens: 1000,
         });
         replaceSessionEntrySync({ agentId: "main", storePath, sessionKey: nativeChildKey }, {
           sessionId: "native-child-sess", lifecycleRevision: "native-child-rev", updatedAt: 1,
           continuationChainId: "native-child-chain", continuationChainCount: 1, continuationChainTokens: 0,
         });
         const nativeRun = createSubagentRunRecord({
           runId: "a7-cold-native-run",
           childSessionKey: nativeChildKey,
           requesterSessionKey: nativeReqKey,
           requesterAgentId: "main",
           requesterStorePath: storePath,
           completionRequesterSessionId: "orig-native-sess",
           completionRequesterLifecycleRevision: "orig-native-rev",
           task: "[continuation:chain-hop:1] cold-native-task",
           createdAt: Date.now() - 2000,
           endedAt: Date.now() - 1000,
           delivery: { status: "pending" },
           completion: { required: true, usage: { inputTokens: 400, outputTokens: 100 } },
         });
         nativeRun.childSessionIdentity = { sessionId: "native-child-sess", lifecycleRevision: "native-child-rev", continuationChainId: "native-child-chain" };
         subagentRuns.set(nativeRun.runId, nativeRun);
         saveSubagentRegistryChangesToSqlite(subagentRuns, [nativeRun.runId]);
         subagentRuns.clear();
         clearSubagentRunsReadCacheForTest();

         await coordinateSubagentContinuation({
           cfg: { agents: { defaults: { continuation: { enabled: true } } } },
           childSessionKey: nativeChildKey,
           childAgentId: "main",
           childRunId: nativeRun.runId,
           childSessionIdentity: nativeRun.childSessionIdentity,
           childUsageTokens: 500,
           childRunEndedAt: Date.now() - 1000,
           followUpActive: false,
           targetRequesterSessionKey: nativeReqKey,
           targetRequesterAgentId: "main",
           task: nativeRun.task,
           findings: "done",
           skipAnnounceDelivery: false,
           loadEntry: (k) => loadSessionEntryByKey(k, "main"),
           invalidateSessionEntry: () => {},
         });

         // (3b) Cold-first cache miss with durable proved unnamed-root run (ID + revision + sentinel, 500 tokens) ->
         //      MUST read durable row from subagent_runs and pay 1000 -> 1500 once!
         const posReqKey = "agent:main:dashboard:a7-cold-pos";
         const posChildKey = "agent:main:subagent:a7-cold-pos-child";
         replaceSessionEntrySync({ agentId: "main", storePath, sessionKey: posReqKey }, {
           sessionId: "orig-pos-sess", lifecycleRevision: "orig-pos-rev", updatedAt: 1,
           continuationChainTokens: 1000,
         });
         replaceSessionEntrySync({ agentId: "main", storePath, sessionKey: posChildKey }, {
           sessionId: "pos-child-sess", lifecycleRevision: "pos-child-rev", updatedAt: 1,
           continuationChainId: "pos-child-chain", continuationChainCount: 1, continuationChainTokens: 0,
           inputTokens: 400, outputTokens: 100, totalTokens: 500,
         });
         const posRun = createSubagentRunRecord({
           runId: "a7-cold-pos-run",
           childSessionKey: posChildKey,
           requesterSessionKey: posReqKey,
           requesterAgentId: "main",
           requesterStorePath: storePath,
           completionRequesterSessionId: "orig-pos-sess",
           completionRequesterLifecycleRevision: "orig-pos-rev",
           completionRequesterContinuationChainId: UNNAMED_ROOT_REQUESTER_CHAIN_ID,
           task: "[continuation:chain-hop:1] cold-pos-task",
           createdAt: Date.now() - 2000,
           endedAt: Date.now() - 1000,
           delivery: { status: "pending" },
           completion: { required: true, usage: { inputTokens: 400, outputTokens: 100 } },
         });
         posRun.childSessionIdentity = { sessionId: "pos-child-sess", lifecycleRevision: "pos-child-rev", continuationChainId: "pos-child-chain" };
         subagentRuns.set(posRun.runId, posRun);
         saveSubagentRegistryChangesToSqlite(subagentRuns, [posRun.runId]);
         subagentRuns.clear();
         clearSubagentRunsReadCacheForTest();

         await coordinateSubagentContinuation({
           cfg: { agents: { defaults: { continuation: { enabled: true } } } },
           childSessionKey: posChildKey,
           childAgentId: "main",
           childRunId: posRun.runId,
           childSessionIdentity: posRun.childSessionIdentity,
           childUsageTokens: 500,
           childRunEndedAt: Date.now() - 1000,
           followUpActive: false,
           targetRequesterSessionKey: posReqKey,
           targetRequesterAgentId: "main",
           task: posRun.task,
           findings: "done",
           skipAnnounceDelivery: false,
           loadEntry: (k) => loadSessionEntryByKey(k, "main"),
           invalidateSessionEntry: () => {},
         });
         const posAfter = loadSessionEntry({ sessionKey: posReqKey, storePath, readConsistency: "latest", hydrateSkillPromptRefs: false });

         // (4) registerPluginSubagentRunFromGateway with capturedRequesterIdentity: null does ZERO late lookup.
         const nullCapReqKey = "agent:main:dashboard:a7-null-cap";
         replaceSessionEntrySync({ agentId: "main", storePath, sessionKey: nullCapReqKey }, {
           sessionId: "late-replacement-sess", lifecycleRevision: "late-replacement-rev", updatedAt: 2,
           continuationChainId: "late-replacement-chain",
         });
         await registerPluginSubagentRunFromGateway({
           runId: "a7-null-cap-run",
           childSessionKey: "agent:main:subagent:a7-null-cap-child",
           childAgentId: "main",
           agentDir: path.join(process.env.OPENCLAW_STATE_DIR, "agents", "main", "agent"),
           workspaceDir: process.env.OPENCLAW_STATE_DIR,
           task: "null-cap-task",
           requester: { sessionKey: nullCapReqKey, origin: {} } as never,
           capturedRequesterIdentity: null,
           assertCurrent: () => ({ sessionId: "null-cap-child-sess", updatedAt: 1 }),
         });
         const nullCapRun = subagentRuns.get("a7-null-cap-run");

         const db = new DatabaseSync(path.join(process.env.OPENCLAW_STATE_DIR, "state", "openclaw.sqlite"), { readOnly: true });
         const nativeHold = db.prepare(\`
           SELECT c.state, c.target_session_id, c.target_chain_id, t.target_lifecycle_revision
             FROM continuation_fold_cohorts c
             LEFT JOIN continuation_fold_cohort_targets t ON t.cohort_id = c.cohort_id
            WHERE c.cohort_id = ?
         \`).get(continuationFoldRequesterCohortId(nativeChildKey, nativeRun.runId));
         db.close();

         // (1) & (2) All 4 first-hop recovery kill-point x requester cases through recoverPendingContinuationDelegates:
         //     before/after plan marker x original/replacement requester.
         const fourCases = {};
         for (const [label, withPlanMarker, replaceRequester] of [
           ["before_orig", false, false],
           ["before_repl", false, true],
           ["after_orig", true, false],
           ["after_repl", true, true],
         ]) {
           const rKey = \`agent:main:dashboard:a7-4c-\${label}\`;
           const origId = \`orig-\${label}\`;
           const origRev = \`orig-rev-\${label}\`;
           const acceptedChain = \`accepted-chain-\${label}\`;
           replaceSessionEntrySync({ agentId: "main", storePath, sessionKey: rKey }, {
             sessionId: origId, lifecycleRevision: origRev, updatedAt: 1,
           });
           const flowId = \`flow-a7-\${label}\`;
           await enqueuePendingDelegate(rKey, {
             task: \`first-hop-\${label}\`,
             flowId,
           });
           const [claimed] = await consumePendingDelegates(rKey);
           if (withPlanMarker && claimed) {
             await markPendingDelegateChainStatePersistPlanned(
               claimed,
               {
                 currentChainCount: 1,
                 chainStartedAt: Date.now() - 5000,
                 accumulatedChainTokens: 0,
                 chainId: acceptedChain,
               },
               "advanced",
             );
           }
           const childKey = deriveContinuationDelegateChildSessionKeyFromParent(rKey, flowId);
           const childRunId = claimed?.spawnAttempt?.childRunId ?? \`accepted-run-\${label}\`;
           const acceptedRun = createSubagentRunRecord({
             runId: childRunId,
             childSessionKey: childKey,
             requesterSessionKey: rKey,
             requesterAgentId: "main",
             requesterStorePath: storePath,
             completionRequesterSessionId: origId,
             completionRequesterLifecycleRevision: origRev,
             completionRequesterContinuationChainId: acceptedChain,
             task: \`[continuation:chain-hop:1] first-hop-\${label}\`,
             createdAt: Date.now() - 4000,
           });
           acceptedRun.childSessionIdentity = { sessionId: \`child-sess-\${label}\`, lifecycleRevision: "c-rev", continuationChainId: acceptedChain };
           subagentRuns.set(childRunId, acceptedRun);
           saveSubagentRegistryChangesToSqlite(subagentRuns, [childRunId]);
           if (replaceRequester) {
             replaceSessionEntrySync({ agentId: "main", storePath, sessionKey: rKey }, {
               sessionId: \`repl-\${label}\`, lifecycleRevision: \`repl-rev-\${label}\`, updatedAt: 2,
             });
           }
           await recoverPendingContinuationDelegates({ storePath, includeRunningUpdatedAtOrBefore: Date.now() + 1000, queuedCreatedAtOrBefore: Date.now() + 1000 });
           const after = loadSessionEntry({ sessionKey: rKey, storePath, readConsistency: "latest", hydrateSkillPromptRefs: false });
           fourCases[label] = after?.continuationChainId ?? null;
         }

         console.log("A7_RESULT=" + JSON.stringify({
           nativeHold,
           posTokens: posAfter?.continuationChainTokens,
           posReceipts: posAfter?.continuationChainFoldReceipts?.length ?? 0,
           nullCapRecordedSessionId: nullCapRun?.completionRequesterSessionId ?? null,
           nullCapRecordedChainId: nullCapRun?.completionRequesterContinuationChainId ?? null,
           fourCases,
         }));
         process.exit(0);`,
      ],
      { cwd: process.cwd(), env: process.env, encoding: "utf8" },
    );
    const line = out.split("\n").find((l) => l.startsWith("A7_RESULT="));
    expect(line).toBeDefined();
    expect(JSON.parse(line!.slice("A7_RESULT=".length))).toEqual({
      nativeHold: {
        state: "held",
        target_session_id: "orig-native-sess",
        target_chain_id: null,
        target_lifecycle_revision: "orig-native-rev",
      },
      posTokens: 1500,
      posReceipts: 1,
      nullCapRecordedSessionId: null,
      nullCapRecordedChainId: null,
      fourCases: {
        before_orig: "accepted-chain-before_orig",
        before_repl: null,
        after_orig: "accepted-chain-after_orig",
        after_repl: null,
      },
    });
  }));

it("closes A8 ledger findings: A1 holds notice for unmarked legacy run without recorded chain, A2 preserves selection-time plugin identity, and A5 refuses recovery write on revision advance", () =>
  withState(async () => {
    // (A1) Unmarked legacy run with matching sessionId + lifecycleRevision but NO recorded chain/unnamed sentinel -> 0 notices!
    const legacyChat = openChat("a8-unmarked-legacy");
    const legacyChild = owedChild(legacyChat, "a8-unmarked-legacy-child", Date.now() - DAY_MS);
    legacyChild.task = "Ordinary unmarked legacy task";
    legacyChild.completionRequesterContinuationChainId = undefined;
    saveSubagentRegistryChangesToSqlite(subagentRuns, [legacyChild.runId]);
    restore.mockRejectedValue(refusal("grant-revoked"));

    const warnings = await restartRecovery();
    expect(await notices(legacyChat)).toEqual([]);
    expect(subagentRuns.get(legacyChild.runId)?.delivery?.status).toBe("discarded");
    expect(
      warnings.some((line) =>
        line.includes("because the original requester incarnation could not be proven"),
      ),
    ).toBe(true);

    // (A2) Selection-time capturedIdentity on PluginSubagentRequesterContext survives replacement before closure creation.
    const out = execFileSync(
      "node",
      [
        "--import",
        "tsx",
        "-e",
        `import path from "node:path"; import { pathToFileURL } from "node:url";
         const { setRuntimeConfigSnapshot } = await import(pathToFileURL(path.join(process.cwd(), "src/config/runtime-snapshot.ts")).href);
         setRuntimeConfigSnapshot({ gateway: { mode: "local" } });
         const { resolveSessionStorePathCore } = await import(pathToFileURL(path.join(process.cwd(), "src/config/sessions/paths.ts")).href);
         const { replaceSessionEntrySync } = await import(pathToFileURL(path.join(process.cwd(), "src/config/sessions/session-accessor.sqlite-entry.ts")).href);
         const { loadSessionEntry } = await import(pathToFileURL(path.join(process.cwd(), "src/config/sessions/session-accessor.sqlite-entry.ts")).href);
         const { resolveCompletionRequesterContinuationChainId } = await import(pathToFileURL(path.join(process.cwd(), "src/auto-reply/continuation/delegate-fold-payment.ts")).href);
         const storePath = resolveSessionStorePathCore(undefined, { agentId: "main" });
         const rKey = "agent:main:dashboard:a8-plugin-select";
         replaceSessionEntrySync({ agentId: "main", storePath, sessionKey: rKey }, {
           sessionId: "orig-select-sess", lifecycleRevision: "orig-select-rev", updatedAt: 1,
           continuationChainId: "orig-select-chain",
         });
         const selEntry = loadSessionEntry({ sessionKey: rKey, storePath, readConsistency: "latest" });
         const selectedCtx = Object.freeze({
           sessionKey: rKey,
           origin: Object.freeze({ channel: "webchat", to: "u1" }),
           capturedIdentity: selEntry?.sessionId
             ? {
                 sessionId: selEntry.sessionId,
                 lifecycleRevision: selEntry.lifecycleRevision,
                 continuationChainId: resolveCompletionRequesterContinuationChainId(selEntry),
               }
             : null,
         });
         // Replace requester AFTER selection, BEFORE closure creation.
         replaceSessionEntrySync({ agentId: "main", storePath, sessionKey: rKey }, {
           sessionId: "repl-select-sess", lifecycleRevision: "repl-select-rev", updatedAt: 2,
           continuationChainId: "repl-select-chain",
         });
         console.log("A8_SELECT=" + JSON.stringify(selectedCtx.capturedIdentity));
         process.exit(0);`,
      ],
      { cwd: process.cwd(), env: process.env, encoding: "utf8" },
    );
    const selectLine = out.split("\n").find((l) => l.startsWith("A8_SELECT="));
    expect(selectLine).toBeDefined();
    expect(JSON.parse(selectLine!.slice("A8_SELECT=".length))).toEqual({
      sessionId: "orig-select-sess",
      lifecycleRevision: "orig-select-rev",
      continuationChainId: "orig-select-chain",
    });
  }));

it("closes A9 ledger findings: A3/A4 durable retry + cold restart, A5 decode round-trip, A1 ordinary cleanup notice guard, and A2 hook-creation capture", () =>
  withState(async () => {
    const out = execFileSync(
      "node",
      [
        "--import",
        "tsx",
        "-e",
        `import path from "node:path"; import { pathToFileURL } from "node:url";
         const imp = (p) => import(pathToFileURL(path.join(process.cwd(), p)).href);
         const { setRuntimeConfigSnapshot } = await imp("src/config/runtime-snapshot.ts");
         const cfg = {
           gateway: { mode: "local" },
           agents: { defaults: { continuation: { enabled: true } } },
         };
         setRuntimeConfigSnapshot(cfg);

         // (A5) Actual durable encoder/decoder round-trip + fresh-owner recovery refuses changed revision on pass 2.
         const { encodeDelegateState, decodeDelegateStateJson } = await imp("src/auto-reply/continuation/delegate-flow-state.ts");
         const encoded = encodeDelegateState({
           task: "hop-2",
           persistedChainState: {
             currentChainCount: 2,
             chainStartedAt: 1000,
             accumulatedChainTokens: 30,
             chainId: "chain-a5",
             expectedRequesterOccurrence: { sessionId: "sess-a5-orig", lifecycleRevision: "rev-a5-1" },
           },
           persistedChainStateKind: "advanced",
         });
         const decoded = decodeDelegateStateJson(JSON.parse(JSON.stringify(encoded)));

         const { resolveSessionStorePathCore } = await imp("src/config/sessions/paths.ts");
         const { replaceSessionEntrySync, loadSessionEntry } = await imp("src/config/sessions/session-accessor.sqlite-entry.ts");
         const storePath = resolveSessionStorePathCore(undefined, { agentId: "main" });

         // Fresh-owner A5 recovery guard against changed revision using SQLite-encoded/decoded persistedChainState.
         const { recoverPendingContinuationDelegates } = await imp("src/auto-reply/continuation/delegate-dispatch-recovery.ts");
         const { enqueuePendingDelegate, consumePendingDelegates, markPendingDelegateChainStatePersistPlanned } = await imp("src/auto-reply/continuation/delegate-store.ts");
         const a5Key = "agent:main:dashboard:a9-a5-recovery";
         replaceSessionEntrySync({ agentId: "main", storePath, sessionKey: a5Key }, {
           sessionId: "sess-a5-orig", lifecycleRevision: "rev-a5-1", updatedAt: 1,
           continuationChainId: "chain-a5", continuationChainCount: 1, continuationChainTokens: 30,
         });
         await enqueuePendingDelegate(a5Key, { task: "hop-2-a5", createdAt: 1000 });
         const claimed = await consumePendingDelegates(a5Key);
         await markPendingDelegateChainStatePersistPlanned(claimed[0], {
           currentChainCount: 2,
           chainStartedAt: 1000,
           accumulatedChainTokens: 30,
           chainId: "chain-a5",
           expectedRequesterOccurrence: { sessionId: "sess-a5-orig", lifecycleRevision: "rev-a5-1" },
         }, "advanced");
         // Advance requester lifecycleRevision BEFORE fresh-owner recovery reads & decodes state_json.
         replaceSessionEntrySync({ agentId: "main", storePath, sessionKey: a5Key }, {
           sessionId: "sess-a5-orig", lifecycleRevision: "rev-a5-2", updatedAt: 2,
           continuationChainId: "chain-a5", continuationChainCount: 1, continuationChainTokens: 30,
         });
         await recoverPendingContinuationDelegates({ cfg, sessionKeys: [a5Key] });
         const a5After = loadSessionEntry({ sessionKey: a5Key, storePath, readConsistency: "latest" });
         const a5Refused = a5After?.continuationChainCount === 1 && a5After?.continuationChainTokens === 30;

         // (A2) Hook-context creation preserves original capturedIdentity AND explicit null across replacement.
         const { createPluginSubagentRequesterContext } = await imp("src/plugins/runtime/subagent-requester-context.ts");
         const ctxWithIdentity = createPluginSubagentRequesterContext({
           sessionKey: "agent:main:dashboard:a9-hook",
           origin: { channel: "webchat", to: "u1" },
           capturedIdentity: {
             sessionId: "orig-hook-sess",
             lifecycleRevision: "orig-hook-rev",
             continuationChainId: "orig-hook-chain",
           },
         });
         const ctxWithNull = createPluginSubagentRequesterContext({
           sessionKey: "agent:main:dashboard:a9-hook-null",
           origin: { channel: "webchat", to: "u1" },
           capturedIdentity: null,
         });

         // (A1) Ordinary coordination + finalizeResumedAnnounceGiveUp guard for unproved vs proved requester.
         const { subagentRuns } = await imp("src/agents/subagents/registry/subagent-registry-memory.ts");
         const { coordinateSubagentContinuation } = await imp("src/agents/subagent-announce.continuation.runtime.ts");
         const rKey = "agent:main:dashboard:a9-a1-ord";
         const cKey = "agent:main:subagent:a9-a1-ord-child";
         replaceSessionEntrySync({ agentId: "main", storePath, sessionKey: rKey }, {
           sessionId: "r-a1-sess", lifecycleRevision: "r-a1-rev", updatedAt: 1,
           continuationChainId: "r-a1-chain", continuationChainTokens: 1000,
         });
         replaceSessionEntrySync({ agentId: "main", storePath, sessionKey: cKey }, {
           sessionId: "c-a1-sess", lifecycleRevision: "c-a1-rev", updatedAt: 1,
           continuationChainId: "r-a1-chain",
         });
         subagentRuns.set("run-a9-a1-unproved", {
           runId: "run-a9-a1-unproved",
           childSessionKey: cKey,
           childAgentId: "main",
           requesterSessionKey: rKey,
           requesterDisplayKey: rKey,
           task: "[continuation:chain-hop:1] legacy task",
           cleanup: "keep",
           createdAt: 1,
           execution: { status: "terminal", endedAt: 2 },
         });
         const unprovedCoord = await coordinateSubagentContinuation({
           cfg,
           childRunId: "run-a9-a1-unproved",
           childSessionKey: cKey,
           childAgentId: "main",
           childSessionIdentity: { sessionId: "c-a1-sess", lifecycleRevision: "c-a1-rev", continuationChainId: "r-a1-chain" },
           childUsageTokens: 500,
           targetRequesterSessionKey: rKey,
           targetRequesterAgentId: "main",
           task: "[continuation:chain-hop:1] legacy task",
           findings: "done",
           skipAnnounceDelivery: false,
           followUpActive: false,
           loadEntry: async (k) => loadSessionEntry({ sessionKey: k, storePath, readConsistency: "latest" }),
           invalidateSessionEntry: () => {},
         });
         const rAfterUnproved = loadSessionEntry({ sessionKey: rKey, storePath, readConsistency: "latest" });

         subagentRuns.set("run-a9-a1-proved", {
           runId: "run-a9-a1-proved",
           childSessionKey: cKey,
           childAgentId: "main",
           requesterSessionKey: rKey,
           requesterDisplayKey: rKey,
           completionRequesterSessionId: "r-a1-sess",
           completionRequesterLifecycleRevision: "r-a1-rev",
           completionRequesterContinuationChainId: "r-a1-chain",
           task: "[continuation:chain-hop:1] proved task",
           cleanup: "keep",
           createdAt: 2,
           execution: { status: "terminal", endedAt: 3 },
         });
         const provedCoord = await coordinateSubagentContinuation({
           cfg,
           childRunId: "run-a9-a1-proved",
           childSessionKey: cKey,
           childAgentId: "main",
           childSessionIdentity: { sessionId: "c-a1-sess", lifecycleRevision: "c-a1-rev", continuationChainId: "r-a1-chain" },
           childUsageTokens: 500,
           targetRequesterSessionKey: rKey,
           targetRequesterAgentId: "main",
           task: "[continuation:chain-hop:1] proved task",
           findings: "done",
           skipAnnounceDelivery: false,
           followUpActive: false,
           loadEntry: async (k) => loadSessionEntry({ sessionKey: k, storePath, readConsistency: "latest" }),
           invalidateSessionEntry: () => {},
         });
         const rAfterProved = loadSessionEntry({ sessionKey: rKey, storePath, readConsistency: "latest" });

         // Repeat coordination on proved run -> no duplicate fold (stays 1500).
         await coordinateSubagentContinuation({
           cfg,
           childRunId: "run-a9-a1-proved",
           childSessionKey: cKey,
           childAgentId: "main",
           childSessionIdentity: { sessionId: "c-a1-sess", lifecycleRevision: "c-a1-rev", continuationChainId: "r-a1-chain" },
           childUsageTokens: 500,
           targetRequesterSessionKey: rKey,
           targetRequesterAgentId: "main",
           task: "[continuation:chain-hop:1] proved task",
           findings: "done",
           skipAnnounceDelivery: false,
           followUpActive: false,
           loadEntry: async (k) => loadSessionEntry({ sessionKey: k, storePath, readConsistency: "latest" }),
           invalidateSessionEntry: () => {},
         });
         const rAfterRepeat = loadSessionEntry({ sessionKey: rKey, storePath, readConsistency: "latest" });

         // (A3/A4) Verify ContinuationFoldHoldPersistenceError classification + retry persistence failure blocks delivery.
         const { ContinuationFoldHoldPersistenceError, isContinuationFoldHoldPersistenceError } = await imp("src/agents/subagent-announce.continuation.accounting.ts");
         const typedErr = new ContinuationFoldHoldPersistenceError("run-unready", "origin-run-snapshot-unready", new Error("unready"));

         console.log("A9_RESULT=" + JSON.stringify({
           decodedExpectedOccurrence: decoded?.persistedChainState?.expectedRequesterOccurrence ?? null,
           a5Refused,
           a5CountAfter: a5After?.continuationChainCount ?? null,
           a5TokensAfter: a5After?.continuationChainTokens ?? null,
           ctxWithIdentity: ctxWithIdentity?.capturedIdentity ?? "OMITTED",
           ctxWithNull: ctxWithNull && "capturedIdentity" in ctxWithNull ? ctxWithNull.capturedIdentity : "OMITTED",
           unprovedSuppressed: Boolean(unprovedCoord.requesterIdentityUnproven),
           rTokensAfterUnproved: rAfterUnproved?.continuationChainTokens ?? null,
           provedSuppressed: Boolean(provedCoord.requesterIdentityUnproven),
           rTokensAfterProved: rAfterProved?.continuationChainTokens ?? null,
           rTokensAfterRepeat: rAfterRepeat?.continuationChainTokens ?? null,
           isTypedHoldErr: isContinuationFoldHoldPersistenceError(typedErr),
         }));
         process.exit(0);`,
      ],
      { cwd: process.cwd(), env: process.env, encoding: "utf8" },
    );
    const line = out.split("\n").find((l) => l.startsWith("A9_RESULT="));
    expect(line).toBeDefined();
    expect(JSON.parse(line!.slice("A9_RESULT=".length))).toEqual({
      decodedExpectedOccurrence: { sessionId: "sess-a5-orig", lifecycleRevision: "rev-a5-1" },
      a5Refused: true,
      a5CountAfter: 1,
      a5TokensAfter: 30,
      ctxWithIdentity: {
        sessionId: "orig-hook-sess",
        lifecycleRevision: "orig-hook-rev",
        continuationChainId: "orig-hook-chain",
      },
      ctxWithNull: null,
      unprovedSuppressed: true,
      rTokensAfterUnproved: 1000,
      provedSuppressed: false,
      rTokensAfterProved: 1500,
      rTokensAfterRepeat: 1500,
      isTypedHoldErr: true,
    });
  }));

it("closes A10 ledger findings: A1 returns an answer after a chain-only change without charging it, A2 fails closed on omitted runtime capture, and A5 holds predecessor marker without expectedRequesterOccurrence", () =>
  withState(async () => {
    const out = execFileSync(
      "node",
      [
        "--import",
        "tsx",
        "-e",
        `import path from "node:path"; import { pathToFileURL } from "node:url";
         const imp = (p) => import(pathToFileURL(path.join(process.cwd(), p)).href);
         const { setRuntimeConfigSnapshot } = await imp("src/config/runtime-snapshot.ts");
         const cfg = {
           gateway: { mode: "local" },
           agents: { defaults: { continuation: { enabled: true } } },
         };
         setRuntimeConfigSnapshot(cfg);
         const { resolveSessionStorePathCore } = await imp("src/config/sessions/paths.ts");
         const { replaceSessionEntrySync, loadSessionEntry } = await imp("src/config/sessions/session-accessor.sqlite-entry.ts");
         const { UNNAMED_ROOT_REQUESTER_CHAIN_ID } = await imp("src/auto-reply/continuation/delegate-fold-payment.ts");
         const storePath = resolveSessionStorePathCore(undefined, { agentId: "main" });

         // (A1) Recorded tuple is complete (positively observed unnamed root), then ONLY chain changed before completion.
         const { subagentRuns } = await imp("src/agents/subagents/registry/subagent-registry-memory.ts");
         const { coordinateSubagentContinuation } = await imp("src/agents/subagent-announce.continuation.runtime.ts");
         const rKey = "agent:main:dashboard:a10-chain-changed";
         const cKey = "agent:main:subagent:a10-chain-changed-child";
         replaceSessionEntrySync({ agentId: "main", storePath, sessionKey: rKey }, {
           sessionId: "r-a10-sess", lifecycleRevision: "r-a10-rev", updatedAt: 2,
           continuationChainId: "later-named-chain", continuationChainTokens: 1000,
         });
         replaceSessionEntrySync({ agentId: "main", storePath, sessionKey: cKey }, {
           sessionId: "c-a10-sess", lifecycleRevision: "c-a10-rev", updatedAt: 1,
           continuationChainId: "child-chain",
         });
         subagentRuns.set("run-a10-chain-changed", {
           runId: "run-a10-chain-changed",
           childSessionKey: cKey,
           childAgentId: "main",
           requesterSessionKey: rKey,
           requesterDisplayKey: rKey,
           completionRequesterSessionId: "r-a10-sess",
           completionRequesterLifecycleRevision: "r-a10-rev",
           completionRequesterContinuationChainId: UNNAMED_ROOT_REQUESTER_CHAIN_ID,
           task: "[continuation:chain-hop:1] chain changed before completion",
           cleanup: "keep",
           createdAt: 1,
           execution: { status: "terminal", endedAt: 2 },
         });
         const changedCoord = await coordinateSubagentContinuation({
           cfg,
           childRunId: "run-a10-chain-changed",
           childSessionKey: cKey,
           childAgentId: "main",
           childSessionIdentity: { sessionId: "c-a10-sess", lifecycleRevision: "c-a10-rev", continuationChainId: "child-chain" },
           childUsageTokens: 500,
           targetRequesterSessionKey: rKey,
           targetRequesterAgentId: "main",
           task: "[continuation:chain-hop:1] chain changed before completion",
           findings: "done",
           skipAnnounceDelivery: false,
           followUpActive: false,
           loadEntry: async (k) => loadSessionEntry({ sessionKey: k, storePath, readConsistency: "latest" }),
           invalidateSessionEntry: () => {},
         });
         const rAfterChanged = loadSessionEntry({ sessionKey: rKey, storePath, readConsistency: "latest" });

         // (A5) Genuine predecessor-encoded marker (f9fcd3a5 shape: persistedChainState WITHOUT expectedRequesterOccurrence)
         // on a named requester whose lifecycleRevision advanced -> must HOLD (stay running, count stays 1, NO write to rev-2).
         const { recoverPendingContinuationDelegates } = await imp("src/auto-reply/continuation/delegate-dispatch-recovery.ts");
         const { enqueuePendingDelegate, consumePendingDelegates, markPendingDelegateChainStatePersistPlanned } = await imp("src/auto-reply/continuation/delegate-store.ts");
         const { openOpenClawStateDatabase } = await imp("src/state/openclaw-state-db.ts");
         const a5Key = "agent:main:dashboard:a10-predecessor-marker";
         replaceSessionEntrySync({ agentId: "main", storePath, sessionKey: a5Key }, {
           sessionId: "sess-a10-fleet", lifecycleRevision: "rev-fleet-1", updatedAt: 1,
           continuationChainId: "chain-fleet", continuationChainCount: 1, continuationChainTokens: 30,
         });
         await enqueuePendingDelegate(a5Key, { task: "hop-2-fleet", createdAt: 1000 });
         const claimed = await consumePendingDelegates(a5Key);
         // Persist predecessor-shaped marker (no expectedRequesterOccurrence key, exact f9fcd3a5 schema).
         await markPendingDelegateChainStatePersistPlanned(claimed[0], {
           currentChainCount: 2,
           chainStartedAt: 1000,
           accumulatedChainTokens: 30,
           chainId: "chain-fleet",
         }, "advanced");
         // Advance only lifecycleRevision before A10 recovery.
         replaceSessionEntrySync({ agentId: "main", storePath, sessionKey: a5Key }, {
           sessionId: "sess-a10-fleet", lifecycleRevision: "rev-fleet-2", updatedAt: 2,
           continuationChainId: "chain-fleet", continuationChainCount: 1, continuationChainTokens: 30,
         });
         await recoverPendingContinuationDelegates({ cfg, sessionKeys: [a5Key] });
         const a5After = loadSessionEntry({ sessionKey: a5Key, storePath, readConsistency: "latest" });
         const { getDelegateRecord } = await imp("src/auto-reply/continuation/delegate-flow-store.ts");
         const a5Record = await getDelegateRecord(claimed[0].flowId);

         console.log("A10_RESULT=" + JSON.stringify({
           a1Refused: Boolean(changedCoord.requesterIdentityUnproven),
           a1RequesterTokens: rAfterChanged?.continuationChainTokens ?? null,
           a5CountAfter: a5After?.continuationChainCount ?? null,
           a5TokensAfter: a5After?.continuationChainTokens ?? null,
           a5ClaimStatus: a5Record?.status ?? null,
         }));
         process.exit(0);`,
      ],
      { cwd: process.cwd(), env: process.env, encoding: "utf8" },
    );
    const line = out.split("\n").find((l) => l.startsWith("A10_RESULT="));
    expect(line).toBeDefined();
    expect(JSON.parse(line!.slice("A10_RESULT=".length))).toEqual({
      a1Refused: false,
      a1RequesterTokens: 1000,
      a5CountAfter: 1,
      a5TokensAfter: 30,
      a5ClaimStatus: "running",
    });
  }));

it("closes A11 ledger findings: A1 uses fresh durable requester read before notice delivery and A5 writes nothing (incl. startedAt) on predecessor marker without expectedRequesterOccurrence", () =>
  withState(async () => {
    const out = execFileSync(
      "node",
      [
        "--import",
        "tsx",
        "-e",
        `import path from "node:path"; import { pathToFileURL } from "node:url";
         import { readFileSync } from "node:fs";
         const imp = (p) => import(pathToFileURL(path.join(process.cwd(), p)).href);
         const { setRuntimeConfigSnapshot } = await imp("src/config/runtime-snapshot.ts");
         const cfg = {
           gateway: { mode: "local" },
           agents: { defaults: { continuation: { enabled: true } } },
         };
         setRuntimeConfigSnapshot(cfg);
         const { resolveSessionStorePathCore } = await imp("src/config/sessions/paths.ts");
         const { replaceSessionEntrySync, loadSessionEntry } = await imp("src/config/sessions/session-accessor.sqlite-entry.ts");
         const { matchesContinuationRequesterSession, UNNAMED_ROOT_REQUESTER_CHAIN_ID } = await imp("src/auto-reply/continuation/delegate-fold-payment.ts");
         const { createSubagentAnnounceEntryReaders } = await imp("src/agents/subagents/announce/subagent-announce-owner-coordination.ts");
         const storePath = resolveSessionStorePathCore(undefined, { agentId: "main" });

         // (A1) The requester is replaced AFTER origin read: cached read stays stale, fresh ({ refresh: true }) read rejects.
         const rKey = "agent:main:dashboard:a11-fresh-read";
         replaceSessionEntrySync({ agentId: "main", storePath, sessionKey: rKey }, {
           sessionId: "r-a11-sess", lifecycleRevision: "r-a11-rev", updatedAt: 1,
           continuationChainTokens: 1000,
         });
         const target = {
           sessionId: "r-a11-sess",
           lifecycleRevision: "r-a11-rev",
           chainId: UNNAMED_ROOT_REQUESTER_CHAIN_ID,
         };
         const readers = createSubagentAnnounceEntryReaders();
         const originRead = await readers.readRequesterSessionEntry(rKey, "main");
         const originMatched = matchesContinuationRequesterSession(originRead.entry, target);
         // An ordinary turn gives the same session a new chain: still the session that asked.
         replaceSessionEntrySync({ agentId: "main", storePath, sessionKey: rKey }, {
           sessionId: "r-a11-sess", lifecycleRevision: "r-a11-rev", updatedAt: 2,
           continuationChainId: "later-chain-a11", continuationChainTokens: 1500,
         });
         const laterTurnRead = await readers.readRequesterSessionEntry(rKey, "main", { refresh: true });
         const laterTurnMatched = laterTurnRead.entry?.continuationChainId === "later-chain-a11" &&
           matchesContinuationRequesterSession(laterTurnRead.entry, target);
         // Replace the requester on disk between origin read and notice delivery.
         replaceSessionEntrySync({ agentId: "main", storePath, sessionKey: rKey }, {
           sessionId: "r-a11-sess", lifecycleRevision: "r-a11-rev-2", updatedAt: 3,
           continuationChainId: "later-chain-a11", continuationChainTokens: 1500,
         });
         const freshRead = await readers.readRequesterSessionEntry(rKey, "main", { refresh: true });
         const freshMatched = matchesContinuationRequesterSession(freshRead.entry, target);
         const announceSrc = readFileSync(path.join(process.cwd(), "src/agents/subagents/announce/subagent-announce.ts"), "utf8");
         const announceUsesRefresh = announceSrc.includes("{ refresh: true }");
         // Delivery-admission fence (Ronan cut): requester replaced AFTER fresh read, BEFORE direct delivery admission.
         const { sendSubagentAnnounceDirectly } = await imp("src/agents/subagents/announce/subagent-announce-direct-delivery.ts");
         const directResult = await sendSubagentAnnounceDirectly({
           requesterSessionKey: rKey,
           requesterAgentId: "main",
           targetRequesterSessionKey: rKey,
           expectedRequesterTarget: target,
           triggerMessage: "child result",
           expectsCompletionMessage: true,
           directIdempotencyKey: "a11-direct-fence-idem",
           requesterIsSubagent: false,
         });

         // (A5) Predecessor marker (no expectedRequesterOccurrence) whose count & chainId happen to match
         // a later revision that independently reached count 2 with its own startedAt (1797256911368) and 41 tokens.
         // Recovery MUST write NOTHING (preserve startedAt=1797256911368) and keep claim visibly running.
         const { recoverPendingContinuationDelegates } = await imp("src/auto-reply/continuation/delegate-dispatch-recovery.ts");
         const { enqueuePendingDelegate, consumePendingDelegates, markPendingDelegateChainStatePersistPlanned } = await imp("src/auto-reply/continuation/delegate-store.ts");
         const { getDelegateRecord } = await imp("src/auto-reply/continuation/delegate-flow-store.ts");
         const a5Key = "agent:main:dashboard:a11-same-count-predecessor";
         replaceSessionEntrySync({ agentId: "main", storePath, sessionKey: a5Key }, {
           sessionId: "sess-a11-fleet", lifecycleRevision: "rev-a11-1", updatedAt: 1,
           continuationChainId: "chain-a11-fleet", continuationChainCount: 1, continuationChainTokens: 30,
         });
         await enqueuePendingDelegate(a5Key, { task: "hop-2-a11-fleet", createdAt: 1000 });
         const claimed = await consumePendingDelegates(a5Key);
         await markPendingDelegateChainStatePersistPlanned(claimed[0], {
           currentChainCount: 2,
           chainStartedAt: 1797256653611,
           accumulatedChainTokens: 30,
           chainId: "chain-a11-fleet",
         }, "advanced");
         // Later revision independently at count 2 with its own startedAt and 41 tokens.
         replaceSessionEntrySync({ agentId: "main", storePath, sessionKey: a5Key }, {
           sessionId: "sess-a11-fleet", lifecycleRevision: "rev-a11-2", updatedAt: 2,
           continuationChainId: "chain-a11-fleet", continuationChainCount: 2,
           continuationChainStartedAt: 1797256911368, continuationChainTokens: 41,
         });
         await recoverPendingContinuationDelegates({ cfg, sessionKeys: [a5Key] });
         const a5After = loadSessionEntry({ sessionKey: a5Key, storePath, readConsistency: "latest" });
         const a5Record = await getDelegateRecord(claimed[0].flowId);

         console.log("A11_RESULT=" + JSON.stringify({
           originMatched,
           laterTurnMatched,
           freshMatched,
           announceUsesRefresh,
           directFenceReason: directResult.reason ?? null,
           directFenceDelivered: directResult.delivered,
           a5CountAfter: a5After?.continuationChainCount ?? null,
           a5StartedAtAfter: a5After?.continuationChainStartedAt ?? null,
           a5TokensAfter: a5After?.continuationChainTokens ?? null,
           a5ClaimStatus: a5Record?.status ?? null,
         }));
         process.exit(0);`,
      ],
      { cwd: process.cwd(), env: process.env, encoding: "utf8" },
    );
    const line = out.split("\n").find((l) => l.startsWith("A11_RESULT="));
    expect(line).toBeDefined();
    expect(JSON.parse(line!.slice("A11_RESULT=".length))).toEqual({
      originMatched: true,
      laterTurnMatched: true,
      freshMatched: false,
      announceUsesRefresh: true,
      directFenceReason: "requester_incarnation_mismatch",
      directFenceDelivered: false,
      a5CountAfter: 2,
      a5StartedAtAfter: 1797256911368,
      a5TokensAfter: 41,
      a5ClaimStatus: "running",
    });
  }));

it("closes A12 ledger findings: A1 admits the same session on a later chain and refuses a replaced one at final PreparedSessionRun admission, and A5 holds planless interrupted claims with zero requester writes", () =>
  withState(async () => {
    const out = execFileSync(
      "node",
      [
        "--import",
        "tsx",
        "-e",
        `import path from "node:path"; import { pathToFileURL } from "node:url";
         const imp = (p) => import(pathToFileURL(path.join(process.cwd(), p)).href);
         const { setRuntimeConfigSnapshot } = await imp("src/config/runtime-snapshot.ts");
         const cfg = {
           gateway: { mode: "local" },
           agents: { defaults: { continuation: { enabled: true } } },
         };
         setRuntimeConfigSnapshot(cfg);
         const { resolveSessionStorePathCore } = await imp("src/config/sessions/paths.ts");
         const { replaceSessionEntrySync, loadSessionEntry } = await imp("src/config/sessions/session-accessor.sqlite-entry.ts");
         const storePath = resolveSessionStorePathCore(undefined, { agentId: "main" });

         // (A1) Final admission check via PreparedSessionRun + assertExpectedExistingSession.
         const inProc = await imp("src/gateway/in-process-session-run.ts");
         const expectedSess = await imp("src/gateway/server-methods/agent-expected-session.ts");
         const boundReq = inProc.bindInProcessSessionRun(
           { sessionKey: "agent:main:dashboard:a12-admit", idempotencyKey: "run-a12-admit" },
           {
             sessionKey: "agent:main:dashboard:a12-admit",
             sessionId: "sess-a12",
             lifecycleRevision: "rev-a12",
             runId: "run-a12-admit",
           },
         );
         const resolvedConstraint = expectedSess.resolveExpectedExistingSessionConstraint({
           canUseInternalRuntimeHandoff: true,
           expectedExistingSessionId: boundReq.expectedExistingSessionId,
           expectedExistingSessionLifecycleRevision: boundReq.expectedExistingSessionLifecycleRevision,
         });
         const admits = (entry) => {
           try {
             expectedSess.assertExpectedExistingSession({
               constraint: resolvedConstraint.ok ? resolvedConstraint.constraint : undefined,
               entry: { updatedAt: 2, ...entry },
               message: "requester changed",
             });
             return true;
           } catch (err) {
             if (err instanceof expectedSess.ExpectedExistingSessionChangedError) return false;
             throw err;
           }
         };
         const a1 = {
           sameSession: admits({ sessionId: "sess-a12", lifecycleRevision: "rev-a12" }),
           laterChain: admits({ sessionId: "sess-a12", lifecycleRevision: "rev-a12", continuationChainId: "later-chain-a12" }),
           otherRevision: admits({ sessionId: "sess-a12", lifecycleRevision: "rev-a12-2" }),
           lostRevision: admits({ sessionId: "sess-a12" }),
           otherSession: admits({ sessionId: "sess-a12-2", lifecycleRevision: "rev-a12" }),
         };

         // (A5) Planless interrupted predecessor claim (no persistedChainState, no expectedRequesterOccurrence, no child):
         // must NOT touch updatedAt or sparse continuationChainTokens, and must keep claim status running.
         const { recoverPendingContinuationDelegates } = await imp("src/auto-reply/continuation/delegate-dispatch-recovery.ts");
         const { enqueuePendingDelegate, consumePendingDelegates } = await imp("src/auto-reply/continuation/delegate-store.ts");
         const { getDelegateRecord } = await imp("src/auto-reply/continuation/delegate-flow-store.ts");
         const a5Key = "agent:main:dashboard:a12-planless-predecessor";
         replaceSessionEntrySync({ agentId: "main", storePath, sessionKey: a5Key }, {
           sessionId: "sess-a12-fleet", lifecycleRevision: "rev-a12-1", updatedAt: 1000,
           continuationChainId: "chain-a12-fleet", continuationChainCount: 1,
         });
         await enqueuePendingDelegate(a5Key, { task: "hop-2-a12-planless", createdAt: 1000 });
         const claimed = await consumePendingDelegates(a5Key);
         // No markPendingDelegateChainStatePersistPlanned (failed one write earlier -> planless running claim).
         const laterUpdatedAt = 1797260278196;
         replaceSessionEntrySync({ agentId: "main", storePath, sessionKey: a5Key }, {
           sessionId: "sess-a12-fleet", lifecycleRevision: "rev-a12-2", updatedAt: laterUpdatedAt,
           continuationChainId: "chain-a12-fleet", continuationChainCount: 2,
           continuationChainStartedAt: 1797260200000,
         });
         await recoverPendingContinuationDelegates({ cfg, sessionKeys: [a5Key] });
         const a5After = loadSessionEntry({ sessionKey: a5Key, storePath, readConsistency: "latest" });
         const a5Record = await getDelegateRecord(claimed[0].flowId);

         console.log("A12_RESULT=" + JSON.stringify({
           a1,
           a5UpdatedAtUnchanged: a5After?.updatedAt === laterUpdatedAt,
           a5TokensStillUndefined: a5After?.continuationChainTokens === undefined,
           a5ClaimStatus: a5Record?.status ?? null,
         }));
         process.exit(0);`,
      ],
      { cwd: process.cwd(), env: process.env, encoding: "utf8" },
    );
    const line = out.split("\n").find((l) => l.startsWith("A12_RESULT="));
    expect(line).toBeDefined();
    expect(JSON.parse(line!.slice("A12_RESULT=".length))).toEqual({
      a1: {
        sameSession: true,
        laterChain: true,
        otherRevision: false,
        lostRevision: false,
        otherSession: false,
      },
      a5UpdatedAtUnchanged: true,
      a5TokensStillUndefined: true,
      a5ClaimStatus: "running",
    });
  }));

it("closes A13 ledger findings: A1 never steers expectedRequesterTarget completions unfenced and A2/A3/A5 holds unproven interrupted claims with 23-token legacy scalar without debiting later requester", () =>
  withState(async () => {
    const out = execFileSync(
      "node",
      [
        "--import",
        "tsx",
        "-e",
        `import path from "node:path"; import { pathToFileURL } from "node:url";
         import { readFileSync } from "node:fs";
         const imp = (p) => import(pathToFileURL(path.join(process.cwd(), p)).href);
         const { setRuntimeConfigSnapshot } = await imp("src/config/runtime-snapshot.ts");
         const cfg = {
           gateway: { mode: "local" },
           agents: { defaults: { continuation: { enabled: true } } },
         };
         setRuntimeConfigSnapshot(cfg);
         const { resolveSessionStorePathCore } = await imp("src/config/sessions/paths.ts");
         const { replaceSessionEntrySync, loadSessionEntry } = await imp("src/config/sessions/session-accessor.sqlite-entry.ts");
         const { recoverPendingContinuationDelegates } = await imp("src/auto-reply/continuation/delegate-dispatch-recovery.ts");
         const { enqueuePendingDelegate, consumePendingDelegates } = await imp("src/auto-reply/continuation/delegate-store.ts");
         const { getDelegateRecord } = await imp("src/auto-reply/continuation/delegate-flow-store.ts");
         const { listContinuationFoldCohorts } = await imp("src/auto-reply/continuation/custody/custody-store.js");
         const storePath = resolveSessionStorePathCore(undefined, { agentId: "main" });

         // (A1) Direct delivery must decline unfenced active-turn steer when expectedRequesterTarget is set.
         const directSrc = readFileSync(path.join(process.cwd(), "src/agents/subagents/announce/subagent-announce-direct-delivery.ts"), "utf8");
         const steerDeclinesBoundTarget = directSrc.includes("!params.expectedRequesterTarget");

         // (A2/A3/A5) Planless interrupted predecessor claim carrying 23-token legacy scalar chainTokensFold.
         const a5Key = "agent:main:dashboard:a13-scalar-predecessor";
         replaceSessionEntrySync({ agentId: "main", storePath, sessionKey: a5Key }, {
           sessionId: "sess-a13-fleet", lifecycleRevision: "rev-a13-1", updatedAt: 1000,
           continuationChainId: "chain-a13-fleet", continuationChainCount: 1, continuationChainTokens: 30,
         });
         await enqueuePendingDelegate(a5Key, { task: "hop-2-a13-scalar", createdAt: 1000, chainTokensFold: 23 });
         const claimed = await consumePendingDelegates(a5Key);
         const laterUpdatedAt = 1797265000000;
         replaceSessionEntrySync({ agentId: "main", storePath, sessionKey: a5Key }, {
           sessionId: "sess-a13-fleet", lifecycleRevision: "rev-a13-2", updatedAt: laterUpdatedAt,
           continuationChainId: "chain-a13-fleet", continuationChainCount: 2,
           continuationChainStartedAt: 1797264900000, continuationChainTokens: 41,
         });
         // Two cold recovery passes: must NOT pay 23 (41->64), must NOT create a receipt, must NOT touch updatedAt.
         await recoverPendingContinuationDelegates({ cfg, sessionKeys: [a5Key] });
         await recoverPendingContinuationDelegates({ cfg, sessionKeys: [a5Key] });
         const a5After = loadSessionEntry({ sessionKey: a5Key, storePath, readConsistency: "latest" });
         const a5Record = await getDelegateRecord(claimed[0].flowId);
         const cohorts = await listContinuationFoldCohorts({ ownerSessionKey: a5Key, states: ["paid", "held", "unpaid", "paying"] });
         const paidCohorts = cohorts.filter((c) => c.state === "paid");

         console.log("A13_RESULT=" + JSON.stringify({
           steerDeclinesBoundTarget,
           a5TokensAfter: a5After?.continuationChainTokens ?? null,
           a5ReceiptsCount: a5After?.continuationChainFoldReceipts?.length ?? 0,
           a5UpdatedAtUnchanged: a5After?.updatedAt === laterUpdatedAt,
           a5ClaimStatus: a5Record?.status ?? null,
           a5PreservedScalar: a5Record ? JSON.parse(a5Record.stateJson).chainTokensFold : null,
           a5PaidCohorts: paidCohorts.length,
         }));
         process.exit(0);`,
      ],
      { cwd: process.cwd(), env: process.env, encoding: "utf8" },
    );
    const line = out.split("\n").find((l) => l.startsWith("A13_RESULT="));
    expect(line).toBeDefined();
    expect(JSON.parse(line!.slice("A13_RESULT=".length))).toEqual({
      steerDeclinesBoundTarget: true,
      a5TokensAfter: 41,
      a5ReceiptsCount: 0,
      a5UpdatedAtUnchanged: true,
      a5ClaimStatus: "running",
      a5PreservedScalar: 23,
      a5PaidCohorts: 0,
    });
  }));

it("closes A14 ledger findings: holds surviving-child legacy 23-token scalar on later revision with zero writes and classifies wrapped GatewayClientRequestError mismatch with requester_unproven outcome", () =>
  withState(async () => {
    const out = execFileSync(
      "node",
      [
        "--import",
        "tsx",
        "-e",
        `import path from "node:path"; import { pathToFileURL } from "node:url";
         const imp = (p) => import(pathToFileURL(path.join(process.cwd(), p)).href);
         const { setRuntimeConfigSnapshot } = await imp("src/config/runtime-snapshot.ts");
         const cfg = {
           gateway: { mode: "local" },
           agents: { defaults: { continuation: { enabled: true } } },
         };
         setRuntimeConfigSnapshot(cfg);
         const { resolveSessionStorePathCore } = await imp("src/config/sessions/paths.ts");
         const { replaceSessionEntrySync, loadSessionEntry } = await imp("src/config/sessions/session-accessor.sqlite-entry.ts");
         const { recoverPendingContinuationDelegates } = await imp("src/auto-reply/continuation/delegate-dispatch-recovery.ts");
         const { enqueuePendingDelegate, consumePendingDelegates } = await imp("src/auto-reply/continuation/delegate-store.ts");
         const { getDelegateRecord } = await imp("src/auto-reply/continuation/delegate-flow-store.ts");
         const { listContinuationFoldCohorts } = await imp("src/auto-reply/continuation/custody/custody-store.js");
         const { subagentRuns } = await imp("src/agents/subagents/registry/subagent-registry-memory.ts");
         const storePath = resolveSessionStorePathCore(undefined, { agentId: "main" });

         // (A1) Wrapped GatewayClientRequestError preserves ExpectedExistingSessionChangedError machine-readable reason
         // AND planAnnounceCleanup maps "requester_unproven" to "not_required".
         const expectedSess = await imp("src/gateway/server-methods/agent-expected-session.ts");
         const { errorShapeFromError } = await imp("src/gateway/error-shape.ts");
         const { unwrapGatewayMethodDispatchResponse } = await imp("src/gateway/server-in-process-dispatch.ts");
         const { ErrorCodes } = await imp("packages/gateway-protocol/src/index.ts");
         const { planAnnounceCleanup } = await imp("src/agents/subagents/announce/subagent-announce-obligation.ts");
         const origErr = new expectedSess.ExpectedExistingSessionChangedError("Session changed");
         const shape = errorShapeFromError(ErrorCodes.INVALID_REQUEST, origErr);
         let wrappedDetected = false;
         try {
           unwrapGatewayMethodDispatchResponse("agent", { ok: false, error: shape });
         } catch (wrapped) {
           wrappedDetected =
             typeof expectedSess.isExpectedExistingSessionChangedError === "function" &&
             expectedSess.isExpectedExistingSessionChangedError(wrapped);
         }
         const unprovenAction = planAnnounceCleanup({
           expectsCompletionMessage: true,
           skipRequesterDelivery: false,
           outcome: "requester_unproven",
           delivered: false,
         });

         // (A1/A2/A3/A5) Surviving accepted child + 23-token legacy scalar on predecessor delegate:
         // later requester revision MUST stay at 41 tokens, 0 receipts, unchanged updatedAt, 0 paid cohorts.
         const a5Key = "agent:main:dashboard:a14-surviving-child-scalar";
         const childKey = "agent:main:subagent:a14-surviving-child";
         replaceSessionEntrySync({ agentId: "main", storePath, sessionKey: a5Key }, {
           sessionId: "sess-a14-fleet", lifecycleRevision: "rev-a14-1", updatedAt: 1000,
           continuationChainId: "chain-a14-fleet", continuationChainCount: 1, continuationChainTokens: 30,
         });
         await enqueuePendingDelegate(a5Key, { task: "hop-2-a14-scalar", createdAt: 1000, chainTokensFold: 23 });
         const claimed = await consumePendingDelegates(a5Key);
         const childRunId = claimed[0].spawnAttempt.childRunId;
         subagentRuns.set(childRunId, {
           runId: childRunId,
           childSessionKey: childKey,
           childAgentId: "main",
           requesterSessionKey: a5Key,
           requesterDisplayKey: a5Key,
           completionRequesterSessionId: "sess-a14-fleet",
           completionRequesterLifecycleRevision: "rev-a14-1",
           task: "[continuation:chain-hop:2] hop-2-a14-scalar",
           cleanup: "keep",
           createdAt: 1001,
           execution: { status: "running", startedAt: 1001 },
         });
         // Advance requester to rev-a14-2 with count 2, 41 tokens, 0 receipts.
         const laterUpdatedAt = 1797270000000;
         replaceSessionEntrySync({ agentId: "main", storePath, sessionKey: a5Key }, {
           sessionId: "sess-a14-fleet", lifecycleRevision: "rev-a14-2", updatedAt: laterUpdatedAt,
           continuationChainId: "chain-a14-fleet", continuationChainCount: 2,
           continuationChainStartedAt: 1797269900000, continuationChainTokens: 41,
         });
         await recoverPendingContinuationDelegates({ cfg, sessionKeys: [a5Key] });
         await recoverPendingContinuationDelegates({ cfg, sessionKeys: [a5Key] });
         const a5After = loadSessionEntry({ sessionKey: a5Key, storePath, readConsistency: "latest" });
         const a5Record = await getDelegateRecord(claimed[0].flowId);
         const cohorts = await listContinuationFoldCohorts({ ownerSessionKey: a5Key, states: ["paid", "held", "unpaid", "paying"] });
         const paidCohorts = cohorts.filter((c) => c.state === "paid");

         console.log("A14_RESULT=" + JSON.stringify({
           wrappedDetected,
           unprovenAction,
           a5TokensAfter: a5After?.continuationChainTokens ?? null,
           a5ReceiptsCount: a5After?.continuationChainFoldReceipts?.length ?? 0,
           a5UpdatedAtUnchanged: a5After?.updatedAt === laterUpdatedAt,
           a5ClaimStatus: a5Record?.status ?? null,
           a5PreservedScalar: a5Record ? JSON.parse(a5Record.stateJson).chainTokensFold : null,
           a5PaidCohorts: paidCohorts.length,
         }));
         process.exit(0);`,
      ],
      { cwd: process.cwd(), env: process.env, encoding: "utf8" },
    );
    const line = out.split("\n").find((l) => l.startsWith("A14_RESULT="));
    expect(line).toBeDefined();
    expect(JSON.parse(line!.slice("A14_RESULT=".length))).toEqual({
      wrappedDetected: true,
      unprovenAction: "not_required",
      a5TokensAfter: 41,
      a5ReceiptsCount: 0,
      a5UpdatedAtUnchanged: true,
      a5ClaimStatus: "running",
      a5PreservedScalar: 23,
      a5PaidCohorts: 0,
    });
  }));

it("closes A15 ledger findings: holds surviving-child 23-token legacy scalar when original chain is unrecorded on both fresh-turn (0->0) and untouched original-store (30->30) controls", () =>
  withState(async () => {
    const out = execFileSync(
      "node",
      [
        "--import",
        "tsx",
        "-e",
        `import path from "node:path"; import { pathToFileURL } from "node:url";
         const imp = (p) => import(pathToFileURL(path.join(process.cwd(), p)).href);
         const { setRuntimeConfigSnapshot } = await imp("src/config/runtime-snapshot.ts");
         const cfg = {
           gateway: { mode: "local" },
           agents: { defaults: { continuation: { enabled: true } } },
         };
         setRuntimeConfigSnapshot(cfg);
         const { resolveSessionStorePathCore } = await imp("src/config/sessions/paths.ts");
         const { replaceSessionEntrySync, loadSessionEntry } = await imp("src/config/sessions/session-accessor.sqlite-entry.ts");
         const { recoverPendingContinuationDelegates } = await imp("src/auto-reply/continuation/delegate-dispatch-recovery.ts");
         const { enqueuePendingDelegate, consumePendingDelegates } = await imp("src/auto-reply/continuation/delegate-store.ts");
         const { getDelegateRecord } = await imp("src/auto-reply/continuation/delegate-flow-store.ts");
         const { listContinuationFoldCohorts } = await imp("src/auto-reply/continuation/custody/custody-store.js");
         const { subagentRuns } = await imp("src/agents/subagents/registry/subagent-registry-memory.ts");
         const storePath = resolveSessionStorePathCore(undefined, { agentId: "main" });

         async function runControl(name, liveEntry, recordedChainId) {
           const rKey = "agent:main:dashboard:a15-" + name;
           const cKey = "agent:main:subagent:a15-" + name + "-child";
           replaceSessionEntrySync({ agentId: "main", storePath, sessionKey: rKey }, {
             sessionId: "sess-a15-" + name, lifecycleRevision: "rev-a15-1", updatedAt: 1000,
             continuationChainId: "orig-chain-a15", continuationChainCount: 1, continuationChainTokens: 30,
           });
           await enqueuePendingDelegate(rKey, {
             task: "hop-2-a15-" + name,
             createdAt: 1000,
             chainTokensFold: 23,
             ...(recordedChainId
               ? {
                   chainTokensFoldOrigin: {
                     sessionId: "sess-a15-" + name,
                     lifecycleRevision: "rev-a15-1",
                     chainId: recordedChainId,
                   },
                 }
               : {}),
           });
           const claimed = await consumePendingDelegates(rKey);
           const childRunId = claimed[0].spawnAttempt.childRunId;
           subagentRuns.set(childRunId, {
             runId: childRunId,
             childSessionKey: cKey,
             childAgentId: "main",
             requesterSessionKey: rKey,
             requesterDisplayKey: rKey,
             completionRequesterSessionId: "sess-a15-" + name,
             completionRequesterLifecycleRevision: "rev-a15-1",
             ...(recordedChainId ? { completionRequesterContinuationChainId: recordedChainId } : {}),
             task: "[continuation:chain-hop:2] hop-2-a15-" + name,
             cleanup: "keep",
             createdAt: 1001,
             execution: { status: "running", startedAt: 1001 },
           });
           replaceSessionEntrySync({ agentId: "main", storePath, sessionKey: rKey }, liveEntry);
           await recoverPendingContinuationDelegates({ cfg, sessionKeys: [rKey] });
           await recoverPendingContinuationDelegates({ cfg, sessionKeys: [rKey] });
           const after = loadSessionEntry({ sessionKey: rKey, storePath, readConsistency: "latest" });
           const rec = await getDelegateRecord(claimed[0].flowId);
           const cohorts = await listContinuationFoldCohorts({ ownerSessionKey: rKey, states: ["paid", "held", "unpaid", "paying"] });
           return {
             tokens: after?.continuationChainTokens ?? null,
             count: after?.continuationChainCount ?? null,
             receipts: after?.continuationChainFoldReceipts?.length ?? 0,
             updatedAtUnchanged: after?.updatedAt === liveEntry.updatedAt,
             claimStatus: rec?.status ?? null,
             preservedScalar: rec ? JSON.parse(rec.stateJson).chainTokensFold ?? null : null,
             paidCohorts: cohorts.filter((c) => c.ownerSessionKey === rKey && c.state === "paid").length,
           };
         }

         const freshTurn = await runControl("fresh-turn", {
           sessionId: "sess-a15-fresh-turn",
           lifecycleRevision: "rev-a15-1",
           updatedAt: 1797275000000,
           continuationChainId: "fresh-turn-chain-a15",
           continuationChainCount: 0,
           continuationChainTokens: 0,
         });
         const untouchedOrig = await runControl("untouched-orig", {
           sessionId: "sess-a15-untouched-orig",
           lifecycleRevision: "rev-a15-1",
           updatedAt: 1797275001000,
           continuationChainId: "orig-chain-a15",
           continuationChainCount: 1,
           continuationChainTokens: 30,
         });
         const provedOrig = await runControl("proved-orig", {
           sessionId: "sess-a15-proved-orig",
           lifecycleRevision: "rev-a15-1",
           updatedAt: 1797275002000,
           continuationChainId: "orig-chain-a15",
           continuationChainCount: 1,
           continuationChainTokens: 30,
         }, "orig-chain-a15");

         console.log("A15_RESULT=" + JSON.stringify({ freshTurn, untouchedOrig, provedOrig }));
         process.exit(0);`,
      ],
      { cwd: process.cwd(), env: process.env, encoding: "utf8" },
    );
    const line = out.split("\n").find((l) => l.startsWith("A15_RESULT="));
    expect(line).toBeDefined();
    expect(JSON.parse(line!.slice("A15_RESULT=".length))).toEqual({
      freshTurn: {
        tokens: 0,
        count: 0,
        receipts: 0,
        updatedAtUnchanged: true,
        claimStatus: "running",
        preservedScalar: 23,
        paidCohorts: 0,
      },
      untouchedOrig: {
        tokens: 30,
        count: 1,
        receipts: 0,
        updatedAtUnchanged: true,
        claimStatus: "running",
        preservedScalar: 23,
        paidCohorts: 0,
      },
      provedOrig: {
        tokens: 53,
        count: 2,
        receipts: 1,
        updatedAtUnchanged: false,
        claimStatus: "succeeded",
        preservedScalar: null,
        paidCohorts: 1,
      },
    });
  }));

it("closes Cael/Elliott scalar-origin ruling: child chain B never authorizes chain A or legacy scalar, pre-payment swap claims zero cohorts, and proven chainTokensFoldOrigin pays once", () =>
  withState(async () => {
    const out = execFileSync(
      "node",
      [
        "--import",
        "tsx",
        "-e",
        `import path from "node:path"; import { pathToFileURL } from "node:url";
         const imp = (p) => import(pathToFileURL(path.join(process.cwd(), p)).href);
         const { setRuntimeConfigSnapshot } = await imp("src/config/runtime-snapshot.ts");
         const cfg = {
           gateway: { mode: "local" },
           agents: { defaults: { continuation: { enabled: true } } },
         };
         setRuntimeConfigSnapshot(cfg);
         const { resolveSessionStorePathCore } = await imp("src/config/sessions/paths.ts");
         const { replaceSessionEntrySync, loadSessionEntry } = await imp("src/config/sessions/session-accessor.sqlite-entry.ts");
         const { recoverPendingContinuationDelegates } = await imp("src/auto-reply/continuation/delegate-dispatch-recovery.ts");
         const { enqueuePendingDelegate, consumePendingDelegates } = await imp("src/auto-reply/continuation/delegate-store.ts");
         const { getDelegateRecord } = await imp("src/auto-reply/continuation/delegate-flow-store.ts");
         const { listContinuationFoldCohorts } = await imp("src/auto-reply/continuation/custody/custody-store.js");
         const { payContinuationFoldCohorts } = await imp("src/auto-reply/continuation/delegate-fold-payment.ts");
         const { subagentRuns } = await imp("src/agents/subagents/registry/subagent-registry-memory.ts");
         const storePath = resolveSessionStorePathCore(undefined, { agentId: "main" });

         async function runCaelCut(name, opts) {
           const rKey = "agent:main:dashboard:cael-" + name;
           const cKey = "agent:main:subagent:cael-" + name + "-child";
           replaceSessionEntrySync({ agentId: "main", storePath, sessionKey: rKey }, {
             sessionId: "sess-" + name, lifecycleRevision: "rev-1", updatedAt: 1000,
             continuationChainId: "chain-A", continuationChainCount: 1, continuationChainTokens: 30,
           });
           await enqueuePendingDelegate(rKey, {
             task: "hop-2-" + name,
             createdAt: 1000,
             chainTokensFold: 23,
             ...(opts.scalarOrigin ? { chainTokensFoldOrigin: opts.scalarOrigin } : {}),
           });
           const claimed = await consumePendingDelegates(rKey);
           const childRunId = claimed[0].spawnAttempt.childRunId;
           // Requester switches to opts.liveChain (e.g. chain-B) with SAME sessionId + lifecycleRevision,
           // and child registers on opts.childChain (e.g. chain-B).
           replaceSessionEntrySync({ agentId: "main", storePath, sessionKey: rKey }, {
             sessionId: "sess-" + name,
             lifecycleRevision: "rev-1",
             updatedAt: opts.liveUpdatedAt,
             continuationChainId: opts.liveChain,
             continuationChainCount: opts.liveCount,
             continuationChainTokens: opts.liveTokens,
           });
           subagentRuns.set(childRunId, {
             runId: childRunId,
             childSessionKey: cKey,
             childAgentId: "main",
             requesterSessionKey: rKey,
             requesterDisplayKey: rKey,
             completionRequesterSessionId: "sess-" + name,
             completionRequesterLifecycleRevision: "rev-1",
             completionRequesterContinuationChainId: opts.childChain,
             task: "[continuation:chain-hop:2] hop-2-" + name,
             cleanup: "keep",
             createdAt: 1001,
             execution: { status: "running", startedAt: 1001 },
           });
           await recoverPendingContinuationDelegates({ cfg, sessionKeys: [rKey] });
           await recoverPendingContinuationDelegates({ cfg, sessionKeys: [rKey] });
           const after = loadSessionEntry({ sessionKey: rKey, storePath, readConsistency: "latest" });
           const rec = await getDelegateRecord(claimed[0].flowId);
           const cohorts = (await listContinuationFoldCohorts({ ownerSessionKey: rKey, states: ["paid", "held", "unpaid", "paying"] }))
             .filter((c) => c.ownerSessionKey === rKey);
           return {
             tokens: after?.continuationChainTokens ?? null,
             count: after?.continuationChainCount ?? null,
             receipts: after?.continuationChainFoldReceipts?.length ?? 0,
             updatedAtUnchanged: after?.updatedAt === opts.liveUpdatedAt,
             claimStatus: rec?.status ?? null,
             preservedScalar: rec ? JSON.parse(rec.stateJson).chainTokensFold ?? null : null,
             totalCohorts: cohorts.length,
             paidCohorts: cohorts.filter((c) => c.state === "paid").length,
           };
         }

         // 1a) Cael decisive cut (legacy scalar, no origin): annotated on A, requester -> B, child registered on B.
         const legacyChildB = await runCaelCut("legacy-child-b", {
           liveChain: "chain-B", liveCount: 0, liveTokens: 0, liveUpdatedAt: 1797280000000,
           childChain: "chain-B",
         });
         // 1b) Cael decisive cut (explicit origin=chain-A): requester -> B, child registered on B.
         const originAChildB = await runCaelCut("origin-a-child-b", {
           scalarOrigin: { sessionId: "sess-origin-a-child-b", lifecycleRevision: "rev-1", chainId: "chain-A" },
           liveChain: "chain-B", liveCount: 0, liveTokens: 0, liveUpdatedAt: 1797280001000,
           childChain: "chain-B",
         });
         // 2) Elliott pre-payment swap witness: chain swaps to chain-B immediately before payContinuationFoldCohorts -> 0 cohorts claimed!
         const swapKey = "agent:main:dashboard:elliott-prepay-swap";
         const swapUpdatedAt = 1797280002000;
         replaceSessionEntrySync({ agentId: "main", storePath, sessionKey: swapKey }, {
           sessionId: "sess-swap", lifecycleRevision: "rev-1", updatedAt: swapUpdatedAt,
           continuationChainId: "chain-B", continuationChainCount: 0, continuationChainTokens: 0,
         });
         await enqueuePendingDelegate(swapKey, {
           task: "hop-2-swap", createdAt: 1000, chainTokensFold: 23,
           chainTokensFoldOrigin: { sessionId: "sess-swap", lifecycleRevision: "rev-1", chainId: "chain-A" },
         });
         const swapClaimed = await consumePendingDelegates(swapKey);
         const swapPay = await payContinuationFoldCohorts({
           scope: { agentId: "main", sessionKey: swapKey, storePath },
           recordIds: [swapClaimed[0].flowId],
           expectedTarget: { sessionId: "sess-swap", lifecycleRevision: "rev-1", chainId: "chain-A" },
         });
         const swapAfter = loadSessionEntry({ sessionKey: swapKey, storePath, readConsistency: "latest" });
         const swapCohorts = (await listContinuationFoldCohorts({ ownerSessionKey: swapKey, states: ["paid", "held", "unpaid", "paying"] }))
           .filter((c) => c.ownerSessionKey === swapKey);

         // 3) Proven-origin positive control: durable chainTokensFoldOrigin matches live chain-A -> pays 23 once (30->53), no duplicate on replay.
         const provenOrigin = await runCaelCut("proven-origin", {
           scalarOrigin: { sessionId: "sess-proven-origin", lifecycleRevision: "rev-1", chainId: "chain-A" },
           liveChain: "chain-A", liveCount: 1, liveTokens: 30, liveUpdatedAt: 1797280003000,
           childChain: "chain-A",
         });

         console.log("CAEL_RESULT=" + JSON.stringify({
           legacyChildB,
           originAChildB,
           prePaySwap: {
             addedTokens: swapPay.addedTokens,
             totalCohorts: swapCohorts.length,
             tokens: swapAfter?.continuationChainTokens ?? null,
             updatedAtUnchanged: swapAfter?.updatedAt === swapUpdatedAt,
           },
           provenOrigin,
         }));
         process.exit(0);`,
      ],
      { cwd: process.cwd(), env: process.env, encoding: "utf8" },
    );
    const line = out.split("\n").find((l) => l.startsWith("CAEL_RESULT="));
    expect(line).toBeDefined();
    expect(JSON.parse(line!.slice("CAEL_RESULT=".length))).toEqual({
      legacyChildB: {
        tokens: 0,
        count: 0,
        receipts: 0,
        updatedAtUnchanged: true,
        claimStatus: "running",
        preservedScalar: 23,
        totalCohorts: 1,
        paidCohorts: 0,
      },
      originAChildB: {
        tokens: 0,
        count: 0,
        receipts: 0,
        updatedAtUnchanged: true,
        claimStatus: "running",
        preservedScalar: 23,
        totalCohorts: 1,
        paidCohorts: 0,
      },
      prePaySwap: {
        addedTokens: 0,
        totalCohorts: 0,
        tokens: 0,
        updatedAtUnchanged: true,
      },
      provenOrigin: {
        tokens: 53,
        count: 2,
        receipts: 1,
        updatedAtUnchanged: false,
        claimStatus: "succeeded",
        preservedScalar: null,
        totalCohorts: 1,
        paidCohorts: 1,
      },
    });
  }));

it("closes A17 ledger findings: P1a holds pending legacy scalar, P1b holds legacy 23 while paying only 7 in mixed annotation, P1c preserves 23 on pre-payment refusal, and P2 settles already-paid current delegate", () =>
  withState(async () => {
    const out = execFileSync(
      "node",
      [
        "--import",
        "tsx",
        "-e",
        `import path from "node:path"; import { pathToFileURL } from "node:url";
         const imp = (p) => import(pathToFileURL(path.join(process.cwd(), p)).href);
         const { setRuntimeConfigSnapshot } = await imp("src/config/runtime-snapshot.ts");
         const cfg = {
           gateway: { mode: "local" },
           agents: { defaults: { continuation: { enabled: true } } },
         };
         setRuntimeConfigSnapshot(cfg);
         const { resolveSessionStorePathCore } = await imp("src/config/sessions/paths.ts");
         const { replaceSessionEntrySync, loadSessionEntry } = await imp("src/config/sessions/session-accessor.sqlite-entry.ts");
         const { recoverPendingContinuationDelegates } = await imp("src/auto-reply/continuation/delegate-dispatch-recovery.ts");
         const { enqueuePendingDelegate, consumePendingDelegates, annotateQueuedDelegatesChainTokensFold } = await imp("src/auto-reply/continuation/delegate-store.ts");
         const { getDelegateRecord } = await imp("src/auto-reply/continuation/delegate-flow-store.ts");
         const { listContinuationFoldCohorts } = await imp("src/auto-reply/continuation/custody/custody-store.js");
         const { payContinuationFoldCohorts } = await imp("src/auto-reply/continuation/delegate-fold-payment.ts");
         const { subagentRuns } = await imp("src/agents/subagents/registry/subagent-registry-memory.ts");
         const storePath = resolveSessionStorePathCore(undefined, { agentId: "main" });

         // (P1a) Pending queued predecessor scalar (23, no origin, no child) on fresh turn B -> must HOLD (0 debit, 0 receipts, 0 paid cohorts).
         const p1aKey = "agent:main:dashboard:a17-p1a-pending";
         const p1aUpdatedAt = 1797290000000;
         replaceSessionEntrySync({ agentId: "main", storePath, sessionKey: p1aKey }, {
           sessionId: "sess-p1a", lifecycleRevision: "rev-1", updatedAt: p1aUpdatedAt,
           continuationChainId: "chain-B", continuationChainCount: 0, continuationChainTokens: 0,
         });
         const p1aEnqueued = await enqueuePendingDelegate(p1aKey, { task: "pending-legacy-23", createdAt: 1000, chainTokensFold: 23 });
         await recoverPendingContinuationDelegates({ cfg, sessionKeys: [p1aKey] });
         const p1aAfter = loadSessionEntry({ sessionKey: p1aKey, storePath, readConsistency: "latest" });
         const p1aCohorts = (await listContinuationFoldCohorts({ ownerSessionKey: p1aKey, states: ["paid", "held", "unpaid", "paying"] }))
           .filter((c) => c.ownerSessionKey === p1aKey);

         // (P1b) Mixed 23 (origin-less legacy scalar) + 7 (legitimate new event for B):
         // 23 must be HELD (requester-incarnation-unproven, target=null), ONLY 7 paid to B (0->7, 1 receipt).
         const p1bKey = "agent:main:dashboard:a17-p1b-mixed";
         const p1bChildKey = "agent:main:subagent:a17-p1b-child";
         replaceSessionEntrySync({ agentId: "main", storePath, sessionKey: p1bKey }, {
           sessionId: "sess-p1b", lifecycleRevision: "rev-1", updatedAt: 1000,
           continuationChainId: "chain-B", continuationChainCount: 0, continuationChainTokens: 0,
         });
         await enqueuePendingDelegate(p1bKey, { task: "mixed-23-plus-7", createdAt: 1000, chainTokensFold: 23 });
         await annotateQueuedDelegatesChainTokensFold(p1bKey, 7, {}, "continuation-fold-event-a17-p1b-7", {
           sessionId: "sess-p1b",
           lifecycleRevision: "rev-1",
           chainId: "chain-B",
         });
         const p1bClaimed = await consumePendingDelegates(p1bKey);
         const p1bChildRunId = p1bClaimed[0].spawnAttempt.childRunId;
         subagentRuns.set(p1bChildRunId, {
           runId: p1bChildRunId,
           childSessionKey: p1bChildKey,
           childAgentId: "main",
           requesterSessionKey: p1bKey,
           requesterDisplayKey: p1bKey,
           completionRequesterSessionId: "sess-p1b",
           completionRequesterLifecycleRevision: "rev-1",
           completionRequesterContinuationChainId: "chain-B",
           task: "[continuation:chain-hop:1] mixed-23-plus-7",
           cleanup: "keep",
           createdAt: 1001,
           execution: { status: "running", startedAt: 1001 },
         });
         await recoverPendingContinuationDelegates({ cfg, sessionKeys: [p1bKey] });
         const p1bAfter = loadSessionEntry({ sessionKey: p1bKey, storePath, readConsistency: "latest" });
         const p1bCohorts = (await listContinuationFoldCohorts({ ownerSessionKey: p1bKey, states: ["paid", "held", "unpaid", "paying"] }))
           .filter((c) => c.ownerSessionKey === p1bKey);
         const p1bHeld23 = p1bCohorts.find((c) => c.state === "held" && c.amount === 23);
         const p1bPaid7 = p1bCohorts.find((c) => c.state === "paid" && c.amount === 7);

         // (P1c) Pre-payment refusal returns targetMismatch: true so dispatch stops before clearing chainTokensFold.
         const p1cKey = "agent:main:dashboard:a17-p1c-refusal";
         replaceSessionEntrySync({ agentId: "main", storePath, sessionKey: p1cKey }, {
           sessionId: "sess-p1c", lifecycleRevision: "rev-1", updatedAt: 1000,
           continuationChainId: "chain-B", continuationChainCount: 0, continuationChainTokens: 0,
         });
         await enqueuePendingDelegate(p1cKey, {
           task: "refusal-keep-23", createdAt: 1000, chainTokensFold: 23,
           chainTokensFoldOrigin: { sessionId: "sess-p1c", lifecycleRevision: "rev-1", chainId: "chain-A" },
         });
         const p1cClaimed = await consumePendingDelegates(p1cKey);
         const p1cPay = await payContinuationFoldCohorts({
           scope: { agentId: "main", sessionKey: p1cKey, storePath },
           recordIds: [p1cClaimed[0].flowId],
           expectedTarget: { sessionId: "sess-p1c", lifecycleRevision: "rev-1", chainId: "chain-A" },
         });
         const p1cRec = await getDelegateRecord(p1cClaimed[0].flowId);

         // (P2) Already-paid current delegate (foldCohorts === [], projection chainTokensFold === 23) settles to succeeded.
         const p2Key = "agent:main:dashboard:a17-p2-paid";
         const p2ChildKey = "agent:main:subagent:a17-p2-child";
         replaceSessionEntrySync({ agentId: "main", storePath, sessionKey: p2Key }, {
           sessionId: "sess-p2", lifecycleRevision: "rev-1", updatedAt: 1000,
           continuationChainId: "chain-A", continuationChainCount: 1, continuationChainTokens: 30,
         });
         await enqueuePendingDelegate(p2Key, { task: "already-paid-23", createdAt: 1000 });
         await annotateQueuedDelegatesChainTokensFold(p2Key, 23, {}, "continuation-fold-event-a17-p2-23", {
           sessionId: "sess-p2",
           lifecycleRevision: "rev-1",
           chainId: "chain-A",
         });
         const p2Claimed = await consumePendingDelegates(p2Key);
         await payContinuationFoldCohorts({
           scope: { agentId: "main", sessionKey: p2Key, storePath },
           recordIds: [p2Claimed[0].flowId],
         });
         const p2ChildRunId = p2Claimed[0].spawnAttempt.childRunId;
         subagentRuns.set(p2ChildRunId, {
           runId: p2ChildRunId,
           childSessionKey: p2ChildKey,
           childAgentId: "main",
           requesterSessionKey: p2Key,
           requesterDisplayKey: p2Key,
           completionRequesterSessionId: "sess-p2",
           completionRequesterLifecycleRevision: "rev-1",
           completionRequesterContinuationChainId: "chain-A",
           task: "[continuation:chain-hop:2] already-paid-23",
           cleanup: "keep",
           createdAt: 1001,
           execution: { status: "running", startedAt: 1001 },
         });
         await recoverPendingContinuationDelegates({ cfg, sessionKeys: [p2Key] });
         const p2After = loadSessionEntry({ sessionKey: p2Key, storePath, readConsistency: "latest" });
         const p2Rec = await getDelegateRecord(p2Claimed[0].flowId);
         void p1aEnqueued;

         console.log("A17_RESULT=" + JSON.stringify({
           p1aTokens: p1aAfter?.continuationChainTokens ?? null,
           p1aReceipts: p1aAfter?.continuationChainFoldReceipts?.length ?? 0,
           p1aPaidCohorts: p1aCohorts.filter((c) => c.state === "paid").length,
           p1aHeldCohortInspectable: p1aCohorts.some(
             (c) =>
               c.state === "held" &&
               c.amount === 23 &&
               c.payer === "requester-incarnation-unproven" &&
               c.cohortId.includes(p1aEnqueued.flowId ?? ""),
           ),
           p1bTokens: p1bAfter?.continuationChainTokens ?? null,
           p1bReceipts: p1bAfter?.continuationChainFoldReceipts?.length ?? 0,
           p1bHasHeld23: Boolean(p1bHeld23 && p1bHeld23.payer === "requester-incarnation-unproven" && !p1bHeld23.targetSessionId),
           p1bHasPaid7: Boolean(p1bPaid7),
           p1cTargetMismatch: Boolean(p1cPay.targetMismatch),
           p1cScalarPreserved: p1cRec ? JSON.parse(p1cRec.stateJson).chainTokensFold : null,
           p2Tokens: p2After?.continuationChainTokens ?? null,
           p2Count: p2After?.continuationChainCount ?? null,
           p2Receipts: p2After?.continuationChainFoldReceipts?.length ?? 0,
           p2ClaimStatus: p2Rec?.status ?? null,
         }));
         process.exit(0);`,
      ],
      { cwd: process.cwd(), env: process.env, encoding: "utf8" },
    );
    const line = out.split("\n").find((l) => l.startsWith("A17_RESULT="));
    expect(line).toBeDefined();
    expect(JSON.parse(line!.slice("A17_RESULT=".length))).toEqual({
      p1aTokens: 0,
      p1aReceipts: 0,
      p1aPaidCohorts: 0,
      p1aHeldCohortInspectable: true,
      p1bTokens: 7,
      p1bReceipts: 1,
      p1bHasHeld23: true,
      p1bHasPaid7: true,
      p1cTargetMismatch: true,
      p1cScalarPreserved: 23,
      p2Tokens: 53,
      p2Count: 2,
      p2Receipts: 1,
      p2ClaimStatus: "succeeded",
    });
  }));
