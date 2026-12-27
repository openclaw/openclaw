import fs from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import { prepareAgentRunTerminalReply } from "../../agents/agent-run-terminal-reply.js";
import { parseCliOutput } from "../../agents/cli-output.js";
import { createGeminiBackend } from "../../agents/cli-output.test-helpers.js";
import { observeCandidateGoalUsage } from "../../agents/embedded-agent-runner/run-entry-goal-usage.js";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../../config/runtime-snapshot.js";
import { SESSION_TOTAL_TOKENS_VERSION, type SessionEntry } from "../../config/sessions.js";
import { captureSessionGoalBudget } from "../../config/sessions/goals-transitions.js";
import { createSessionGoal } from "../../config/sessions/goals.js";
import * as sessionAccessor from "../../config/sessions/session-accessor.js";
import { memorySessionActorOwners } from "../../config/sessions/session-actor-memory-owner.js";
import type { InternalSessionEntry } from "../../config/sessions/types.js";
import { createReplyOperation, type ReplyOperation } from "../../sessions/session-controller.js";
import { captureSessionTarget } from "../../sessions/session-controller.target.js";
import { disposeOpenClawAgentDatabaseByPath } from "../../state/openclaw-agent-db-disposal.js";
import {
  getOpenClawAgentDatabaseIfOpen,
  openOpenClawAgentDatabase,
} from "../../state/openclaw-agent-db.js";
import { resolveIncognitoOpenClawAgentSqlitePath } from "../../state/openclaw-agent-db.paths.js";
import { getReplyPayloadMetadata, isReplyPayloadTerminalContent } from "../reply-payload.js";
import { recordTurnCompaction } from "./agent-runner-compaction-accounting.js";
import { useReplyAccountingDatabase } from "./agent-runner-delivery-suite.test-support.js";
import {
  agentAccountingPersistenceDiagnostic as diagnostic,
  createAgentAccountingPersistenceFixture,
  observeCompletionCommands,
  withAccountingProvider,
} from "./agent-runner-result-accounting.persistence.test-support.js";
import { registerAccountingReplacementRaceCases } from "./agent-runner-result-accounting.replacement.cases.js";
import { finalizeReplyAgentRun } from "./agent-runner-result.js";
import { createFollowupRunner } from "./followup-runner.js";
import * as followupExecution from "./followup-turn-execution.js";
import { isAutomaticSuccessorCurrent } from "./goal-continuation.js";
import * as followupAdmission from "./reply-agent-turn-preparation.js";
import { incrementCompactionCount } from "./session-updates.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const turnUsage = Object.freeze({ input: 120, output: 8 });
const persistedTurnUsage = { inputTokens: 120, outputTokens: 8 };
const operations: ReplyOperation[] = [];
let fixtureSequence = 0;
const database = useReplyAccountingDatabase();
afterEach(() => {
  for (const operation of operations.splice(0)) {
    operation.complete();
  }
});
async function createFixture(
  options: Partial<Parameters<typeof createAgentAccountingPersistenceFixture>[0]> = {},
) {
  return createAgentAccountingPersistenceFixture({
    storePath: database.storePath,
    root: options.root ?? tempDirs.make("openclaw-context-pressure-"),
    fixtureId: ++fixtureSequence,
    registerOperation: (operation) => operations.push(operation),
    ...options,
  });
}

type Fixture = Awaited<ReturnType<typeof createFixture>>;
function setTerminalReply(
  { context }: Fixture,
  kind: "NO_REPLY" | "empty" | "hook_block",
  expectation: "required" | "optional",
  message = "blocked",
) {
  context.followupRun.run.terminalReplyExpectation = expectation;
  context.execution.result.payloads = [];
  context.execution.result.meta.terminalReply = prepareAgentRunTerminalReply({
    rawText: kind === "NO_REPLY" ? "NO_REPLY" : "",
  }).terminalReply;
  if (kind === "NO_REPLY") {
    context.execution.result.meta.finalAssistantRawText = "NO_REPLY";
  } else if (kind === "hook_block") {
    context.execution.result.meta.error = { kind: "hook_block", message };
  }
}

it("charges a budgeted Goal once per settled turn even when context stays flat", async () => {
  const fixture = await createFixture();
  const { context } = fixture;
  const sessionKey = context.sessionKey!;
  await fixture.patch({
    totalTokens: 20_000,
    totalTokensFresh: true,
    totalTokensVersion: SESSION_TOTAL_TOKENS_VERSION,
  });
  const goal = await createSessionGoal({
    storePath: context.storePath,
    sessionKey,
    objective: "Index poems",
    tokenBudget: 100_000,
  });
  const continuation = { goalId: goal.id, sessionId: fixture.sessionId };
  fixture.setMeta({
    agentHarnessId: "openclaw",
    usage: { input: 40_000, output: 5_000 },
    lastCallUsage: { input: 15_000, output: 5_000 },
  });
  observeCandidateGoalUsage(context.execution, {
    runtime: "openclaw",
    cli: false,
    meta: context.execution.result.meta,
  });
  const settle = () => withAccountingProvider(() => finalizeReplyAgentRun(context));

  for (const [index, spent] of [45_000, 90_000, 135_000].entries()) {
    if (index > 0) {
      context.replyOperation.complete();
      context.replyOperation = createReplyOperation({
        target: captureSessionTarget({
          storeScope: context.storePath,
          sessionKey,
          incarnation: fixture.sessionId,
        }),
        sessionId: fixture.sessionId,
        sessionKey,
        resetTriggered: false,
      });
      operations.push(context.replyOperation);
      context.replyOperation.setPhase("running");
    }
    context.runId = "poems-" + index;
    context.activeSessionEntry = await fixture.patch({ activeWriterRunId: context.runId });
    context.admittedGoalBudget = captureSessionGoalBudget(context.activeSessionEntry.goal);
    await settle();
    const row = fixture.read();
    expect(row).toMatchObject({ totalTokens: 20_000, totalTokensFresh: true });
    expect(row?.goal?.tokensUsed).toBe(spent);
    expect(isAutomaticSuccessorCurrent({ goalContinuation: continuation }, row)).toBe(
      spent < 100_000,
    );
    if (index === 0) {
      await settle();
      expect(fixture.read()?.goal?.tokensUsed).toBe(spent);
    }
  }
  expect(fixture.read()?.goal?.status).toBe("budget_limited");
});

it.each([
  [undefined, "usage_limited"],
  [{ cost: { total: 0.1 }, usageReport: { state: "available" } }, "usage_limited"],
  [
    {
      contextUsage: { state: "available", promptTokens: 20, totalTokens: 20 },
      usageReport: { state: "available" },
    },
    "usage_limited",
  ],
  [{ total: 0, usageReport: { state: "available" } }, "active"],
] as const)("distinguishes unavailable usage from measured zero (%s)", async (usage, status) => {
  const fixture = await createFixture();
  const { context } = fixture;
  const goal = await createSessionGoal({
    storePath: context.storePath,
    sessionKey: context.sessionKey!,
    objective: "Index poems",
    tokenBudget: 100_000,
  });
  context.admittedGoalBudget = captureSessionGoalBudget(goal);
  fixture.setMeta({ agentHarnessId: "openclaw", usage, lastCallUsage: { input: 20_000 } });
  observeCandidateGoalUsage(context.execution, {
    runtime: "openclaw",
    cli: false,
    meta: context.execution.result.meta,
  });
  await withAccountingProvider(() => finalizeReplyAgentRun(context));
  const row = fixture.read();
  expect(row?.goal).toMatchObject({ status, tokensUsed: 0 });
  expect(
    isAutomaticSuccessorCurrent(
      { goalContinuation: { goalId: goal.id, sessionId: fixture.sessionId } },
      row,
    ),
  ).toBe(status === "active");
});

it.each([true, false])(
  "records missing usage after a failed turn only when the provider started (%s)",
  async (providerStarted) => {
    const fixture = await createFixture();
    const { context } = fixture;
    const goal = await createSessionGoal({
      storePath: context.storePath,
      sessionKey: context.sessionKey!,
      objective: "Index poems",
      tokenBudget: 100_000,
    });
    context.admittedGoalBudget = captureSessionGoalBudget(goal);
    fixture.setMeta({ agentHarnessId: "openclaw", usage: undefined });
    context.execution = { ...context.execution, status: "failed" };
    context.execution.result.meta.providerStarted = providerStarted;
    observeCandidateGoalUsage(context.execution, {
      runtime: "openclaw",
      cli: false,
      meta: context.execution.result.meta,
    });
    await withAccountingProvider(() => finalizeReplyAgentRun(context));
    expect(fixture.read()?.goal).toMatchObject({
      status: providerStarted ? "usage_limited" : "active",
      tokensUsed: 0,
    });
  },
);

it("records why a budgeted Goal stops after an unmetered CLI fallback", async () => {
  const fixture = await createFixture();
  const { context } = fixture;
  const goal = await createSessionGoal({
    storePath: context.storePath,
    sessionKey: context.sessionKey!,
    objective: "Index poems",
    tokenBudget: 100_000,
  });
  context.admittedGoalBudget = captureSessionGoalBudget(goal);
  fixture.setMeta({ usage: undefined, lastCallUsage: { input: 40_000 } });
  context.execution.result.meta.executionTrace = { runner: "cli", fallbackUsed: true };
  context.execution.result.meta.stopReason = "end_turn";
  observeCandidateGoalUsage(context.execution, {
    runtime: "openclaw",
    cli: true,
    meta: context.execution.result.meta,
  });
  setRuntimeConfigSnapshot(context.cfg);
  try {
    await withAccountingProvider(() => finalizeReplyAgentRun(context));
  } finally {
    clearRuntimeConfigSnapshot();
  }
  const row = fixture.read();
  expect(row).toMatchObject({
    goal: {
      id: goal.id,
      status: "usage_limited",
      tokensUsed: 0,
      lastStatusNote: expect.stringContaining("resum"),
    },
  });
  expect(
    isAutomaticSuccessorCurrent(
      { goalContinuation: { goalId: goal.id, sessionId: fixture.sessionId } },
      row,
    ),
  ).toBe(false);
});

it("meters a budgeted Goal from usage a CLI backend reports", async () => {
  const fixture = await createFixture();
  const { context } = fixture;
  const sessionKey = context.sessionKey!;
  const goal = await createSessionGoal({
    storePath: context.storePath,
    sessionKey,
    objective: "Index poems",
    tokenBudget: 100_000,
  });
  fixture.setMeta({
    usage: { input: 15_000, output: 5_000 },
    diagnosticUsage: { input: 40_000, output: 5_000, total: 0 },
  });
  context.execution.result.meta.executionTrace = { runner: "cli", fallbackUsed: false };
  observeCandidateGoalUsage(context.execution, {
    runtime: "openclaw",
    cli: true,
    meta: context.execution.result.meta,
  });
  setRuntimeConfigSnapshot(context.cfg);
  try {
    for (const [index, spent] of [45_000, 90_000, 135_000].entries()) {
      if (index > 0) {
        context.replyOperation.complete();
        context.replyOperation = createReplyOperation({
          target: captureSessionTarget({
            storeScope: context.storePath,
            sessionKey,
            incarnation: fixture.sessionId,
          }),
          sessionId: fixture.sessionId,
          sessionKey,
          resetTriggered: false,
        });
        operations.push(context.replyOperation);
        context.replyOperation.setPhase("running");
      }
      context.runId = "cli-poems-" + index;
      context.activeSessionEntry = await fixture.patch({ activeWriterRunId: context.runId });
      context.admittedGoalBudget = captureSessionGoalBudget(context.activeSessionEntry.goal);
      await withAccountingProvider(() => finalizeReplyAgentRun(context));
      const row = fixture.read();
      expect(row?.goal).toMatchObject({ id: goal.id, tokensUsed: spent });
      expect(
        isAutomaticSuccessorCurrent(
          { goalContinuation: { goalId: goal.id, sessionId: fixture.sessionId } },
          row,
        ),
      ).toBe(spent < 100_000);
    }
  } finally {
    clearRuntimeConfigSnapshot();
  }
  expect(fixture.read()?.goal?.status).toBe("budget_limited");
});

it.each([
  { name: "zero", stats: { total_tokens: 0 }, tokens: 0 },
  { name: "partial", stats: { output_tokens: 5 }, tokens: undefined },
  { name: "complete", stats: { input_tokens: 9, output_tokens: 3 }, tokens: 12 },
  { name: "missing", stats: {}, tokens: undefined },
  { name: "context only", stats: undefined, tokens: undefined },
])("settles a reply Goal from Gemini $name", async ({ stats, tokens }) => {
  const fixture = await createFixture();
  const { context } = fixture;
  const goal = await createSessionGoal({
    storePath: context.storePath,
    sessionKey: context.sessionKey!,
    objective: "Check parsed usage",
    tokenBudget: 10,
  });
  context.admittedGoalBudget = captureSessionGoalBudget(goal);
  const output = stats
    ? parseCliOutput({
        raw: JSON.stringify({ type: "result", status: "success", result: "done", stats }),
        backend: createGeminiBackend(),
        providerId: "google-gemini-cli",
        outputMode: "jsonl",
      })
    : { usage: { input: 9, output: 3 }, diagnosticUsage: undefined };
  fixture.setMeta({ usage: output.usage, diagnosticUsage: output.diagnosticUsage });
  context.execution.result.meta.executionTrace = { runner: "cli", fallbackUsed: false };
  context.execution.result.meta.providerStarted = true;
  observeCandidateGoalUsage(context.execution, {
    runtime: "openclaw",
    cli: true,
    meta: context.execution.result.meta,
  });
  setRuntimeConfigSnapshot(context.cfg);
  try {
    await withAccountingProvider(() => finalizeReplyAgentRun(context));
  } finally {
    clearRuntimeConfigSnapshot();
  }
  expect(fixture.read()?.goal).toMatchObject({
    id: goal.id,
    tokensUsed: tokens ?? 0,
    status: tokens === undefined ? "usage_limited" : tokens >= 10 ? "budget_limited" : "active",
  });
});

it.each(["foreground", "queued"] as const)(
  "settles earlier private usage after a preflight winner: %s",
  async (mode) => {
    const fixture = await createFixture();
    const { context, turn } = fixture;
    const goal = await createSessionGoal({
      storePath: context.storePath,
      sessionKey: context.sessionKey!,
      objective: "Retain earlier work",
      tokenBudget: 10,
    });
    context.admittedGoalBudget = captureSessionGoalBudget(goal);
    context.execution.goalTokens = 12;
    fixture.setMeta({ agentHarnessId: "codex", usage: { total: 4 } });
    context.execution.result.meta.providerStarted = false;
    if (mode === "foreground") {
      await withAccountingProvider(() => finalizeReplyAgentRun(context));
    } else {
      await fixture.patch({ goal });
      turn.session.publish({ ...turn.session.current()!, goal });
      const admission = vi
        .spyOn(followupAdmission, "prepareReplyAgentTurn")
        .mockResolvedValue({ kind: "admitted", configured: undefined, turn });
      const execution = vi.spyOn(followupExecution, "executeFollowupTurn").mockResolvedValue({
        commentaryPayloadsEnabled: false,
        execution: { runId: turn.runId, outcome: context.execution },
        runStartedAt: context.runStartedAt,
        sessionCtx: {},
        pendingToolTasks: new Set(),
        progress: { drain: async () => {} },
      });
      try {
        await withAccountingProvider(() =>
          createFollowupRunner({ defaultModel: diagnostic.model, typingMode: "never" })(
            turn.queued,
          ),
        );
      } finally {
        admission.mockRestore();
        execution.mockRestore();
      }
    }
    expect(fixture.read()?.goal).toMatchObject({
      id: goal.id,
      tokensUsed: 12,
      status: "budget_limited",
    });
  },
);

async function finalizeWithMedia(fixture: Fixture, prepare: () => Promise<unknown>) {
  const { context } = fixture;
  context.execution.result.payloads = [
    { text: "done", mediaUrl: "https://example.invalid/final.png" },
  ];
  const normalizePayload = vi.fn(
    async (payload: Parameters<typeof context.replyMediaContext.normalizePayload>[0]) => {
      await prepare();
      return payload;
    },
  );
  context.replyMediaContext.normalizePayload = normalizePayload;
  await finalizeReplyAgentRun(context);
  expect(normalizePayload).toHaveBeenCalled();
}

it.each(["before-accounting", "during-payload-preparation"] as const)(
  "consolidates only the model switch present %s",
  async (when) => {
    const fixture = await createFixture();
    if (when === "before-accounting") {
      await fixture.patch({ liveModelSwitchPending: true });
    }
    await finalizeWithMedia(fixture, async () => {
      if (when === "during-payload-preparation") {
        await fixture.patch({ liveModelSwitchPending: true });
      }
    });
    expect(fixture.read()?.liveModelSwitchPending).toBe(
      when === "during-payload-preparation" ? true : undefined,
    );
  },
);

it.each([
  { started: false, tokens: undefined },
  { started: true, tokens: undefined },
  { started: false, tokens: 120 },
  { started: true, tokens: 120 },
  { started: false, tokens: 0 },
])(
  "settles rejected queued Goal work before error delivery: started=$started tokens=$tokens",
  async ({ started, tokens }) => {
    const fixture = await createFixture();
    const { context, turn } = fixture;
    const goal = await createSessionGoal({
      storePath: context.storePath,
      sessionKey: context.sessionKey!,
      objective: "Preserve failed spend",
      tokenBudget: 100,
    });
    await fixture.patch({ goal });
    turn.session.publish({ ...turn.session.current()!, goal });
    let deliveredGoal: SessionEntry["goal"];
    turn.queued.queuedFollowupReplyDisposition = {
      kind: "deliver",
      deliver: async () => {
        deliveredGoal = fixture.read()?.goal;
      },
    };
    const admission = vi
      .spyOn(followupAdmission, "prepareReplyAgentTurn")
      .mockResolvedValue({ kind: "admitted", configured: undefined, turn });
    const execution = vi.spyOn(followupExecution, "executeFollowupTurn").mockResolvedValue({
      commentaryPayloadsEnabled: false,
      execution: {
        runId: turn.runId,
        outcome: {
          kind: "rejected",
          payload: { text: "CLI failed", isError: true },
          ...(started ? { goalUsageUnavailable: true as const } : {}),
          ...(tokens !== undefined ? { goalTokens: tokens } : {}),
        },
      },
      runStartedAt: context.runStartedAt,
      sessionCtx: {},
      pendingToolTasks: new Set(),
      progress: { drain: async () => {} },
    });
    try {
      await withAccountingProvider(() =>
        createFollowupRunner({ defaultModel: diagnostic.model, typingMode: "never" })(turn.queued),
      );
      expect(deliveredGoal).toMatchObject({
        id: goal.id,
        status: started ? "usage_limited" : (tokens ?? 0) >= 100 ? "budget_limited" : "active",
        tokensUsed: started ? 0 : (tokens ?? 0),
      });
    } finally {
      admission.mockRestore();
      execution.mockRestore();
    }
  },
);

it("retains a prior unmetered attempt even when a fallback returns complete usage", async () => {
  const fixture = await createFixture();
  const { context } = fixture;
  const goal = await createSessionGoal({
    storePath: context.storePath,
    sessionKey: context.sessionKey!,
    objective: "Preserve failed spend",
    tokenBudget: 100,
  });
  context.admittedGoalBudget = captureSessionGoalBudget(goal);
  context.execution.goalUsageUnavailable = true;
  fixture.setMeta({ agentHarnessId: "openclaw", usage: { input: 10, output: 2 } });
  await withAccountingProvider(() => finalizeReplyAgentRun(context));
  expect(fixture.read()?.goal).toMatchObject({
    id: goal.id,
    status: "usage_limited",
    tokensUsed: 0,
  });
});

it("delivers an accepted rejected followup through its source", async () => {
  const fixture = await createFixture();
  const { context, turn } = fixture;
  let deliveryEntry: SessionEntry | undefined;
  const deliver = vi.fn(async () => {
    deliveryEntry = fixture.read();
  });
  turn.queued.queuedFollowupReplyDisposition = { kind: "deliver", deliver };
  const admission = vi
    .spyOn(followupAdmission, "prepareReplyAgentTurn")
    .mockResolvedValue({ kind: "admitted", configured: undefined, turn });
  const execution = vi.spyOn(followupExecution, "executeFollowupTurn").mockResolvedValue({
    commentaryPayloadsEnabled: false,
    execution: {
      runId: turn.runId,
      outcome: { kind: "rejected", payload: { text: "Accepted setup failed", isError: true } },
    },
    runStartedAt: context.runStartedAt,
    sessionCtx: {},
    pendingToolTasks: new Set(),
    progress: { drain: async () => {} },
  });
  try {
    await withAccountingProvider(() =>
      createFollowupRunner({
        defaultModel: diagnostic.model,
        typingMode: "never",
      })(turn.queued),
    );
    expect(deliver).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        payloads: [expect.objectContaining({ text: "Accepted setup failed", isError: true })],
        completion: expect.objectContaining({ kind: "failed" }),
      }),
    );
    expect(deliveryEntry?.pendingFinalDelivery).toBeUndefined();
  } finally {
    admission.mockRestore();
    execution.mockRestore();
  }
});

it.each([
  { name: "auth profile", authProfileOverride: "openai:new", authProfileOverrideSource: "user" },
  { name: "auth provenance", authProfileOverride: "openai:old", authProfileOverrideSource: "user" },
] as const)(
  "preserves a newer $name switch selected during payload preparation",
  async ({ authProfileOverride, authProfileOverrideSource }) => {
    const fixture = await createFixture();
    await fixture.patch({
      authProfileOverride: "openai:old",
      authProfileOverrideSource: "auto",
      liveModelSwitchPending: true,
    });
    await finalizeWithMedia(fixture, () =>
      fixture.patch({
        authProfileOverride,
        authProfileOverrideSource,
        liveModelSwitchPending: true,
      }),
    );
    expect(fixture.read()).toMatchObject({
      modelProvider: diagnostic.provider,
      model: diagnostic.model,
      authProfileOverride,
      authProfileOverrideSource,
      liveModelSwitchPending: true,
    });
  },
);

it("keeps incognito accounting and final custody on the retained memory owner", async () => {
  const root = tempDirs.make("openclaw-native-completion-");
  const env = { OPENCLAW_STATE_DIR: root };
  const nativePath = resolveIncognitoOpenClawAgentSqlitePath({ agentId: "main", env });
  const options = { agentId: "main", env, path: nativePath };
  try {
    const fixture = await createFixture({
      storePath: nativePath,
      incognito: true,
      root,
    });
    const owner = memorySessionActorOwners.read(options);
    expect(owner).toBeDefined();
    fixture.setMeta({ usage: turnUsage });
    const result = await finalizeReplyAgentRun(fixture.context);
    expect(result).toMatchObject({ text: "done" });
    const final = Array.isArray(result) ? result[0] : result;
    const completion = final && getReplyPayloadMetadata(final)?.pendingFinalDeliveryCompletion;
    expect(completion).toMatchObject({
      sessionId: fixture.sessionId,
      sessionKey: fixture.context.sessionKey,
      storePath: nativePath,
    });
    expect(fixture.read()).toMatchObject({
      ...persistedTurnUsage,
      pendingFinalDelivery: {
        intentId: completion?.intentId,
        text: "done",
        deliveries: [{ id: completion?.deliveryId, state: "prepared" }],
      },
    });
    expect(memorySessionActorOwners.read(options)).toBe(owner);
    expect(getOpenClawAgentDatabaseIfOpen(options)).toBeUndefined();
    expect(fs.existsSync(nativePath)).toBe(false);
  } finally {
    memorySessionActorOwners.closeDatabase(options);
  }
});

it("completes against the settled writer when the caller still has its pre-run entry", async () => {
  const fixture = await createFixture();
  fixture.context.execution.sessionWriter = {
    agentId: "main",
    storePath: database.storePath,
    sessionKey: fixture.context.sessionKey!,
    sessionId: fixture.sessionId,
    lifecycleRevision: fixture.context.activeSessionEntry!.lifecycleRevision,
    activeWriterRunId: fixture.context.runId,
  };
  Object.assign(fixture.context.activeSessionEntry!, { activeWriterRunId: undefined });

  const result = await finalizeReplyAgentRun(fixture.context);

  expect(result).toMatchObject({ text: "done" });
  expect(fixture.read()).toMatchObject({
    activeWriterRunId: fixture.context.runId,
    pendingFinalDelivery: { text: "done" },
  });
  expect(fixture.read()?.compactionCount).toBeUndefined();
});

it.each(["success", "publication-failure", "rollback"] as const)(
  "settles final accounting and delivery custody after %s",
  async (outcome) => {
    const fixture = await createFixture();
    const { context } = fixture;
    const sessionKey = context.sessionKey!;
    const settled = await fixture.patch({
      status: "done" as const,
      endedAt: 1_000,
      updatedAt: 1_000,
    });
    context.activeSessionEntry = settled;
    context.activeSessionStore![sessionKey] = settled;
    fixture.setMeta({ usage: turnUsage });
    const before = fixture.read();
    if (outcome === "publication-failure") {
      context.activeSessionStore = Object.freeze({ ...context.activeSessionStore });
    }
    const observer = observeCompletionCommands(
      outcome === "rollback"
        ? {
            beforeCommit() {
              throw new Error("synthetic completion refusal");
            },
          }
        : {},
    );
    const expected = {
      status: "done",
      endedAt: 1_000,
      updatedAt: 1_000,
      ...persistedTurnUsage,
      pendingFinalDelivery: { text: "done", deliveries: [{ state: "prepared" }] },
    };
    try {
      if (outcome === "success") {
        await finalizeReplyAgentRun(context);
      } else {
        await expect(finalizeReplyAgentRun(context)).rejects.toThrow(
          outcome === "rollback"
            ? "synthetic completion refusal"
            : /read only|readonly|extensible/i,
        );
      }
      if (outcome === "rollback") {
        expect(fixture.read()).toEqual(before);
      } else {
        expect(fixture.read()).toMatchObject(expected);
      }
      if (outcome === "success") {
        context.replyOperation.complete();
        const { storePath } = database;
        await disposeOpenClawAgentDatabaseByPath(storePath);
        openOpenClawAgentDatabase({ agentId: "main", path: storePath });
        expect(fixture.read()).toMatchObject(expected);
      }
    } finally {
      observer.restore();
    }
  },
);

it.each([
  ["typed runtime", 1_000_000, "runtime", 1_000_000, "runtime"],
  ["source-less runtime", 512_000, undefined, 512_000, "runtime"],
  ["current model lookup", undefined, undefined, 1_000, "resolved-v1"],
  ["prior context fallback", undefined, undefined, 272_000, undefined],
] as const)(
  "persists %s context provenance through completion",
  async (name, tokens, source, expected, expectedSource) => {
    const fixture = await createFixture();
    const { context, turn } = fixture;
    if (name === "prior context fallback") {
      const previous = {
        ...context.activeSessionEntry!,
        model: "old-model",
        contextTokens: 272_000,
        contextTokensSource: "resolved" as const,
      };
      await fixture.replace(previous);
      context.activeSessionEntry = previous;
      turn.session.publish(previous);
      context.followupRun.run.model = "unlisted-model";
      context.execution.resolved.model = "unlisted-model";
    }
    await fixture.account("followup", {
      model: context.execution.resolved.model,
      agentHarnessId: "context-fixture",
      contextTokens: tokens,
      contextTokensSource: source,
    });
    expect(fixture.read()).toMatchObject({
      contextTokens: expected,
      agentHarnessId: "context-fixture",
    });
    expect(fixture.read()?.contextTokensSource).toBe(expectedSource);
  },
);

it.each([
  { lane: "ordinary", field: "sessionId" },
  { lane: "ordinary", field: "lifecycleRevision" },
  { lane: "followup", field: "sessionId" },
] as const)(
  "keeps $lane diagnostic refresh inside its captured $field",
  async ({ lane, field }) => {
    const fixture = await createFixture();
    const { context, turn } = fixture;
    const original = context.activeSessionEntry!;
    const replacement = {
      ...original,
      [field]: field === "sessionId" ? `${fixture.sessionId}-replacement` : "replacement",
      updatedAt: Date.now(),
      traceLevel: "on" as const,
      pluginDebugEntries: [{ pluginId: "replacement", lines: ["🔎 REPLACEMENT_DIAGNOSTIC"] }],
    };
    Object.assign(context.followupRun.run, { traceAuthorized: true, traceLevelOverride: "on" });
    context.activeSessionStore = turn.sessionStore;
    const reader = vi
      .spyOn(sessionAccessor, "loadSessionEntryReadOnly")
      .mockReturnValue(replacement);
    try {
      const result =
        lane === "ordinary" ? await finalizeReplyAgentRun(context) : await fixture.deliverQueued();
      const text = (Array.isArray(result) ? result : [result])
        .map((payload) => payload?.text)
        .join("\n");
      expect(text).not.toContain("REPLACEMENT_DIAGNOSTIC");
    } finally {
      reader.mockRestore();
      expect(turn.session.current()).toMatchObject({
        sessionId: original.sessionId,
        lifecycleRevision: original.lifecycleRevision,
      });
    }
  },
);

it.each([
  ["queued", "NO_REPLY", "required", false],
  ["queued", "NO_REPLY", "optional", false],
  ["queued", "empty", "required", true],
  ["queued", "hook_block", "required", false],
  ["fallback", "NO_REPLY", "required", false],
  ["fallback", "empty", "required", true],
  ["fallback", "hook_block", "required", false],
] as const)(
  "accounts for %s %s %s completion without hiding missing output",
  async (lane, kind, expectation, missing) => {
    const fixture = await createFixture();
    const { context } = fixture;
    setTerminalReply(
      fixture,
      kind,
      expectation,
      lane === "fallback" ? "Reply suppressed" : "blocked",
    );
    if (lane === "queued") {
      context.followupRun.run.traceAuthorized = true;
      context.followupRun.run.traceLevelOverride = "raw";
      const delivered = await fixture.deliverQueued();
      if (missing) {
        expect(
          delivered.filter((payload) => payload.isError && payload.isStatusNotice),
        ).toHaveLength(1);
        expect(delivered.some((payload) => isReplyPayloadTerminalContent(payload))).toBe(false);
      } else {
        expect(delivered).toEqual([]);
      }
      return;
    }
    const onAgentRunTerminalOutcome = vi.fn();
    context.opts = { onAgentRunTerminalOutcome };
    context.execution.resolved = { provider: "fallback-provider", model: "fallback-model" };
    context.execution.fallback.attempts = [
      { provider: diagnostic.provider, model: diagnostic.model, reason: "auth", error: "No login" },
    ];
    const result = await finalizeReplyAgentRun(context);
    context.replyOperation.complete();
    if (missing) {
      expect(result).toMatchObject({ isError: true, text: expect.any(String) });
      expect(context.replyOperation.result).toMatchObject({ kind: "failed", code: "run_failed" });
      expect(onAgentRunTerminalOutcome).toHaveBeenCalledWith("failed");
    } else {
      expect(result).toBeUndefined();
      expect(context.replyOperation.result).toEqual({ kind: "completed" });
      expect(onAgentRunTerminalOutcome).not.toHaveBeenCalledWith("failed");
    }
    expect(fixture.read()?.fallbackNotice).toMatchObject({
      kind: "active",
      activeModel: "fallback-provider/fallback-model",
    });
    expect(fixture.read()?.pendingFinalDelivery).toBeUndefined();
  },
);

it("keeps queued diagnostic supplements behind source send policy", async () => {
  const fixture = await createFixture();
  fixture.context.followupRun.run.traceAuthorized = true;
  fixture.context.followupRun.run.traceLevelOverride = "raw";
  fixture.turn.sendPolicy = "deny";
  expect(await fixture.deliverQueued()).toEqual([]);
});

it("accounts a completed compaction before an optional empty reply skips preparation", async () => {
  const fixture = await createFixture();
  fixture.context.followupRun.run.terminalReplyExpectation = "optional";
  fixture.recordCompaction({ currentContextTokens: 40 });
  fixture.context.execution.result.payloads = [];
  fixture.setMeta({ compactionCount: 1, compactionTokensAfter: 40 });

  expect(await finalizeReplyAgentRun(fixture.context)).toBeUndefined();

  expect(fixture.read()).toMatchObject({
    sessionId: fixture.sessionId,
    compactionCount: 1,
    totalTokens: 40,
    totalTokensFresh: true,
  });
  expect(fixture.read()?.pendingFinalDelivery).toBeUndefined();
});

describe.each(["ordinary", "followup"] as const)("%s byte-compaction accounting", (lane) => {
  it.each([false, true])(
    "preserves suppression unless host history changed (%s)",
    async (hostCompactionCommitted) => {
      const fixture = await createFixture();
      const latch = { activeBytes: 60_000, sessionId: fixture.sessionId, maxBytes: 50_000 };
      await fixture.replace({
        ...fixture.context.activeSessionEntry!,
        transcriptByteCompactionLatch: latch,
      });
      const compaction = fixture.recordCompaction({ currentContextTokens: 40 });
      const fact = compaction.durable[0]!;
      compaction.durable = [];
      recordTurnCompaction(compaction, { ...fact, hostCompactionCommitted });
      recordTurnCompaction(compaction, fact);

      await fixture.account(lane, { compactionCount: 2, usage: { input: 120 } });

      expect(fixture.read()?.transcriptByteCompactionLatch).toEqual(
        hostCompactionCommitted ? undefined : latch,
      );
    },
  );
});

describe("cancelled followup compaction accounting", () => {
  it("retains committed compaction facts after restart abort without success bookkeeping", async () => {
    const fixture = await createFixture();
    const original = {
      ...fixture.context.activeSessionEntry!,
      compactionCount: 3,
      groupActivationNeedsSystemIntro: true,
      ...persistedTurnUsage,
      cacheRead: 20,
      cacheWrite: 4,
    };
    await fixture.replace(original);
    Object.assign(fixture.context.activeSessionEntry!, original);

    expect(await fixture.accountAborted("restart")).toBeUndefined();

    expect(fixture.read()).toMatchObject({
      sessionId: fixture.sessionId,
      lifecycleRevision: "generation-1",
      compactionCount: 4,
      totalTokens: 40,
      totalTokensFresh: true,
      groupActivationNeedsSystemIntro: true,
      modelProvider: diagnostic.provider,
      model: diagnostic.model,
    });
    for (const entry of [
      fixture.read(),
      fixture.context.activeSessionStore?.[fixture.context.sessionKey!],
    ]) {
      expect(entry?.inputTokens).toBeUndefined();
      expect(entry?.outputTokens).toBeUndefined();
      expect(entry?.cacheRead).toBeUndefined();
      expect(entry?.cacheWrite).toBeUndefined();
      expect(entry?.estimatedCostUsd).toBeUndefined();
    }
    expect(fixture.read()?.pendingFinalDelivery).toBeUndefined();
  });

  it("accounts cancellation against the committed successor despite a predecessor cache", async () => {
    const fixture = await createFixture();
    const sessionId = `${fixture.sessionId}-accepted-successor`;
    await fixture.patch({
      sessionId,
      compactionCount: 3,
    });
    fixture.recordCompaction({ sessionId, currentContextTokens: 40 });
    fixture.context.replyOperation.updateSessionId(sessionId);
    expect(fixture.context.activeSessionEntry?.sessionId).toBe(fixture.sessionId);

    await fixture.accountAborted("user");

    expect(fixture.read()).toMatchObject({ sessionId, compactionCount: 4, totalTokens: 40 });
  });

  it("rejects a late old operation even when a replacement reuses its writer string", async () => {
    const fixture = await createFixture();
    fixture.recordCompaction({ currentContextTokens: 40 });
    fixture.context.replyOperation.complete();
    const replacement = createReplyOperation({
      sessionId: fixture.sessionId,
      sessionKey: fixture.context.sessionKey!,
      resetTriggered: false,
    });
    operations.push(replacement);
    const before = fixture.read();

    await fixture.accountAborted("user");

    expect(fixture.read()).toEqual(before);
  });
});
describe("followup context-pressure accounting", () => {
  const lane = "followup";
  it.each([true, false])(
    "records runtime-selected models without inventing host fallback (owned: %s)",
    async (runtimeOwned) => {
      const fixture = await createFixture();
      const outer = { provider: "outer-provider", model: "outer-model" };
      const selection = {
        provider: diagnostic.provider,
        model: runtimeOwned ? "native-selected-model" : diagnostic.model,
      };
      const models = fixture.context.cfg.models!.providers!.openai!.models;
      models.push({
        ...models[0]!,
        id: "native-selected-model",
        cost: { input: 10, output: 20, cacheRead: 5, cacheWrite: 10 },
      });
      Object.assign(fixture.context.followupRun.run, outer);
      const entry = fixture.context.activeSessionEntry!;
      Object.assign(entry, { modelProvider: outer.provider, model: outer.model });
      await fixture.replace(entry);

      await fixture.account(lane, {
        provider: diagnostic.provider,
        model: diagnostic.model,
        agentHarnessId: "codex",
        ...(runtimeOwned ? { runtimeModelSelection: selection } : {}),
        usage: turnUsage,
      });

      const persisted = fixture.read();
      expect(persisted?.fallbackNotice === undefined).toBe(runtimeOwned);
      expect(persisted).toMatchObject({
        modelProvider: runtimeOwned ? selection.provider : outer.provider,
        model: runtimeOwned ? selection.model : outer.model,
        ...persistedTurnUsage,
        estimatedCostUsd: 0.000136,
      });
      if (runtimeOwned) {
        expect(persisted?.agentHarnessId).toBe("codex");
      }
    },
  );

  it("does not infer a durable target from publisher compaction metadata", async () => {
    const fixture = await createFixture();
    fixture.context.execution.autoCompactionCount = 2;
    fixture.context.execution.compaction = { count: 2, durable: [] };

    await fixture.account(lane, {
      sessionId: `${fixture.sessionId}-unverified-successor`,
      compactionCount: 2,
      compactionTokensAfter: 40,
      usage: turnUsage,
      lastCallUsage: turnUsage,
      promptTokens: 120,
    });

    expect(fixture.read()?.sessionId).toBe(fixture.sessionId);
    expect(fixture.read()?.compactionCount).toBeUndefined();
    expect(fixture.read()?.totalTokens).toBeUndefined();
    expect(fixture.read()).toMatchObject({
      totalTokensFresh: false,
      ...persistedTurnUsage,
    });
  });

  it("persists new diagnostic with usage without changing token/cost accounting", async () => {
    const fixture = await createFixture();
    const usage = { ...turnUsage, cacheRead: 20 };
    await fixture.account(lane, { usage, lastCallUsage: usage, contextBudgetStatus: diagnostic });
    expect(fixture.read()?.contextBudgetStatus).toEqual(diagnostic);
    expect(fixture.read()).toMatchObject({
      ...persistedTurnUsage,
      cacheRead: 20,
      totalTokens: 148,
      totalTokensFresh: true,
      estimatedCostUsd: 0.000146,
    });
  });

  it("preserves diagnostics for exhausted fallback with usage", async () => {
    const fixture = await createFixture();
    fixture.context.execution.fallback.exhausted = true;
    const before = fixture.read()?.contextBudgetStatus;
    await fixture.account(lane, { usage: { input: 120 } });
    expect(fixture.read()?.contextBudgetStatus).toEqual(before);
  });

  it.each(["session", "context-pressure-successor"])(
    "accounts current-generation compaction into accepted %s",
    async (target) => {
      const fixture = await createFixture();
      const sessionId =
        target === "session"
          ? fixture.sessionId
          : `${fixture.sessionId}-context-pressure-successor`;
      fixture.recordCompaction({ sessionId, currentContextTokens: 120 });
      const successor = { ...fixture.context.activeSessionEntry!, sessionId };
      await fixture.replace(successor);
      fixture.context.activeSessionEntry = successor;
      fixture.turn.session.publish(successor);
      fixture.context.replyOperation.updateSessionId(sessionId);
      await fixture.account(lane, {
        sessionId,
        compactionCount: 1,
        usage: { input: 120 },
        lastCallUsage: { input: 120 },
      });
      expect(fixture.read()?.contextBudgetStatus).toBeUndefined();
      expect(fixture.read()).toMatchObject({
        sessionId,
        lifecycleRevision: "generation-1",
        compactionCount: 1,
        totalTokens: 120,
        totalTokensFresh: true,
        estimatedCostUsd: 0.00012,
      });
    },
  );
});

it("records an unavailable diagnostic after preflight compaction without usage", async () => {
  const fixture = await createFixture();
  await incrementCompactionCount({
    sessionEntry: fixture.context.activeSessionEntry,
    sessionStore: fixture.context.activeSessionStore,
    sessionKey: fixture.context.sessionKey,
    storePath: fixture.context.storePath,
    amount: 1,
    tokensAfter: 40,
  });
  expect(fixture.read()?.contextBudgetStatus).toBeUndefined();
  fixture.context.preflightCompactionApplied = true;
  await fixture.account("ordinary", { contextBudgetStatus: undefined });
  expect(fixture.read()?.contextBudgetStatus).toBeUndefined();
  expect(fixture.read()).toMatchObject({
    totalTokens: 40,
    totalTokensFresh: true,
    compactionCount: 1,
  });
});

registerAccountingReplacementRaceCases(createFixture);

it("records a declined Fast turn on the session so later turns run at standard speed", async () => {
  const fixture = await createFixture();
  await fixture.patch({ fastMode: true });
  fixture.setMeta({
    provider: "anthropic",
    model: "claude-opus-5-5",
    requestedFastMode: true,
    fastModeDeclined: { runtime: "claude-cli", reason: "extra_usage_disabled" },
  });

  await finalizeReplyAgentRun(fixture.context);

  expect(fixture.read()).toMatchObject({
    fastMode: true,
    _fastModeDeclined: {
      provider: "anthropic",
      model: "claude-opus-5-5",
      runtime: "claude-cli",
      reason: "extra_usage_disabled",
    },
  });
});

it("records a declined Fast from a scheduled run that reuses the session", async () => {
  const fixture = await createFixture();
  await fixture.patch({ fastMode: true });
  fixture.context.followupRun.run.inputProvenance = {
    kind: "internal_system",
    sourceTool: "cron_execution",
  };
  fixture.setMeta({
    provider: "anthropic",
    model: "claude-opus-5-5",
    fastModeDeclined: { runtime: "claude-cli", reason: "extra_usage_disabled" },
  });

  await finalizeReplyAgentRun(fixture.context);

  expect(fixture.read()).toMatchObject({
    fastMode: true,
    _fastModeDeclined: { model: "claude-opus-5-5", reason: "extra_usage_disabled" },
  });
});

it.each([
  { name: "a fallback answer keeps the refusal", fallback: true, seeded: true, kept: "sonnet" },
  {
    name: "a fallback answer records when none is stored",
    fallback: true,
    seeded: false,
    kept: "opus",
  },
  {
    name: "the requested model replaces a stale refusal",
    fallback: false,
    seeded: true,
    kept: "opus",
  },
])("settles a second Fast refusal: $name", async ({ fallback, seeded, kept }) => {
  const fixture = await createFixture();
  const refusal = (model: string) => ({
    provider: "anthropic",
    model,
    runtime: "claude-cli",
    reason: "extra_usage_disabled",
  });
  const stored: Partial<InternalSessionEntry> = {
    fastMode: true,
    ...(seeded ? { _fastModeDeclined: refusal("claude-sonnet-4-6") } : {}),
  };
  await fixture.patch(stored);
  fixture.setMeta({
    provider: "anthropic",
    model: "claude-opus-5-5",
    fastModeDeclined: { runtime: "claude-cli", reason: "extra_usage_disabled" },
  });
  if (fallback) {
    fixture.context.execution.fallback.attempts = [
      { provider: "anthropic", model: "gone-model", error: "missing", reason: "model_not_found" },
    ];
  }

  await finalizeReplyAgentRun(fixture.context);

  const entry: InternalSessionEntry | undefined = fixture.read();
  expect(entry?._fastModeDeclined?.model).toBe(
    kept === "sonnet" ? "claude-sonnet-4-6" : "claude-opus-5-5",
  );
});
