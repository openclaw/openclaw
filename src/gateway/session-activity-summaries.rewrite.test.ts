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
import { rewriteTranscriptEventRowsExact } from "../config/sessions/session-accessor.transcript.js";
import { waitForSessionTranscriptProjection } from "../config/sessions/session-transcript-reconcile.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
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

async function readBatches(previous: SessionActivitySummary) {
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

  const { worker, source } = await readBatches(previous);
  expect(worker?.covered).toBe(64);
  expect(worker?.previous?.coveredMessages).toBe(64);
  expect(source?.covered).toBe(64);
  expect(source?.previous?.coveredMessages).toBe(64);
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
