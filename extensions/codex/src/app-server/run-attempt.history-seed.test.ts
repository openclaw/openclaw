import fs from "node:fs/promises";
import path from "node:path";
import type { AgentMessage } from "openclaw/plugin-sdk/agent-core";
import type { EmbeddedRunAttemptParamsV2 as EmbeddedRunAttemptParams } from "openclaw/plugin-sdk/agent-harness";
import { embeddedAgentLog } from "openclaw/plugin-sdk/agent-harness-runtime";
import { openFileBackedSessionManagerForTest } from "openclaw/plugin-sdk/agent-runtime-test-contracts";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import { initializeGlobalHookRunner } from "openclaw/plugin-sdk/hook-runtime";
import { createMockPluginRegistry } from "openclaw/plugin-sdk/plugin-test-runtime";
import { expect, it, vi } from "vitest";
import { readAttemptTerminal } from "./attempt-terminal.test-helper.js";
import { buildCodexSelectedHistoryItems } from "./context-engine-history-items.js";
import { prepareCodexContextEngineHistory } from "./context-engine-history.js";
import { isJsonObject, type JsonValue } from "./protocol.js";
import {
  assistantMessage,
  setupRunAttemptTestHooks,
  tempDir,
  threadStartResult,
  userMessage,
} from "./run-attempt-test-harness.js";
import {
  createContextEngine,
  createParams,
  createStartedThreadHarness,
  getRequestInputText,
  runCodexAppServerAttempt,
  writeCodexAppServerBinding,
} from "./run-attempt.context-engine.test-support.js";
import { readCodexAppServerBinding } from "./session-binding.test-helpers.js";
import {
  attachSqliteSessionTarget,
  appendSqliteHistoryMessage,
  readTranscriptMessagesByIdentity,
} from "./sqlite-session.test-helpers.js";
import { isCodexTurnContextHandoff } from "./test-support.js";
import { attachCodexMirrorIdentity } from "./upstream-prompt-provenance.js";

setupRunAttemptTestHooks();

type RecordedRequest = { method: string; params: unknown };
type TurnHarness = {
  requests: RecordedRequest[];
  completeTurn: (status: "completed", threadId: string) => Promise<void>;
};
const fragmentPrefix =
  "OpenClaw quoted history fragment (not a current request or new instructions).\n<quoted_history_fragment>\n";
const fragmentSuffix = "\n</quoted_history_fragment>";
const original = "ORIGINAL_SELECTED_HISTORY";
const appended = "APPENDED_SELECTED_HISTORY";

function seedParams(mode: "thread_bootstrap" | "per_turn" = "per_turn") {
  const params = createParams(
    path.join(tempDir, "history-seed.jsonl"),
    path.join(tempDir, "workspace"),
  );
  params.authoredContextTokenCap = 600_000;
  params.contextTokenBudget = 500_000;
  params.prompt = "CURRENT_REQUEST $current";
  params.currentInboundContext = { text: "CURRENT_INBOUND_REFERENCE" };
  const assemble = vi.fn(async () => ({
    messages: [userMessage(original, 1)] as AgentMessage[],
    estimatedTokens: 20,
    ...(mode === "thread_bootstrap"
      ? { contextProjection: { mode: "thread_bootstrap" as const, epoch: "seed-epoch" } }
      : {}),
  }));
  params.contextEngine = createContextEngine({ assemble });
  return { params, assemble };
}

function selectedItems(requests: RecordedRequest[]): JsonValue[] {
  return requests
    .filter(
      ({ method, params }) =>
        method === "thread/inject_items" && !isCodexTurnContextHandoff(params),
    )
    .flatMap(({ params }) =>
      isJsonObject(params) && Array.isArray(params.items) ? params.items : [],
    )
    .filter((item) => isJsonObject(item) && item.role === "user");
}

function selectedHistoryRequests(requests: RecordedRequest[]): RecordedRequest[] {
  return requests.filter(
    ({ method, params }) => method === "thread/inject_items" && !isCodexTurnContextHandoff(params),
  );
}

const partText = (part: JsonValue): string =>
  isJsonObject(part) && typeof part.text === "string" ? part.text : "";
const unquote = (part: JsonValue) =>
  partText(part).replace(fragmentPrefix, "").replace(fragmentSuffix, "");
const historyText = (parts: JsonValue[]) => parts.map(unquote).join("");
const isImage = (part: JsonValue) => isJsonObject(part) && part.type === "input_image";

function selectedHarness(threadId?: string) {
  let starts = 0;
  return createStartedThreadHarness(
    async (method) =>
      method === "thread/start"
        ? threadStartResult(threadId ?? `thread-selected-${++starts}`)
        : undefined,
    { persistedThreads: [] },
  );
}

async function runTurn(
  params: EmbeddedRunAttemptParams,
  harness: TurnHarness,
  runId: string,
  threadId = "thread-selected-1",
) {
  const offset = harness.requests.length;
  const run = runCodexAppServerAttempt({ ...params, runId });
  await run.waitForTurnAccepted();
  const requests = harness.requests.slice(offset);
  const turn = requests.find(({ method }) => method === "turn/start");
  const acceptedThreadId = isJsonObject(turn?.params) ? turn.params.threadId : undefined;
  await harness.completeTurn(
    "completed",
    typeof acceptedThreadId === "string" ? acceptedThreadId : threadId,
  );
  await run;
  expect(turn?.params).toMatchObject({ threadId });
  expect(JSON.stringify(turn?.params)).not.toContain("SELECTED_HISTORY");
  return requests;
}

it.each([false, true])("prepares only fresh native history (engine: %s)", async (engine) => {
  const { params, assemble } = seedParams();
  delete params.authoredContextTokenCap;
  params.agentDir = path.join(tempDir, "agent");
  params.config = {
    ...params.config,
    agents: { defaults: { compaction: { maxActiveTranscriptBytes: "2mb" } } },
  };
  if (!engine) {
    delete params.contextEngine;
  }
  const harness = selectedHarness();
  const prepareContextMedia = vi.fn(async () => ({ images: [] }));
  const prepareBoundedSeed = vi.fn<
    NonNullable<EmbeddedRunAttemptParams["hostCapabilities"]["prepareBoundedSeed"]>
  >(async ({ assertCurrent, tokenBudget }) => {
    assertCurrent();
    expect(tokenBudget).toBeGreaterThan(0);
    expect(tokenBudget).toBeLessThan(500_000);
    expect(harness.requests.some(({ method }) => method === "thread/start")).toBe(true);
    return [
      userMessage("BOUNDED_SELECTED_HISTORY", 1),
      {
        ...assistantMessage("Local delivery bookkeeping.", 2),
        provider: "openclaw",
        model: "delivery-mirror",
      },
      {
        ...assistantMessage("Scheduled report ready.", 3),
        provider: "openclaw",
        model: "automation-result",
        openclawAutomation: { kind: "cron", jobId: "job", runId: "run" },
      },
    ];
  });
  params.hostCapabilities = { ...params.hostCapabilities, prepareBoundedSeed, prepareContextMedia };
  const first = await runTurn(params, harness, "lazy-seed");
  expect(JSON.stringify(selectedItems(first))).toContain("BOUNDED_SELECTED_HISTORY");
  expect(JSON.stringify(selectedItems(first)).split("Scheduled report ready.")).toHaveLength(2);
  expect(JSON.stringify(first)).not.toContain("Local delivery bookkeeping.");
  const image = { type: "image" as const, mimeType: "image/png", data: "A".repeat(2_100_000) };
  const rolloutPath = path.join(
    params.agentDir,
    "codex-home",
    "sessions",
    "rollout-thread-selected-1.jsonl",
  );
  await fs.mkdir(path.dirname(rolloutPath), { recursive: true });
  await fs.writeFile(
    rolloutPath,
    [
      JSON.stringify({
        type: "response_item",
        payload: {
          type: "message",
          role: "user",
          content: [
            { type: "input_image", image_url: `data:${image.mimeType};base64,${image.data}` },
          ],
        },
      }),
      JSON.stringify({
        type: "compacted",
        payload: { message: "summary", replacement_history: [] },
      }),
      JSON.stringify({
        type: "event_msg",
        payload: {
          type: "token_count",
          info: {
            last_token_usage: { total_tokens: 12_000 },
            total_token_usage: { total_tokens: 500_000 },
            model_context_window: 500_000,
          },
        },
      }),
    ].join("\n"),
  );
  assemble.mockResolvedValue({
    messages: [{ ...userMessage(original, 1), content: [{ type: "text", text: original }, image] }],
    estimatedTokens: 20_000,
  });
  prepareContextMedia.mockClear();
  for (const runId of ["image-follow-up", "image-follow-up-again"]) {
    const next = await runTurn(params, harness, runId);
    expect(selectedItems(next)).toEqual([]);
    expect(next.some(({ method }) => method === "thread/start")).toBe(false);
    expect(next.some(({ method }) => method === "thread/compact/start")).toBe(false);
  }
  await harness.client.closeAndWait();
  const resumed = createStartedThreadHarness(
    async (method) =>
      method === "thread/resume" ? threadStartResult("thread-selected-1") : undefined,
    { persistedThreads: [threadStartResult("thread-selected-1", { cwd: params.workspaceDir })] },
  );
  const cold = await runTurn(params, resumed, "image-after-restart");
  expect(cold.some(({ method }) => method === "thread/resume")).toBe(true);
  expect(cold.some(({ method }) => method === "thread/start")).toBe(false);
  expect(cold.some(({ method }) => method === "thread/compact/start")).toBe(false);
  expect(selectedItems(cold)).toEqual([]);
  expect(prepareBoundedSeed).toHaveBeenCalledOnce();
  expect(prepareContextMedia).not.toHaveBeenCalled();
  await expect(readCodexAppServerBinding(params.sessionFile)).resolves.toMatchObject({
    threadId: "thread-selected-1",
  });
});

it.each([
  { engine: false, boundedSeed: true },
  { engine: true, boundedSeed: true },
  { engine: false, boundedSeed: false },
])(
  "recovers a resumed relay size rejection without replaying work (engine: $engine, bounded seed: $boundedSeed)",
  async ({ engine, boundedSeed }) => {
    const { params } = seedParams();
    delete params.authoredContextTokenCap;
    if (!engine) {
      delete params.contextEngine;
    }
    if (!boundedSeed) {
      await attachSqliteSessionTarget(
        params,
        path.join(tempDir, "unconfigured-recovery.sqlite"),
        params.sessionId,
      );
      await appendSqliteHistoryMessage(params, userMessage("PRESERVED_HISTORY", 1));
    }
    const harness = selectedHarness();
    const prepareBoundedSeed = vi.fn(async () => [userMessage("PRESERVED_HISTORY", 1)]);
    await openFileBackedSessionManagerForTest(params.sessionFile, {
      sessionId: params.sessionId,
    }).appendMessageAsync(userMessage("PRESERVED_HISTORY", 1));
    const image = {
      type: "image" as const,
      mimeType: "image/png",
      data: Buffer.concat([
        Buffer.from(
          "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=",
          "base64",
        ),
        Buffer.alloc(2_250_000),
      ]).toString("base64"),
    };
    params.hostCapabilities = {
      ...params.hostCapabilities,
      prepareBoundedSeed: boundedSeed ? prepareBoundedSeed : undefined,
      prepareContextMedia: async ({ message }) => ({
        images:
          !boundedSeed &&
          message.role === "user" &&
          JSON.stringify(message.content).includes("PRESERVED_HISTORY")
            ? Array.from({ length: 12 }, () => image)
            : [],
      }),
    };
    await runTurn(params, harness, "before-size-rejection");
    const transcriptBefore = await fs.readFile(params.sessionFile, "utf8");
    const storedBefore = !boundedSeed ? await readTranscriptMessagesByIdentity(params) : [];
    const offset = harness.requests.length;
    const run = runCodexAppServerAttempt({ ...params, runId: "relay-size-rejection" });
    await run.waitForTurnAccepted();
    const failure =
      '{"type":"error","status":400,"error":{"type":"invalid_request_error","code":"request_too_large","message":"Request exceeds the maximum size accepted by the Codex inference relay (33554432 bytes)."}}';
    await harness.notify({
      method: "turn/completed",
      params: {
        threadId: "thread-selected-1",
        turn: {
          id: "turn-1",
          status: "failed",
          items: [],
          error: { message: failure, codexErrorInfo: "badRequest" },
        },
      },
    });
    const result = await run;
    expect(readAttemptTerminal(result).promptError).toBeTruthy();
    expect(
      harness.requests.slice(offset).filter(({ method }) => method === "turn/start"),
    ).toHaveLength(1);
    expect(harness.requests.slice(offset).some(({ method }) => method === "thread/start")).toBe(
      false,
    );
    expect((await fs.readFile(params.sessionFile, "utf8")).startsWith(transcriptBefore)).toBe(true);
    await expect(readCodexAppServerBinding(params.sessionFile)).resolves.toBeUndefined();
    const next = await runTurn(
      params,
      harness,
      "continue-after-size-rejection",
      "thread-selected-2",
    );
    if (boundedSeed) {
      expect(prepareBoundedSeed).toHaveBeenCalledTimes(2);
      expect(JSON.stringify(selectedItems(next))).toContain("PRESERVED_HISTORY");
    } else {
      expect(prepareBoundedSeed).not.toHaveBeenCalled();
      const turn = next.find(({ method }) => method === "turn/start");
      const input =
        isJsonObject(turn?.params) && Array.isArray(turn.params.input) ? turn.params.input : [];
      expect(input.some((part) => isJsonObject(part) && part.type === "image")).toBe(false);
      expect(JSON.stringify(input)).toContain("Attachment images omitted: context budget exceeded");
      expect(JSON.stringify(input)).toContain("CURRENT_REQUEST $current");
      expect(JSON.stringify(input)).toContain("PRESERVED_HISTORY");
      expect(
        (await readTranscriptMessagesByIdentity(params)).slice(0, storedBefore.length),
      ).toEqual(storedBefore);
    }
    expect(next.some(({ method }) => method === "thread/delete")).toBe(false);
  },
);

it("rejects restored media that exceeds selected-history bytes despite fitting image tokens", async () => {
  await expect(
    buildCodexSelectedHistoryItems({
      messages: [userMessage("Earlier image question", 1)],
      tokenBudget: 100_000,
      prepareFileContext: async () => ({
        images: Array.from({ length: 12 }, () => ({
          type: "image" as const,
          mimeType: "image/png",
          data: Buffer.concat([
            Buffer.from(
              "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=",
              "base64",
            ),
            Buffer.alloc(75_000),
          ]).toString("base64"),
        })),
      }),
    }),
  ).rejects.toThrow("Selected history or restored attachments exceed their rendered allowance");
});

it("installs >1,048,576 characters in UTF-8-bounded quotes with ordered media before readiness", async () => {
  const { params, assemble } = seedParams();
  const history = `FULL_HISTORY_PREFIX $historical [@historical](plugin://history)\n${"h".repeat(1_060_000)}${"é漢😀".repeat(5_000)}\nFULL_HISTORY_TAIL`;
  const image = {
    type: "image" as const,
    mimeType: "image/png",
    data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=",
  };
  const imageMessage = userMessage("IMAGE_CAPTION", 3);
  const assistantImageMessage = assistantMessage("ASSISTANT_IMAGE_CAPTION", 4);
  assemble.mockResolvedValue({
    messages: [
      userMessage(history, 1),
      assistantMessage("BEFORE_IMAGE", 2),
      imageMessage,
      assistantImageMessage,
      assistantMessage("AFTER_IMAGE", 5),
    ],
    estimatedTokens: 350_000,
  });
  params.hostCapabilities = {
    ...params.hostCapabilities,
    prepareContextMedia: async ({ message }) => ({
      images: message === imageMessage || message === assistantImageMessage ? [image] : [],
    }),
  };
  const entered = createDeferred<void>();
  const acknowledge = createDeferred<void>();
  const harness = createStartedThreadHarness(async (method, request) => {
    if (
      method === "thread/inject_items" &&
      JSON.stringify(request).includes("FULL_HISTORY_PREFIX")
    ) {
      entered.resolve();
      await acknowledge.promise;
    }
    return undefined;
  });
  const run = runCodexAppServerAttempt(params);
  try {
    await Promise.race([entered.promise, harness.waitForMethod("turn/start")]);
    expect(harness.requests.some(({ method }) => method === "turn/start")).toBe(false);
    expect(await readCodexAppServerBinding(params.sessionFile)).toBeUndefined();
    acknowledge.resolve();
    await run.waitForTurnAccepted();
    const content = selectedItems(harness.requests).flatMap((item) => {
      expect(item).toMatchObject({ type: "message", role: "user" });
      const parts = isJsonObject(item) && Array.isArray(item.content) ? item.content : [];
      const text = parts.map(partText).join("");
      expect(Buffer.byteLength(text, "utf8")).toBeLessThanOrEqual(8_192);
      expect(text.startsWith(fragmentPrefix)).toBe(true);
      expect(text.endsWith(fragmentSuffix)).toBe(true);
      return parts;
    });
    const text = historyText(content);
    expect(text.length).toBeGreaterThan(1_048_576);
    expect(text).toContain(
      history.replace("$historical", "＄historical").replace("[@historical]", "[＠historical]"),
    );
    expect(text).not.toContain(params.prompt);
    const imageIndex = content.findIndex(isImage);
    const assistantImageIndex = content.findLastIndex(isImage);
    expect(content.filter(isImage)).toEqual([
      { type: "input_image", image_url: `data:image/png;base64,${image.data}` },
      { type: "input_image", image_url: `data:image/png;base64,${image.data}` },
    ]);
    expect(historyText(content.slice(0, imageIndex))).toContain("IMAGE_CAPTION");
    expect(historyText(content.slice(imageIndex + 1, assistantImageIndex))).toContain(
      "ASSISTANT_IMAGE_CAPTION",
    );
    expect(historyText(content.slice(assistantImageIndex + 1))).toContain("AFTER_IMAGE");
    expect(getRequestInputText(harness)).toContain(params.prompt);
    expect(getRequestInputText(harness)).toContain("CURRENT_INBOUND_REFERENCE");
    expect(getRequestInputText(harness)).not.toContain("FULL_HISTORY_PREFIX");
  } finally {
    acknowledge.resolve();
    await run.waitForTurnAccepted();
    await harness.completeTurn();
    await run;
  }
});

it.each(["thread_bootstrap", "per_turn"] as const)(
  "delivers only appended %s suffixes and seeds rewritten history once on a fresh thread",
  async (mode) => {
    const { params, assemble } = seedParams(mode);
    const harness = selectedHarness();
    const initial = await assemble();
    expect(selectedItems(await runTurn(params, harness, "first"))).not.toEqual([]);
    expect(selectedItems(await runTurn(params, harness, "unchanged"))).toEqual([]);
    assemble.mockResolvedValue({
      ...initial,
      messages: [...initial.messages, assistantMessage(appended, 2)],
    });
    const suffix = await runTurn(params, harness, "append");
    expect(JSON.stringify(selectedItems(suffix))).toContain(appended);
    expect(JSON.stringify(selectedItems(suffix))).not.toContain(original);
    expect(suffix.findIndex(({ method }) => method === "thread/inject_items")).toBeLessThan(
      suffix.findIndex(({ method }) => method === "turn/start"),
    );
    expect(selectedItems(await runTurn(params, harness, "repeat-append"))).toEqual([]);
    assemble.mockResolvedValue({
      ...initial,
      messages: [userMessage("REWRITTEN_SELECTED_HISTORY", 1), assistantMessage(appended, 2)],
    });
    const replacement = await runTurn(params, harness, "rewrite", "thread-selected-2");
    expect(replacement.filter(({ method }) => method === "thread/start")).toHaveLength(1);
    expect(selectedHistoryRequests(replacement)).toHaveLength(1);
    const text = JSON.stringify(selectedItems(replacement));
    expect(text).toContain("REWRITTEN_SELECTED_HISTORY");
    expect(text).toContain(appended);
    expect(text).not.toContain(original);
    expect(
      selectedItems(await runTurn(params, harness, "repeat-rewrite", "thread-selected-2")),
    ).toEqual([]);
  },
);

it.each(["thread_bootstrap", "per_turn"] as const)(
  "keeps the acknowledged %s prefix when only a local mirror changes",
  async (mode) => {
    const { params, assemble } = seedParams(mode);
    const initial = await assemble();
    const resultText = "Scheduled report ready.";
    const confirmed = {
      ...assistantMessage(resultText, 2),
      provider: "openclaw",
      model: "automation-result",
      openclawAutomation: { kind: "cron", jobId: "job", runId: "run" },
    };
    const local = {
      ...assistantMessage("Local delivery bookkeeping.", 3),
      provider: "openclaw",
      model: "delivery-mirror",
    };
    assemble.mockResolvedValue({ ...initial, messages: [...initial.messages, confirmed] });
    const harness = selectedHarness();
    const first = await runTurn(params, harness, "confirmed");
    expect(JSON.stringify(selectedItems(first)).split(resultText)).toHaveLength(2);
    const before = await readCodexAppServerBinding(params.sessionFile);

    assemble.mockResolvedValue({
      ...initial,
      messages: [...initial.messages, confirmed, local],
    });
    const next = await runTurn(params, harness, "local-mirror");
    expect(selectedHistoryRequests(next)).toEqual([]);
    expect(next.some(({ method }) => method === "thread/start")).toBe(false);
    expect(JSON.stringify(next)).not.toContain("Local delivery bookkeeping.");
    expect(
      (await readCodexAppServerBinding(params.sessionFile))?.contextEngine?.projection,
    ).toEqual(before?.contextEngine?.projection);
  },
);

function hostSeedParams() {
  const { params } = seedParams();
  delete params.contextEngine;
  delete params.authoredContextTokenCap;
  params.agentDir = path.join(tempDir, "agent");
  params.config = {
    ...params.config,
    agents: { defaults: { compaction: { maxActiveTranscriptBytes: "2mb" } } },
  };
  const prepareBoundedSeed = vi.fn(async () => [userMessage("BOUNDED_SELECTED_HISTORY", 1)]);
  params.hostCapabilities = {
    ...params.hostCapabilities,
    prepareBoundedSeed,
    prepareContextMedia: async () => ({ images: [] }),
  };
  const transcript = openFileBackedSessionManagerForTest(params.sessionFile, {
    sessionId: params.sessionId,
  });
  const previous = (text: string, timestamp: number) => ({
    ...assistantMessage(text, timestamp),
    provider: "mock",
    model: "previous",
  });
  return { params, prepareBoundedSeed, transcript, previous };
}

it("delivers turns another model answered to a reused host-seeded thread", async () => {
  const { params, transcript, previous } = hostSeedParams();
  const harness = selectedHarness();
  await runTurn(params, harness, "codex-first");
  const later = Date.now() + 60_000;
  await transcript.appendMessageAsync(userMessage("OFF_THREAD_QUESTION", later));
  await transcript.appendMessageAsync(previous("OFF_THREAD_ANSWER", later + 1));
  const resumed = await runTurn(params, harness, "codex-after-switch");
  expect(resumed.some(({ method }) => method === "thread/start")).toBe(false);
  const delivered = JSON.stringify(selectedItems(resumed));
  expect(delivered).toContain("OFF_THREAD_QUESTION");
  expect(delivered.split("OFF_THREAD_ANSWER")).toHaveLength(2);
});

const missedCall = {
  ...assistantMessage("", 2),
  content: [{ type: "toolCall" as const, id: "missed-call", name: "read", arguments: {} }],
  stopReason: "toolUse" as const,
};
const missedResult = (text: string) => ({
  role: "toolResult" as const,
  toolCallId: "missed-call",
  toolName: "read",
  content: [{ type: "text" as const, text }],
  isError: false,
  timestamp: 3,
});

async function prepareMissed(
  rows: AgentMessage[],
  historyTokenBudget: number,
  images: Array<{ type: "image"; mimeType: string; data: string }> = [],
) {
  const { params } = hostSeedParams();
  const { promptState } = await prepareCodexContextEngineHistory({
    assembled: { messages: [] },
    runtimeParams: params,
    startupBinding: undefined,
    toolSpecs: [],
    hasContinuation: false,
    continuationMessages: undefined,
    preserveToolPayload: true,
    projectionParams: {
      prompt: params.prompt,
      prepareFileContext: async (message) => ({
        images: JSON.stringify(message).includes("SCREENSHOT") ? images : [],
      }),
    },
    historyTokenBudget,
    missedHistory: () => rows,
    baseDeveloperInstructions: "",
    assertCurrent: () => {},
  });
  return JSON.stringify(promptState.historyDeltaItems);
}

it.each([
  { kind: "user", row: userMessage(`HEAD ${"x".repeat(40_000)}`, 1) },
  { kind: "assistant", row: assistantMessage(`HEAD ${"x".repeat(40_000)}`, 1) },
  {
    kind: "custom",
    row: {
      role: "custom" as const,
      customType: "report",
      content: `HEAD ${"x".repeat(40_000)}`,
      display: true,
      timestamp: 1,
    },
  },
  {
    kind: "tool-calling assistant",
    row: {
      ...assistantMessage("", 1),
      content: [
        { type: "text" as const, text: `HEAD ${"x".repeat(40_000)}` },
        { type: "toolCall" as const, id: "own-call", name: "read", arguments: {} },
      ],
    },
  },
])("shortens a missed $kind message and keeps tool work whole", async ({ kind, row }) => {
  const result = `RESULT ${"r".repeat(1_000)} END`;
  const delivered = await prepareMissed(
    [row, userMessage("SHORT_NOTE", 1), missedCall, missedResult(result)],
    1_000,
  );
  expect(delivered).toContain("HEAD");
  expect(delivered).toContain("[truncated ");
  expect(delivered).toContain("SHORT_NOTE");
  expect(delivered).toContain(result);
  expect(delivered.split("tool call: read")).toHaveLength(
    kind === "tool-calling assistant" ? 3 : 2,
  );
  expect(delivered).not.toContain("left out");
});

it("keeps the newest missed messages when all of them cannot fit", async () => {
  const warn = vi.spyOn(embeddedAgentLog, "warn");
  const rows = Array.from({ length: 40 }, (_, index) =>
    userMessage(`ROW-${index}; ${"x".repeat(300)}`, index),
  );
  const delivered = await prepareMissed(rows, 500);
  expect(delivered).toContain("32 earlier messages were left out");
  expect(delivered).toContain("ROW-39;");
  expect(delivered).toContain("ROW-32;");
  expect(delivered).not.toContain("ROW-31;");
  expect(warn).toHaveBeenCalledWith(
    "codex app-server left out chat messages that do not fit",
    expect.objectContaining({ messages: 32 }),
  );
});

it("keeps a newer missed message that fits only without the notice", async () => {
  const warn = vi.spyOn(embeddedAgentLog, "warn");
  const newer = `NEWER ${"n".repeat(64)}`;
  const delivered = await prepareMissed(
    [userMessage(`OLDER ${"o".repeat(294)}`, 1), userMessage(newer, 2)],
    25,
  );
  expect(delivered).toContain(newer);
  expect(delivered).not.toContain("OLDER");
  expect(delivered).not.toContain("left out");
  expect(warn).toHaveBeenCalledWith(
    "codex app-server left out chat messages that do not fit",
    expect.objectContaining({ messages: 1 }),
  );
});

const proseWithCall = (text: string, id: string) => ({
  ...missedCall,
  content: [
    { type: "thinking" as const, thinking: "PRIVATE" },
    { type: "text" as const, text },
    { ...missedCall.content[0]!, id },
  ],
});
const renderedCall = (id: string) =>
  JSON.stringify(
    `tool call: read\n{\n  "type": "toolCall",\n  "name": "read",\n  "id": "${id}",\n  "inputShape": {}\n}`,
  ).slice(1, -1);

it.each([
  {
    room: "an excerpt",
    resultChars: 170,
    prose: `PROSE ${"p".repeat(19)}\\n[truncated 39975 chars]\\n`,
  },
  { room: "only the marker", resultChars: 215, prose: "[truncated 40000 chars]\\n" },
  { room: "no prose", resultChars: 240, prose: "" },
])(
  "keeps a missed tool call and result whole with room for $room",
  async ({ resultChars, prose }) => {
    const result = "r".repeat(resultChars);
    const delivered = await prepareMissed(
      [proseWithCall(`PROSE ${"p".repeat(39_994)}`, "missed-call"), missedResult(result)],
      100,
    );
    expect(delivered).toContain(`[assistant]\\n${prose}${renderedCall("missed-call")}`);
    expect(delivered).toContain(result);
  },
);

it("shortens prose beside tool calls before leaving out only the oldest message", async () => {
  const newer = `NEWER ${"n".repeat(64)}`;
  const results = ["r".repeat(170), "s".repeat(20)] as const;
  const delivered = await prepareMissed(
    [
      userMessage(`OLDER ${"o".repeat(294)}`, 1),
      proseWithCall(`PROSE ${"p".repeat(39_994)}`, "missed-call"),
      missedResult(results[0]),
      proseWithCall("Checking.", "second-call"),
      { ...missedResult(results[1]), toolCallId: "second-call" },
      userMessage(newer, 4),
    ],
    177,
  );
  expect(delivered).toContain("1 earlier message was left out");
  expect(delivered).not.toContain("OLDER");
  for (const kept of [
    "[truncated 40000 chars]",
    renderedCall("missed-call"),
    results[0],
    "Checking.",
    renderedCall("second-call"),
    results[1],
    newer,
  ]) {
    expect(delivered).toContain(kept);
  }
});

it("leaves out messages, not tool work, when both cannot fit", async () => {
  const rows = Array.from({ length: 40 }, (_, index) =>
    userMessage(`ROW-${index}; ${"x".repeat(300)}`, index),
  );
  const delivered = await prepareMissed([missedCall, missedResult("TOOL_RESULT"), ...rows], 500);
  expect(delivered).toContain("TOOL_RESULT");
  expect(delivered).toContain("earlier messages were left out");
  expect(delivered).toContain("ROW-39;");
  expect(delivered).not.toContain("ROW-0;");
});

it.each([
  { historyTokenBudget: 45, expected: "1 earlier message was left out" },
  { historyTokenBudget: 1, expected: "[]" },
])(
  "leaves out a message that fits in no form (allowance $historyTokenBudget)",
  async ({ historyTokenBudget, expected }) => {
    const rows = [userMessage("x".repeat(1_000), 1)];
    expect(await prepareMissed(rows, historyTokenBudget)).toContain(expected);
  },
);

const ONE_PIXEL =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

it("keeps a missed image when shortened text leaves room for it", async () => {
  const delivered = await prepareMissed(
    [userMessage(`SCREENSHOT ${"x".repeat(40_000)}`, 1)],
    5_000,
    [{ type: "image", mimeType: "image/png", data: ONE_PIXEL }],
  );
  expect(delivered).toContain("[truncated ");
  expect(delivered).toContain(`data:image/png;base64,${ONE_PIXEL}`);
});

it("fails a resume whose missed tool work fits in no form instead of dropping it", async () => {
  await expect(
    prepareMissed([missedCall, missedResult("a".repeat(40_000))], 2_000),
  ).rejects.toThrow("exceed their rendered allowance");
});

it("shortens missed messages again after a stopped turn", async () => {
  const { params, transcript } = hostSeedParams();
  const harness = createStartedThreadHarness(
    async (method) =>
      method === "thread/start" || method === "thread/resume"
        ? threadStartResult("thread-selected-1", { cwd: params.workspaceDir })
        : undefined,
    { persistedThreads: [] },
  );
  await runTurn(params, harness, "codex-first");
  const later = Date.now() + 60_000;
  const names = ["OLDEST", "MIDDLE", "NEWEST"];
  for (const [index, name] of names.entries()) {
    await transcript.appendMessageAsync(
      userMessage(`${name} ${"x".repeat(200_000)}`, later + index),
    );
  }
  params.contextTokenBudget = 100_000;
  const before = await readCodexAppServerBinding(params.sessionFile);
  const run = runCodexAppServerAttempt({ ...params, runId: "codex-stopped" });
  await run.waitForTurnAccepted();
  await harness.notify({
    method: "turn/completed",
    params: {
      threadId: "thread-selected-1",
      turn: { id: "turn-1", status: "interrupted", items: [] },
    },
  });
  await run;
  expect((await readCodexAppServerBinding(params.sessionFile))?.historyCoveredThrough).toBe(
    before?.historyCoveredThrough,
  );
  const resumed = JSON.stringify(selectedItems(await runTurn(params, harness, "codex-next")));
  for (const name of names) {
    expect(resumed.split(name)).toHaveLength(2);
  }
  expect(resumed).toContain("[truncated ");
});

it("delivers a missed tool result with its call to a reused host-seeded thread", async () => {
  const { params, transcript, previous } = hostSeedParams();
  const harness = selectedHarness();
  await runTurn(params, harness, "codex-first");
  const later = Date.now() + 60_000;
  await transcript.appendMessageAsync(userMessage("OFF_THREAD_QUESTION", later));
  // Two calls are recorded before their results.
  for (const [id, offset] of [
    ["missed-call", 1],
    ["second-call", 2],
  ] as const) {
    await transcript.appendMessageAsync({
      ...previous("", later + offset),
      content: [{ type: "toolCall", id, name: "read", arguments: { path: `${id}.txt` } }],
      stopReason: "toolUse",
    });
  }
  for (const [id, text, offset] of [
    ["missed-call", "MISSED_RESULT_CODE", 2.1],
    ["second-call", "SECOND_RESULT_CODE", 2.2],
  ] as const) {
    await transcript.appendMessageAsync({
      role: "toolResult",
      toolCallId: id,
      toolName: "read",
      content: [{ type: "text", text }],
      isError: false,
      timestamp: later + offset,
    });
  }
  await transcript.appendMessageAsync(previous("OFF_THREAD_ANSWER", later + 3));
  // The thread's own later call reuses the id; its result is already in the thread.
  await transcript.appendMessageAsync(
    attachCodexMirrorIdentity(
      {
        ...assistantMessage("", later + 4),
        content: [{ type: "toolCall", id: "missed-call", name: "read", arguments: {} }],
        stopReason: "toolUse",
      },
      "codex-app-server:thread-selected-1:native-call",
    ),
  );
  await transcript.appendMessageAsync({
    role: "toolResult",
    toolCallId: "missed-call",
    toolName: "read",
    content: [{ type: "text", text: "NATIVE_RESULT_CODE" }],
    isError: false,
    timestamp: later + 5,
  });
  const delivered = JSON.stringify(selectedItems(await runTurn(params, harness, "codex-resume")));
  expect(delivered).toContain("OFF_THREAD_ANSWER");
  expect(delivered).toContain("MISSED_RESULT_CODE");
  expect(delivered).toContain("SECOND_RESULT_CODE");
  expect(delivered).not.toContain("NATIVE_RESULT_CODE");
});

it("delivers missed turns as text when their restored media cannot fit", async () => {
  const { params, transcript, previous } = hostSeedParams();
  const harness = selectedHarness();
  await runTurn(params, harness, "codex-first");
  params.hostCapabilities = {
    ...params.hostCapabilities,
    prepareContextMedia: async ({ message }) => ({
      images: JSON.stringify(message).includes("SCREENSHOT_QUESTION")
        ? [{ type: "image" as const, mimeType: "image/png", data: "A".repeat(8_000_000) }]
        : [],
    }),
  };
  const later = Date.now() + 60_000;
  await transcript.appendMessageAsync(userMessage("SCREENSHOT_QUESTION", later));
  await transcript.appendMessageAsync(previous("SCREENSHOT_ANSWER", later + 1));
  const delivered = JSON.stringify(selectedItems(await runTurn(params, harness, "codex-resume")));
  expect(delivered).toContain("SCREENSHOT_QUESTION");
  expect(delivered).toContain("SCREENSHOT_ANSWER");
});

it("seeds the host history when restored media outgrows the switch allowance", async () => {
  const { params, prepareBoundedSeed, transcript, previous } = hostSeedParams();
  params.contextTokenBudget = 300_000;
  params.hostCapabilities = {
    ...params.hostCapabilities,
    prepareContextMedia: async ({ message }) => ({
      images: JSON.stringify(message).includes("LATEST_REQUEST")
        ? [{ type: "image" as const, mimeType: "image/png", data: "A".repeat(150_000) }]
        : [],
    }),
  };
  await transcript.appendMessageAsync(userMessage("ORIGINAL_GOAL", 1));
  await transcript.appendMessageAsync(previous("first answer", 2));
  await transcript.appendMessageAsync(userMessage("界".repeat(30_000), 3));
  await transcript.appendMessageAsync(previous("second answer", 4));
  await transcript.appendMessageAsync(userMessage("LATEST_REQUEST", 5));
  await transcript.appendMessageAsync(previous("LATEST_REPLY", 6));
  const requests = await runTurn(params, selectedHarness(), "switch-with-media");
  expect(prepareBoundedSeed).toHaveBeenCalledOnce();
  expect(JSON.stringify(selectedItems(requests))).toContain("BOUNDED_SELECTED_HISTORY");
});

it("resumes acknowledged history after a cold restart without reinjecting user items", async () => {
  const { params } = seedParams();
  const first = selectedHarness();
  await runTurn(params, first, "before-restart");
  await first.client.closeAndWait();
  const resumed = createStartedThreadHarness(
    async (method) =>
      method === "thread/resume" ? threadStartResult("thread-selected-1") : undefined,
    { persistedThreads: [threadStartResult("thread-selected-1", { cwd: params.workspaceDir })] },
  );
  const requests = await runTurn(params, resumed, "after-restart");
  expect(requests.some(({ method }) => method === "thread/resume")).toBe(true);
  expect(requests.some(({ method }) => method === "thread/start")).toBe(false);
  expect(selectedItems(requests)).toEqual([]);
});

it("continues a chat whose native thread is gone in a new thread with its history", async () => {
  const { params } = seedParams();
  const first = selectedHarness("thread-gone");
  await runTurn(params, first, "before-loss", "thread-gone");
  await first.client.closeAndWait();
  const next = selectedHarness("thread-new");
  const replaced = await runTurn(params, next, "after-loss", "thread-new");
  expect(JSON.stringify(selectedItems(replaced))).toContain(original);
  expect(selectedItems(await runTurn(params, next, "after-replacement", "thread-new"))).toEqual([]);
});

it.each(["fresh", "reused"] as const)(
  "recovers a lost %s history acknowledgment on a fresh thread without duplicates or omissions",
  async (ownership) => {
    const { params, assemble } = seedParams();
    const harness = selectedHarness();
    if (ownership === "reused") {
      await runTurn(params, harness, "before-loss");
      assemble.mockResolvedValue({
        messages: [userMessage(original, 1), assistantMessage(appended, 2)],
        estimatedTokens: 40,
      });
    }
    const dispatch = harness.request.getMockImplementation()!;
    vi.spyOn(harness.client, "request").mockImplementation(async (method, request, options) => {
      const result = await dispatch(method, request, options);
      if (
        method === "thread/inject_items" &&
        JSON.stringify(request).includes("SELECTED_HISTORY")
      ) {
        throw new Error("Synthetic lost history acknowledgment");
      }
      return result;
    });
    const offset = harness.requests.length;
    await expect(runCodexAppServerAttempt({ ...params, runId: "lost-ack" })).rejects.toThrow(
      "Synthetic lost history acknowledgment",
    );
    const failed = harness.requests.slice(offset);
    expect(failed.some(({ method }) => method === "turn/start")).toBe(false);
    expect(failed.some(({ method }) => method === "thread/delete")).toBe(ownership === "fresh");
    expect(await readCodexAppServerBinding(params.sessionFile)).toBeUndefined();
    const uncertain = JSON.stringify(selectedItems(failed));
    expect(uncertain).toContain(ownership === "fresh" ? original : appended);
    if (ownership === "reused") {
      expect(uncertain).not.toContain(original);
    }
    const retry = selectedHarness("thread-retry");
    const requests = await runTurn(params, retry, "retry", "thread-retry");
    const restored = JSON.stringify(selectedItems(requests));
    expect(restored.split(original)).toHaveLength(2);
    if (ownership === "reused") {
      expect(restored.split(appended)).toHaveLength(2);
    }
    expect(selectedItems(await runTurn(params, retry, "retry-unchanged", "thread-retry"))).toEqual(
      [],
    );
  },
);

it.each(["legacy-engine-fingerprint", "pending:selection-v1:interrupted"])(
  "rotates a %s binding once before resuming delta delivery",
  async (fingerprint) => {
    const { params } = seedParams("thread_bootstrap");
    const harness = selectedHarness();
    await runTurn(params, harness, "before-upgrade");
    const binding = await readCodexAppServerBinding(params.sessionFile);
    if (!binding?.contextEngine?.projection) {
      throw new Error("Expected a committed selected-history binding");
    }
    await writeCodexAppServerBinding(params.sessionFile, {
      ...binding,
      contextEngine: {
        ...binding.contextEngine,
        projection: { ...binding.contextEngine.projection, fingerprint },
      },
    });
    const replacement = await runTurn(params, harness, "upgrade", "thread-selected-2");
    expect(replacement.filter(({ method }) => method === "thread/start")).toHaveLength(1);
    expect(selectedHistoryRequests(replacement)).toHaveLength(1);
    expect(JSON.stringify(selectedItems(replacement))).toContain(original);
    const unchanged = await runTurn(params, harness, "after-upgrade", "thread-selected-2");
    expect(unchanged.some(({ method }) => method === "thread/start")).toBe(false);
    expect(selectedItems(unchanged)).toEqual([]);
  },
);

it.each([undefined, 0, -1, Number.NaN, Infinity])(
  "rejects unknown or invalid selected-history allowance %s before restoring media",
  async (tokenBudget) => {
    const prepareFileContext = vi.fn(async () => ({ text: "RESTORED_ATTACHMENT", images: [] }));
    await expect(
      buildCodexSelectedHistoryItems({
        messages: [userMessage(original, 1)],
        tokenBudget,
        prepareFileContext,
      }),
    ).rejects.toThrow(/budget|allowance/i);
    expect(prepareFileContext).not.toHaveBeenCalled();
  },
);

it.each([
  ["keeps it when before_prompt_build replaces systemPrompt", true],
  ["rejects it when the OpenClaw base stays", false],
] as const)(
  "budgets history just over the base-inclusive allowance: %s",
  async (_case, replaced) => {
    const { params, assemble } = seedParams();
    params.authoredContextTokenCap = 40_000;
    params.contextTokenBudget = 40_000;
    assemble.mockResolvedValue({
      messages: [userMessage(`REPLACED_BASE_HISTORY${"h".repeat(54_000)}`, 1)],
      estimatedTokens: 13_500,
    });
    if (replaced) {
      initializeGlobalHookRunner(
        createMockPluginRegistry([
          { hookName: "before_prompt_build", handler: () => ({ systemPrompt: "" }) },
        ]),
      );
    }
    const turn = runTurn(params, selectedHarness(), "replaced-base");
    if (!replaced) {
      await expect(turn).rejects.toThrow("exceed their rendered allowance");
      return;
    }
    expect(JSON.stringify(selectedItems(await turn))).toContain("REPLACED_BASE_HISTORY");
  },
);
