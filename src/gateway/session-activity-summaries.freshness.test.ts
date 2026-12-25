import { STREAM_ERROR_FALLBACK_TEXT } from "@openclaw/ai/internal/shared";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import * as utilityCompletion from "../agents/utility-completion.js";
import { INTERNAL_WAKE_TRANSCRIPT_PROMPTS } from "../auto-reply/heartbeat.js";
import { resolveSessionStorePathCore } from "../config/sessions/paths.js";
import {
  loadSessionEntryReadOnly,
  patchSessionEntryCore,
} from "../config/sessions/session-accessor.entry.js";
import * as historyQuery from "../config/sessions/session-accessor.sqlite-history-query.js";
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
import { readActivitySummaryBatch } from "./session-activity-summary-source.worker.js";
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
const expectPrompt = (call: number, previousRecap: string, notes: string[]) => {
  expect(complete).toHaveBeenCalledTimes(call);
  expect(JSON.parse(complete.mock.calls[call - 1]![0].prompt)).toMatchObject({
    previousRecap,
    messages: notes,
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
const outcomeNotes = (length: number) =>
  Array.from({ length }, (_, i) => `${i % 2 ? "assistant" : "user"}: Outcome ${i}`);
const streamFailure = {
  role: "assistant",
  stopReason: "error",
  content: STREAM_ERROR_FALLBACK_TEXT,
};

it.each([{ sizes: [] }, { sizes: [128] }, { sizes: [70, 70] }])(
  "resolves a failure across batches with tool output sizes $sizes KiB",
  async ({ sizes }) => {
    await messages(63);
    const attempts = [
      streamFailure,
      ...sizes.map((size) => ({ role: "toolResult", content: "x".repeat(size * 1024) })),
      { role: "assistant", content: "Booking confirmed." },
    ];
    await append(
      attempts.map((message, i) =>
        transcriptMessage(`message-${63 + i}`, `message-${62 + i}`, message),
      ),
    );
    await ensure();
    expect(JSON.parse(complete.mock.calls[0]![0].prompt).messages).toEqual(outcomeNotes(63));
    expectPrompt(2, recap, ["assistant: Booking confirmed."]);
  },
);

it.each([false, true])("keeps progress without a provider ID (thinking %s)", async (thinking) => {
  const content = [
    ...(thinking ? [{ type: "thinking", thinking: "Private draft." }] : []),
    {
      type: "text",
      text: "Checking the workspace.",
      textSignature: JSON.stringify({ v: 1, phase: "commentary" }),
    },
  ];
  await append([transcriptMessage("progress", null, { role: "assistant", content })]);
  await ensure();
  expectPrompt(1, "", ["assistant: Checking the workspace."]);
});

it("bounds progress text once per transcript entry", async () => {
  const content = ["A", "B"].map((id) => ({
    type: "text",
    text: id.repeat(700),
    textSignature: JSON.stringify({ v: 1, id, phase: "commentary" }),
  }));
  await append([transcriptMessage("progress", null, { role: "assistant", content })]);
  await ensure();
  expectPrompt(1, "", [`assistant: ${"A".repeat(395)} … ${"B".repeat(400)}`]);
});

it.each([false, true])("counts a linked signed tool reply once (rewrite %s)", async (rewrite) => {
  const content = [
    { type: "text", text: "Checking availability." },
    { type: "toolCall", id: "check", name: "check", arguments: {} },
    {
      type: "text",
      text: "Booked.",
      textSignature: JSON.stringify({ v: 1, phase: "final_answer" }),
    },
  ];
  const attachment = { type: "attachment", attachment: { kind: "document", label: "booking.pdf" } };
  await append([
    transcriptMessage("message-3", null, {
      role: "assistant",
      content,
      ...(rewrite ? { openclawDisplayContent: [...content, attachment] } : {}),
    }),
  ]);
  await ensure();
  expectPrompt(1, "", ["assistant: Booked."]);
  await append([delivery("copy", "message-3", "Booked.")]);
  await ensure();
  expectPrompt(1, "", ["assistant: Booked."]);
});

it.each([true, false])("filters a split no_r reply (heartbeat %s)", async (poll) => {
  await messages(63);
  await append([
    transcriptMessage("prompt", "message-62", {
      role: "user",
      content: poll ? INTERNAL_WAKE_TRANSCRIPT_PROMPTS.heartbeat : "Repeat the prefix.",
    }),
    transcriptMessage("ack", "prompt", { role: "assistant", display: true, content: "no_r" }),
  ]);
  await ensure();
  if (poll) {
    expectPrompt(1, "", outcomeNotes(63));
  } else {
    expectPrompt(2, recap, ["assistant: no_r"]);
  }
});

it("keeps an unresolved run failure before a new user turn", async () => {
  await append([
    transcriptMessage("failed", null, { ...streamFailure, __openclaw: { runId: "failed-run" } }),
    transcriptMessage("question", "failed", { role: "user", content: "Gate hours?" }),
    transcriptMessage("reply", "question", { role: "assistant", content: "Open until six." }),
  ]);
  await ensure();
  expectPrompt(1, "", [
    "assistant: The agent run failed before producing a reply.",
    "user: Gate hours?",
    "assistant: Open until six.",
  ]);
});

it("recaps the final answer without progress or the failed attempt it replaces", async () => {
  await append([
    transcriptMessage("failed", null, streamFailure),
    transcriptMessage("retry", "failed", {
      role: "assistant",
      content: [
        ["Still investigating.", "commentary"],
        ["Fixed.", "final_answer"],
      ].map(([text, phase]) => ({
        type: "text",
        text,
        textSignature: JSON.stringify({ v: 1, id: phase, phase }),
      })),
    }),
  ]);
  await ensure();
  expectPrompt(1, "", ["assistant: Fixed."]);
});

const delivery = (id: string, parent: string, content = "Outcome 3") =>
  transcriptMessage(id, parent, {
    role: "assistant",
    provider: "openclaw",
    model: "delivery-mirror",
    openclawDeliveryMirror: { kind: "channel-final", sourceAssistantMessageId: "message-3" },
    content,
  });

it.each([5, 63])(
  "keeps a failure before a delayed delivery copy after %i messages",
  async (count) => {
    await messages(count);
    await append([
      transcriptMessage("failed", `message-${count - 1}`, streamFailure),
      delivery("copy", "failed"),
    ]);
    await ensure();
    expectPrompt(1, "", [
      ...outcomeNotes(count),
      "assistant: The agent run failed before producing a reply.",
    ]);
  },
);

it("keeps a failure when a different delivery of an older reply arrives in the next batch", async () => {
  await messages(63);
  await append([
    transcriptMessage("failed", "message-62", streamFailure),
    delivery("late", "failed", "Sent by courier."),
  ]);
  const lookup = vi.spyOn(historyQuery, "readSessionTranscriptHistoryEventByIdFromProjection");
  expect(readActivitySummaryBatch({ scope })?.page.scannedMessages).toBe(64);
  expect(lookup).not.toHaveBeenCalled();
  await ensure();
  expect(JSON.parse(complete.mock.calls[0]![0].prompt).messages.at(-1)).toBe(
    "assistant: The agent run failed before producing a reply.",
  );
  expectPrompt(2, recap, ["assistant: Sent by courier."]);
});

it("counts a linked image caption once even when the copy arrives later", async () => {
  await append([
    transcriptMessage("message-3", null, {
      role: "assistant",
      content: "Outcome 3",
      __openclaw: { media: [{ path: "media://inbound/booking", contentType: "image/png" }] },
    }),
  ]);
  await ensure();
  await append([delivery("copy", "message-3")]);
  await ensure();
  expectPrompt(1, "", ["assistant: Outcome 3"]);
});

it("counts a delivered answer once and refreshes only for different delivery text", async () => {
  await messages(5);
  const deliver = async (id: string, parent: string, content?: string) => {
    await append([delivery(id, parent, content)]);
    await ensure();
  };
  await deliver("copy", "message-4");
  await deliver("again", "copy");
  await deliver("changed", "again", "Sent by courier.");
  expect(complete.mock.calls.map(([request]) => JSON.parse(request.prompt).messages)).toEqual([
    outcomeNotes(5),
    ["assistant: Sent by courier."],
  ]);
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
  const requestedEntry = read()!;
  await ensure(requestedEntry);
  expectPrompt(1, "Earlier work.", []);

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
  expectPrompt(2, recap, ["assistant: Outcome 1"]);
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
  await waitForSessionTranscriptProjection(scope);
  service = createService();
  await ensure();
  expect(view()?.state).toBe("current");
  expectPrompt(2, "", ["user: Outcome 0"]);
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
