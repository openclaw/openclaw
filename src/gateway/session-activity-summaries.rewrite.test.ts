import { STREAM_ERROR_FALLBACK_TEXT } from "@openclaw/ai/internal/shared";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import * as utilityCompletion from "../agents/utility-completion.js";
import {
  ACTIVITY_SUMMARY_FORMAT_REVISION,
  type SessionActivitySummary,
} from "../config/sessions/activity-summary.js";
import { loadSessionEntryReadOnly } from "../config/sessions/session-accessor.sqlite-exact-read.js";
import { readTranscriptEventRows } from "../config/sessions/session-accessor.sqlite-read.js";
import { readSessionTranscriptWatermark } from "../config/sessions/session-accessor.sqlite-transcript-watermark.js";
import { persistSessionTranscriptTurn } from "../config/sessions/session-accessor.transcript-turn.js";
import { rewriteTranscriptEventRowsExact } from "../config/sessions/session-accessor.transcript.js";
import { waitForSessionTranscriptProjection } from "../config/sessions/session-transcript-reconcile.js";
import { readTranscriptRewriteHops } from "../config/sessions/session-transcript-rewrite-continuity.js";
import { transcriptMessage } from "../config/sessions/transcript-message.test-support.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { sessionChanges } from "../sessions/session-row-changes.js";
import { AsyncWorkScope } from "../shared/async-work-scope.js";
import { openOpenClawAgentDatabase } from "../state/openclaw-agent-db.js";
import { createTestGatewayScheduler } from "../test-utils/gateway-scheduler-clock.js";
import type { OpenClawTestState } from "../test-utils/openclaw-test-state.js";
import {
  createSessionActivitySummaries,
  type SessionActivitySummaryService,
} from "./session-activity-summaries.js";
import {
  activityRecapResult,
  createActivityRecapSessionFixture,
  messages,
  preparedActivityRecapModel,
  scope,
  target,
} from "./session-activity-summaries.test-support.js";
import { readActivitySummarySource } from "./session-activity-summary-source.js";
import { readActivitySummaryBatch } from "./session-activity-summary-source.worker.js";
import type { defaultCompleteModel } from "./session-observer-model.js";
import * as observerModel from "./session-observer-model.js";

let testState: OpenClawTestState;
let cfg: OpenClawConfig;
let service: SessionActivitySummaryService | undefined;
const complete = vi.fn<typeof defaultCompleteModel>();

const savedRecap = (
  coveredMessages: number,
  source: NonNullable<Awaited<ReturnType<typeof readActivitySummarySource>>>,
): SessionActivitySummary => ({
  version: 1,
  formatRevision: ACTIVITY_SUMMARY_FORMAT_REVISION,
  text: `Covered ${coveredMessages} messages.`,
  updatedAt: 1,
  sessionId: scope.sessionId,
  generation: source.snapshot.snapshot.generation ?? null,
  maxSeq: source.watermark.maxSeq,
  leafEntryId: source.snapshot.activeLeafEntryId ?? null,
  coveredMessages,
  totalMessages: source.snapshot.totalMessages,
  omittedContent: source.omitted,
  verifiedRawSeq: source.verifiedRawSeq,
});

const readScope = () => ({
  ...scope,
  storePath: openOpenClawAgentDatabase({ agentId: scope.agentId }).path,
});

async function rewriteMessage(
  eventId: string,
  update: (message: Record<string, unknown>) => Record<string, unknown>,
) {
  const database = openOpenClawAgentDatabase({ agentId: scope.agentId });
  const row = readTranscriptEventRows(database, scope.sessionId).find((candidate) => {
    const event: unknown = JSON.parse(candidate.eventJson);
    return isRecord(event) && event.id === eventId;
  });
  if (!row) {
    throw new Error(`Missing transcript row ${eventId}`);
  }
  const event: unknown = JSON.parse(row.eventJson);
  if (!isRecord(event) || !isRecord(event.message)) {
    throw new Error(`Transcript row ${eventId} is not a message`);
  }
  const before = readSessionTranscriptWatermark(scope).generation;
  const rewritten = await rewriteTranscriptEventRowsExact(scope, {
    expectedGeneration: before,
    rows: [
      {
        seq: row.seq,
        expectedEventJson: row.eventJson,
        event: { ...event, message: update(event.message) },
      },
    ],
  });
  expect(rewritten?.generation).toBeTruthy();
  expect(rewritten?.generation).not.toBe(before);
  await waitForSessionTranscriptProjection(scope);
  return rewritten!.generation;
}

async function enrichLatestUserMessage(eventId: string) {
  await rewriteMessage(eventId, (message) => ({
    ...message,
    __openclaw: {
      modelPromptProjection: {
        version: 1,
        text: `${String(message.content)}\nActive Memory intentionally skipped deep recall because this turn did not ask for past context.`,
      },
    },
  }));
  return rewriteMessage(eventId, (message) => ({
    ...message,
    __openclaw: {
      ...(isRecord(message["__openclaw"]) ? message["__openclaw"] : {}),
      mirrorIdentity: `${eventId}:prompt`,
      mirrorOrigin: "codex-app-server",
      mirrorSourceFingerprint: "codex-fingerprint",
      runId: "codex-run",
      upstreamUserText: message.content,
    },
  }));
}

async function readBatches(previous?: SessionActivitySummary) {
  const input = { scope: readScope(), previous };
  const worker = readActivitySummaryBatch(input);
  const source = await readActivitySummarySource({ ...input, assertCurrent() {} });
  return { worker, source };
}

beforeEach(async () => {
  cfg = { agents: { defaults: { utilityModel: "test/utility" } } };
  testState = await createActivityRecapSessionFixture(cfg);
  complete.mockReset().mockResolvedValue(activityRecapResult("Completed the requested work."));
  vi.spyOn(utilityCompletion, "hasAvailableUtilityCompletionAuth").mockResolvedValue(true);
  vi.spyOn(observerModel, "defaultPrepareModel").mockResolvedValue(preparedActivityRecapModel);
  vi.spyOn(observerModel, "defaultCompleteModel").mockImplementation(complete);
});

afterEach(async () => {
  await service?.dispose();
  service = undefined;
  await testState.cleanup();
  vi.restoreAllMocks();
});

it("resumes a saved recap after Active Memory and Codex rewrite a later message", async () => {
  await messages(70);
  await waitForSessionTranscriptProjection(scope);
  const initial = await readActivitySummarySource({ scope: readScope(), assertCurrent() {} });
  expect(initial?.snapshot.totalMessages).toBe(70);
  const previous = savedRecap(64, initial!);
  expect(previous.maxSeq).toBeGreaterThan(64);

  await messages(1, 70);
  await waitForSessionTranscriptProjection(scope);
  const currentGeneration = await enrichLatestUserMessage("message-70");
  expect(readSessionTranscriptWatermark(scope).generation).toBe(currentGeneration);
  expect(previous.generation).not.toBe(currentGeneration);

  for (const saved of [previous, { ...previous, verifiedRawSeq: undefined }]) {
    const { worker, source } = await readBatches(saved);
    expect(worker?.covered).toBe(64);
    expect(worker?.previous?.coveredMessages).toBe(64);
    expect(source?.covered).toBe(64);
    expect(source?.previous?.coveredMessages).toBe(64);
  }
});

it("resumes a partial recap when an uncovered later row is rewritten", async () => {
  await messages(70);
  await waitForSessionTranscriptProjection(scope);
  const initial = await readActivitySummarySource({ scope: readScope(), assertCurrent() {} });
  const previous = savedRecap(64, initial!);
  expect(previous.maxSeq).toBeGreaterThan(64);
  await rewriteMessage("message-69", (message) => ({
    ...message,
    __openclaw: {
      modelPromptProjection: {
        version: 1,
        text: `${String(message.content)}\nActive Memory intentionally skipped deep recall because this turn did not ask for past context.`,
      },
    },
  }));

  const { worker, source } = await readBatches(previous);
  expect(worker?.covered).toBe(64);
  expect(source?.covered).toBe(64);
});

it.each([false, true])(
  "restarts a saved recap when a recovery-lookahead reply is rewritten (initially oversized: %s)",
  async (oversized) => {
    await messages(63);
    await persistSessionTranscriptTurn(scope, {
      messages: [
        transcriptMessage("message-63", "message-62", {
          role: "assistant",
          stopReason: "error",
          content: STREAM_ERROR_FALLBACK_TEXT,
        }),
        transcriptMessage("message-64", "message-63", {
          role: "assistant",
          content: oversized ? "x".repeat(129 * 1024) : "Booking confirmed.",
        }),
        transcriptMessage("message-65", "message-64", { role: "user", content: "Thanks." }),
      ],
      touchSessionEntry: false,
    });
    await waitForSessionTranscriptProjection(scope);
    const initial = await readActivitySummarySource({ scope: readScope(), assertCurrent() {} });
    expect(initial?.covered).toBe(0);
    expect(initial?.page.scannedMessages).toBe(64);
    if (!oversized) {
      expect(initial?.notes.some((note) => note.includes("failed to reply"))).toBe(false);
    }
    const previous = savedRecap(64, initial!);
    expect(previous.verifiedRawSeq).toBeGreaterThan(64);
    const { worker: initialWorker } = await readBatches();
    expect(initialWorker?.verifiedRawSeq).toBe(previous.verifiedRawSeq);
    await enrichLatestUserMessage("message-65");
    const continued = await readBatches(previous);
    expect(continued.worker?.covered).toBe(64);
    expect(continued.source?.covered).toBe(64);

    await rewriteMessage("message-64", (message) => ({
      ...message,
      content: oversized ? "Booking confirmed." : "x".repeat(129 * 1024),
    }));

    for (const saved of [previous, { ...previous, verifiedRawSeq: undefined }]) {
      const { worker, source } = await readBatches(saved);
      expect(worker?.covered).toBe(0);
      expect(worker?.previous).toBeUndefined();
      expect(source?.covered).toBe(0);
      expect(source?.previous).toBeUndefined();
    }
  },
);

it("keeps rewrite receipts across an unrelated agent-runs notification", async () => {
  await messages(70);
  await waitForSessionTranscriptProjection(scope);
  const initial = await readActivitySummarySource({ scope: readScope(), assertCurrent() {} });
  const previous = savedRecap(64, initial!);
  await messages(1, 70);
  await waitForSessionTranscriptProjection(scope);
  await enrichLatestUserMessage("message-70");
  expect(readTranscriptRewriteHops(readScope()).length).toBeGreaterThan(0);
  expect(
    readTranscriptRewriteHops({ ...readScope(), storePath: readScope().storePath + ".unrelated" }),
  ).toEqual([]);
  sessionChanges.emit({ all: true, scope: "agent-runs" });
  expect(readTranscriptRewriteHops(readScope()).length).toBeGreaterThan(0);

  const { worker, source } = await readBatches(previous);
  expect(worker?.covered).toBe(64);
  expect(source?.covered).toBe(64);
});

it("restarts a saved recap when a covered row is rewritten", async () => {
  await messages(70);
  await waitForSessionTranscriptProjection(scope);
  const initial = await readActivitySummarySource({ scope: readScope(), assertCurrent() {} });
  const previous = savedRecap(64, initial!);
  await rewriteMessage("message-10", (message) => ({
    ...message,
    content: "Rewritten covered question",
  }));

  const { worker, source } = await readBatches(previous);
  expect(worker?.covered).toBe(0);
  expect(worker?.previous).toBeUndefined();
  expect(source?.covered).toBe(0);
  expect(source?.previous).toBeUndefined();
});

it("restarts a saved recap when rewrite proof is missing", async () => {
  await messages(8);
  await waitForSessionTranscriptProjection(scope);
  const initial = await readActivitySummarySource({ scope: readScope(), assertCurrent() {} });
  const previous = { ...savedRecap(8, initial!), generation: "obsolete-generation" };

  const { worker, source } = await readBatches(previous);
  expect(worker?.covered).toBe(0);
  expect(worker?.previous).toBeUndefined();
  expect(source?.covered).toBe(0);
  expect(source?.previous).toBeUndefined();
});

it("does not decode a previously omitted oversized message on recap continuation", async () => {
  const oversized = `OVERSIZED-${"x".repeat(512 * 1024)}`;
  await persistSessionTranscriptTurn(scope, {
    messages: [
      transcriptMessage("message-0", null, { role: "user", content: "Start" }),
      transcriptMessage("message-1", "message-0", { role: "user", content: oversized }),
    ],
    touchSessionEntry: false,
  });
  await waitForSessionTranscriptProjection(scope);
  const initial = await readActivitySummarySource({ scope: readScope(), assertCurrent() {} });
  const previous = savedRecap(2, { ...initial!, omitted: true });
  const parsedOversized = () =>
    parse.mock.calls.some(
      ([json]) =>
        typeof json === "string" && json.includes("OVERSIZED-") && json.length > 128 * 1024,
    );
  const parse = vi.spyOn(JSON, "parse");
  try {
    await persistSessionTranscriptTurn(scope, {
      messages: [transcriptMessage("message-2", "message-1", { role: "user", content: "Next" })],
      touchSessionEntry: false,
    });
    await waitForSessionTranscriptProjection(scope);
    parse.mockClear();
    expect(readActivitySummaryBatch({ scope: readScope(), previous })?.covered).toBe(2);
    expect(parsedOversized()).toBe(false);

    await rewriteMessage("message-2", (message) => ({
      ...message,
      __openclaw: {
        modelPromptProjection: {
          version: 1,
          text: `${String(message.content)}\nActive Memory intentionally skipped deep recall because this turn did not ask for past context.`,
        },
      },
    }));
    parse.mockClear();
    expect(
      readActivitySummaryBatch({
        scope: readScope(),
        previous: { ...previous, generation: previous.generation },
      })?.covered,
    ).toBe(2);
    expect(parsedOversized()).toBe(false);
  } finally {
    parse.mockRestore();
  }
});

it("keeps Gateway recap progress after later-row Active Memory and Codex rewrites", async () => {
  service = createSessionActivitySummaries({
    scheduler: createTestGatewayScheduler(),
    getConfig: () => cfg,
    onChanged: vi.fn(),
  });
  const ensure = async () => {
    const work = new AsyncWorkScope();
    await work.track(() => service!.ensure(target, loadSessionEntryReadOnly(scope)));
    await work.drain();
  };

  await messages(70);
  await waitForSessionTranscriptProjection(scope);
  await ensure();
  expect(complete.mock.calls.length).toBeGreaterThan(1);
  const covered = complete.mock.calls.length;
  complete.mockClear();

  await messages(1, 70);
  await waitForSessionTranscriptProjection(scope);
  await enrichLatestUserMessage("message-70");
  await ensure();

  expect(complete).toHaveBeenCalledTimes(1);
  const prompt = JSON.parse(complete.mock.calls[0]![0].prompt);
  expect(prompt.previousRecap).toBe("Completed the requested work.");
  expect(prompt.messages[0]).not.toContain("Outcome 0");
  expect(prompt.messages.at(-1)).toContain("Outcome 70");
  expect(covered).toBeGreaterThan(1);
});
