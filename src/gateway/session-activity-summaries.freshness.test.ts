import { afterEach, beforeEach, expect, it, vi } from "vitest";
import * as utilityCompletion from "../agents/utility-completion.js";
import { resolveSessionStorePathCore } from "../config/sessions/paths.js";
import {
  loadSessionEntryReadOnly,
  patchSessionEntryCore,
} from "../config/sessions/session-accessor.entry.js";
import { readSessionTranscriptWatermark } from "../config/sessions/session-accessor.sqlite-transcript-watermark.js";
import { persistSessionTranscriptTurn } from "../config/sessions/session-accessor.transcript-turn.js";
import { appendTranscriptEvent } from "../config/sessions/session-accessor.transcript.js";
import { waitForSessionTranscriptProjection } from "../config/sessions/session-transcript-reconcile.js";
import { transcriptMessage } from "../config/sessions/transcript-message.test-support.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { AsyncWorkScope } from "../shared/async-work-scope.js";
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
import * as summarySource from "./session-activity-summary-source.js";
import { projectSessionActivitySummary } from "./session-activity-summary-state.js";
import { listSessionFixture } from "./session-list.test-support.js";
import type { defaultCompleteModel } from "./session-observer-model.js";
import * as observerModel from "./session-observer-model.js";

let testState: OpenClawTestState;
let cfg: OpenClawConfig;
let service: SessionActivitySummaryService;
const recap = "Completed the requested work.";
const complete = vi.fn<typeof defaultCompleteModel>();
const changed = vi.fn();
const read = () => loadSessionEntryReadOnly(scope);
const view = () =>
  projectSessionActivitySummary({
    ...target,
    cfg,
    entry: read(),
    watermark: readSessionTranscriptWatermark(scope),
  });
const createService = () =>
  createSessionActivitySummaries({
    scheduler: createTestGatewayScheduler(),
    getConfig: () => cfg,
    onChanged: changed,
  });
const ensure = async (entry = read()) => {
  const work = new AsyncWorkScope();
  const result = await work.track(() => service.ensure(target, entry));
  await work.drain();
  expect(view()?.state).toBe("current");
  return result;
};
const expectPrompt = (call: number, notes: string[], previousRecap?: string) => {
  expect(complete).toHaveBeenCalledTimes(call);
  expect(JSON.parse(complete.mock.calls[call - 1]![0].prompt)).toEqual({
    previousRecap,
    messages: notes,
    omittedContent: false,
  });
};

beforeEach(async () => {
  cfg = { agents: { defaults: { utilityModel: "test/utility" } } };
  testState = await createActivityRecapSessionFixture(cfg);
  complete.mockReset().mockResolvedValue(activityRecapResult(recap));
  vi.spyOn(utilityCompletion, "hasAvailableUtilityCompletionAuth").mockResolvedValue(true);
  vi.spyOn(observerModel, "defaultPrepareModel").mockResolvedValue(preparedActivityRecapModel);
  vi.spyOn(observerModel, "defaultCompleteModel").mockImplementation(complete);
  changed.mockReset();
  service = createService();
});
afterEach(async () => {
  await service.dispose();
  await testState.cleanup();
  vi.restoreAllMocks();
});

const append = (entries: ReturnType<typeof transcriptMessage>[]) =>
  persistSessionTranscriptTurn(scope, { messages: entries, touchSessionEntry: false });

it.each([
  { pairs: 32, bytes: 16 },
  { pairs: 1, bytes: 120 * 1024 },
])(
  "recaps a correction before $pairs tool pairs and a silent reply ($bytes result bytes)",
  async ({ pairs, bytes }) => {
    await messages(1);
    await ensure();
    const correction = "Collection moved to Monday.";
    const content = pairs === 1 ? correction.padEnd(16 * 1024) : correction;
    const events = [transcriptMessage("correction", "message-0", { role: "user", content })];
    for (let i = 0; i < pairs; i++) {
      events.push(
        transcriptMessage(`call-${i}`, events.at(-1)!.eventId, {
          role: "assistant",
          content: [{ type: "toolCall", name: "read", arguments: {} }],
        }),
      );
      events.push(
        transcriptMessage(`result-${i}`, `call-${i}`, {
          role: "toolResult",
          content: "x".repeat(bytes),
        }),
      );
    }
    events.push(
      transcriptMessage("silent", events.at(-1)!.eventId, {
        role: "assistant",
        content: "NO_REPLY",
      }),
    );
    await append(events);
    complete.mockResolvedValueOnce(activityRecapResult(correction));
    await ensure();
    expect({
      text: view()?.text,
      covered: read()?.activitySummary?.coveredMessages,
      calls: complete.mock.calls.length,
    }).toEqual({ text: correction, covered: events.length + 1, calls: 2 });
    expectPrompt(2, ["user: Outcome 0", "user: " + correction]);
  },
);

it("skips a tool-only append after a reset with gaps in the retained positions", async () => {
  await append([
    transcriptMessage("old", null, { role: "user", content: "old" }),
    transcriptMessage("kept-user", "old", { role: "user", content: "kept question" }),
    transcriptMessage("kept-tool", "kept-user", { role: "toolResult", content: "hidden tool" }),
    transcriptMessage("kept-assistant", "kept-tool", { role: "assistant", content: "kept answer" }),
  ]);
  await appendTranscriptEvent(scope, {
    type: "reset",
    id: "boundary",
    parentId: "kept-assistant",
    timestamp: "2026-07-22T00:00:00.000Z",
    reason: "new",
    firstKeptEntryId: "kept-user",
  });
  await append([transcriptMessage("post", "boundary", { role: "user", content: "new turn" })]);
  await waitForSessionTranscriptProjection(scope);
  await ensure();
  expectPrompt(1, ["user: kept question", "assistant: kept answer", "user: new turn"]);
  await append([transcriptMessage("tool", "post", { role: "toolResult", content: "tool output" })]);
  await ensure();
  expect(read()?.activitySummary?.coveredMessages).toBe(4);
  expect(complete).toHaveBeenCalledTimes(1);
});

it("keeps committed recap progress across stale requests and summarizes new activity once", async () => {
  await messages(1);
  await ensure();
  complete.mockClear();
  const initialSummary = read()!.activitySummary!;
  await patchSessionEntryCore(scope, () => ({
    activitySummary: {
      ...initialSummary,
      formatRevision: 1,
      text: "Earlier work.",
      updatedAt: 1,
    },
  }));
  // A batched ensure can retain this entry while another request finishes its recap.
  const requestedEntry = read()!;
  await ensure(requestedEntry);
  expectPrompt(1, [], "Earlier work.");

  changed.mockClear();
  const sourceReads = vi.spyOn(summarySource, "readActivitySummarySource");
  expect((await ensure(requestedEntry)).text).toBe(recap);
  const notify = async (reasons: Array<"archive" | "unarchive">) => {
    const work = new AsyncWorkScope();
    work.run(() => {
      for (const reason of reasons) {
        service.handleLifecycle({ sessionKey: target.key, agentId: target.agentId, reason });
      }
    });
    await work.drain();
  };
  await notify(["archive", "unarchive", "archive"]);
  expect(complete).toHaveBeenCalledTimes(1);
  expect(changed).not.toHaveBeenCalled();
  expect(sourceReads).not.toHaveBeenCalled();

  await messages(1, 1);
  await notify(["archive", "unarchive", "archive"]);
  expectPrompt(2, ["user: Outcome 0", "assistant: Outcome 1"]);
  expect(view()?.state).toBe("current");
  expect(read()?.activitySummary).toMatchObject({ coveredMessages: 2, totalMessages: 2 });
  const completedSourceReads = sourceReads.mock.calls.length;
  await ensure(requestedEntry);
  expect(sourceReads).toHaveBeenCalledTimes(completedSourceReads);
  expect(complete).toHaveBeenCalledTimes(2);
});

it("invalidates cached projection after an offline branch change without changing activity ordering", async () => {
  await messages(3);
  await ensure();
  expect(view()?.state).toBe("current");
  await service.dispose();
  const oldActivity = read()?.updatedAt;
  const oldWatermark = readSessionTranscriptWatermark(scope);
  await appendTranscriptEvent(scope, {
    type: "leaf",
    id: "rewind",
    parentId: "message-0",
    targetId: "message-0",
  });
  expect(readSessionTranscriptWatermark(scope).generation).toBe(oldWatermark.generation);
  expect(read()?.updatedAt).toBe(oldActivity);
  expect(view()?.state).toBe("stale");
  // Offline edits rebuild asynchronously; finish the fixture before restarting its observer.
  await waitForSessionTranscriptProjection(scope);
  service = createService();
  await ensure();
  expect(view()?.state).toBe("current");
  expectPrompt(2, ["user: Outcome 0"]);
  const entry = read()!;
  const list = (includeActivitySummary: boolean) =>
    listSessionFixture({
      cfg,
      storePath: resolveSessionStorePathCore(cfg.session?.store, { agentId: scope.agentId }),
      store: { [target.key]: entry },
      opts: includeActivitySummary ? { includeActivitySummary } : {},
    });
  expect((await list(false)).sessions[0]?.activitySummary).toBeUndefined();
  expect((await list(true)).sessions[0]?.activitySummary).toMatchObject({
    text: recap,
    state: "current",
  });
});
