import fs from "node:fs/promises";
import path from "node:path";
import type { AgentMessage } from "openclaw/plugin-sdk/agent-core";
import type { EmbeddedRunAttemptParamsV2 as EmbeddedRunAttemptParams } from "openclaw/plugin-sdk/agent-harness";
import { openFileBackedSessionManagerForTest } from "openclaw/plugin-sdk/agent-runtime-test-contracts";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import { initializeGlobalHookRunner } from "openclaw/plugin-sdk/hook-runtime";
import { createMockPluginRegistry } from "openclaw/plugin-sdk/plugin-test-runtime";
import { expect, it, vi } from "vitest";
import { readAttemptTerminal } from "./attempt-terminal.test-helper.js";
import {
  buildCodexSelectedHistoryItems,
  omitLargeCodexToolResults,
} from "./context-engine-history-items.js";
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
import * as settlement from "./tool-result-settlement.js";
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

it("fails a resume whose missed turns fit in no form instead of dropping them", async () => {
  const { params, transcript, previous } = hostSeedParams();
  const harness = selectedHarness();
  await runTurn(params, harness, "codex-first");
  const later = Date.now() + 60_000;
  await transcript.appendMessageAsync(userMessage("OFF_THREAD_QUESTION", later));
  await transcript.appendMessageAsync(previous(`LONG_ANSWER ${"a".repeat(40_000)}`, later + 1));
  params.contextTokenBudget = 2_000;
  await expect(runTurn(params, harness, "codex-resume")).rejects.toThrow(
    "exceed their rendered allowance",
  );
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

async function sqliteSeedParams() {
  const { params } = hostSeedParams();
  await attachSqliteSessionTarget(
    params,
    path.join(tempDir, "history-seed.sqlite"),
    params.sessionId,
  );
  return params;
}

async function appendLargeToolExchange(
  params: EmbeddedRunAttemptParams,
  options: {
    answer?: boolean;
    unansweredCall?: boolean;
    extraResult?: { toolName?: string; details?: Record<string, unknown>; text: string };
    largeResult?: { toolName?: string; details?: Record<string, unknown> };
    largeText?: string;
    conflictingDetails?: Record<string, unknown>;
    commentaryAfterResult?: Record<string, unknown>;
    answerFields?: Record<string, unknown>;
  } = {},
) {
  const previous = (text: string, timestamp: number) => ({
    ...assistantMessage(text, timestamp),
    provider: params.provider,
    model: params.modelId,
  });
  const later = Date.now() + 60_000;
  await appendSqliteHistoryMessage(params, userMessage("TOOL_HEAVY_QUESTION", later));
  await appendSqliteHistoryMessage(params, {
    ...previous("", later + 1),
    content: [
      {
        type: "toolCall",
        id: "lookup",
        name: options.largeResult?.toolName ?? "read",
        arguments: { path: "LOOKUP_ARGUMENT.txt" },
      },
      ...(options.unansweredCall || options.extraResult
        ? [
            {
              type: "toolCall" as const,
              id: "pending",
              name: options.extraResult?.toolName ?? "read",
              arguments: {},
            },
          ]
        : []),
    ],
    stopReason: "toolUse",
  });
  await appendSqliteHistoryMessage(params, previous("PROGRESS_UPDATE", later + 2));
  const lookup = {
    role: "toolResult" as const,
    toolCallId: "lookup",
    toolName: "read",
    content: [{ type: "text" as const, text: options.largeText ?? "r".repeat(145_000) }],
    isError: false,
    ...options.largeResult,
    timestamp: later + 3,
  };
  await appendSqliteHistoryMessage(params, lookup);
  if (options.conflictingDetails) {
    await appendSqliteHistoryMessage(params, {
      ...lookup,
      content: [{ type: "text", text: "STILL_READING" }],
      details: options.conflictingDetails,
      timestamp: later + 3.1,
    });
  }
  if (options.extraResult) {
    await appendSqliteHistoryMessage(params, {
      role: "toolResult",
      toolCallId: "pending",
      toolName: options.extraResult.toolName ?? "read",
      content: [{ type: "text", text: options.extraResult.text }],
      details: options.extraResult.details,
      isError: false,
      timestamp: later + 3.25,
    });
  }
  if (options.commentaryAfterResult) {
    await appendSqliteHistoryMessage(params, {
      ...previous("STILL_ANALYZING", later + 3.5),
      ...options.commentaryAfterResult,
    });
  }
  if (options.answer !== false) {
    await appendSqliteHistoryMessage(params, {
      ...previous("TOOL_HEAVY_ANSWER", later + 4),
      ...options.answerFields,
    });
  }
}

const processNote = (...sessions: number[]) =>
  `Still running: ${sessions.map((id) => `pid 4${id} (${"n".repeat(200)}) as session p${id}`).join(", ")}. process kill <session> stops one; their later output is discarded.`;

it("resumes when a completed read quotes the live process note in the omitted part", async () => {
  const params = await sqliteSeedParams();
  const harness = selectedHarness();
  await runTurn(params, harness, "codex-first");
  await appendLargeToolExchange(params, {
    largeText: `${"r".repeat(70_000)}${processNote(1)}${"r".repeat(70_000)}`,
  });
  params.contextTokenBudget = 32_000;
  const delivered = JSON.stringify(selectedItems(await runTurn(params, harness, "codex-resume")));
  expect(delivered).toContain("Output omitted to fit the history allowance");
  expect(delivered).toContain("TOOL_HEAVY_ANSWER");
  expect(delivered).not.toContain("Still running: ");
});

it("resumes without the oversized output of a completed tool exchange", async () => {
  const params = await sqliteSeedParams();
  const harness = selectedHarness();
  await runTurn(params, harness, "codex-first");
  const before = await readCodexAppServerBinding(params.sessionFile);
  const foreground = processNote(1);
  const background = processNote(2);
  const output = `${"r".repeat(2_000)}LARGE_RESULT${"r".repeat(143_000)}`;
  await appendLargeToolExchange(params, {
    largeResult: { toolName: "exec", details: { status: "completed" } },
    largeText: `${foreground}\n\n${output}\n${background}`,
  });
  params.contextTokenBudget = 32_000;
  const resumed = await runTurn(params, harness, "codex-resume");
  expect(resumed.some(({ method }) => method === "thread/start")).toBe(false);
  const deliveredRequests = selectedHistoryRequests(resumed);
  expect(deliveredRequests).toHaveLength(1);
  expect(resumed.findIndex(({ method }) => method === "thread/inject_items")).toBeLessThan(
    resumed.findIndex(({ method }) => method === "turn/start"),
  );
  const delivered = historyText(
    selectedItems(resumed).flatMap((item) =>
      isJsonObject(item) && Array.isArray(item.content) ? item.content : [],
    ),
  );
  for (const visible of [
    "TOOL_HEAVY_QUESTION",
    "tool call: exec",
    "PROGRESS_UPDATE",
    foreground,
    `Output omitted to fit the history allowance: ${foreground.length + background.length + 143_015} characters`,
    background,
    "TOOL_HEAVY_ANSWER",
  ]) {
    expect(delivered.split(visible)).toHaveLength(2);
  }
  expect(delivered).not.toContain("LARGE_RESULT");
  const after = await readCodexAppServerBinding(params.sessionFile);
  expect(after?.historyCoveredThrough).not.toEqual(before?.historyCoveredThrough);
  const saved = JSON.stringify(await readTranscriptMessagesByIdentity(params));
  expect(saved).toContain("LARGE_RESULT");
});

function mixedAnswer(...blocks: string[]) {
  return {
    endTurn: true,
    content: [
      {
        type: "text",
        text: "STILL_ANALYZING",
        textSignature: JSON.stringify({ v: 1, id: "msg_progress", phase: "commentary" }),
      },
      ...blocks.map((text) => ({
        type: "text",
        text,
        textSignature: JSON.stringify({ v: 1, id: "msg_answer", phase: "final_answer" }),
      })),
    ],
  };
}

const pendingSend = {
  runId: "run-1",
  status: "timeout",
  error: "target is waiting",
  sentBeforeError: true,
  delivery: { status: "pending" },
};

it.each([
  ["sessions_send", pendingSend, JSON.stringify(pendingSend)],
  [
    "tool_call",
    { tool: { name: "sessions_send" }, result: { details: pendingSend } },
    `${"d".repeat(6_600)} ${JSON.stringify(pendingSend)}`,
  ],
  ["exec", { status: "running" }, "Command still running (session process-1)."],
  ["transcripts", { sessionId: "capture-1" }, "Transcripts started: capture-1"],
  ["spawn_agent", undefined, "agent-1"],
])("replays a short %s receipt beside an omitted result", async (toolName, details, text) => {
  const params = await sqliteSeedParams();
  const harness = selectedHarness();
  await runTurn(params, harness, "codex-first");
  await appendLargeToolExchange(params, {
    extraResult: { toolName, details, text },
    answerFields: mixedAnswer("[[reply_to_current]] TOOL_HEAVY_ANSWER"),
  });
  params.contextTokenBudget = 32_000;
  const delivered = historyText(
    selectedItems(await runTurn(params, harness, "codex-resume")).flatMap((item) =>
      isJsonObject(item) && Array.isArray(item.content) ? item.content : [],
    ),
  );
  expect(delivered.split(text)).toHaveLength(2);
  expect(delivered).toContain("STILL_ANALYZING");
  expect(delivered).toContain("TOOL_HEAVY_ANSWER");
  expect(delivered).toContain("Output omitted");
  expect(delivered).not.toContain("r".repeat(1_001));
});

it.each([
  [
    "the output of a dispatched poll that is still running",
    {
      largeResult: {
        toolName: "dispatch_action",
        details: { tool: { name: "process" }, result: { details: { status: "running" } } },
      },
    },
  ],
  [
    "unsigned progress beside an empty signed Responses answer",
    {
      answerFields: {
        api: "openai-responses",
        content: [
          { type: "text", text: "CHECKING" },
          { type: "text", text: "", textSignature: "msg_final" },
        ],
      },
    },
  ],
  [
    "only a scheduled result",
    { answerFields: { provider: "openclaw", model: "automation-result" } },
  ],
  ["no visible answer after the result", { answer: false }],
  [
    "a silent unphased answer",
    { answerFields: { content: [{ type: "text", text: "  no_reply  " }] } },
  ],
  ["commentary followed by a silent final answer", { answerFields: mixedAnswer("NO_REPLY") }],
  ["a silent reply split across final blocks", { answerFields: mixedAnswer("NO_RE", "PLY") }],
  ["a split reply target", { answerFields: mixedAnswer("[[reply_", "to:123]]") }],
  ["a tagged silent final", { answerFields: mixedAnswer("<final>NO_REPLY</final>") }],
  ["a split tagged silent final", { answerFields: mixedAnswer("<final>NO_", "REPLY</final>") }],
  ["silence after reasoning", { answerFields: mixedAnswer("<think>checking</think>NO_REPLY") }],
  ["the output of a running command", { largeResult: { details: { status: "running" } } }],
  [
    "a long receipt whose target can still reply",
    { largeResult: { toolName: "sessions_send", details: pendingSend } },
  ],
  [
    "a long list of children that are still running",
    {
      largeResult: {
        toolName: "sessions_yield",
        details: { status: "already_pending", pendingChildren: [{ childSessionKey: "child" }] },
      },
    },
  ],
  [
    "a process list whose omitted entries may still run",
    {
      largeResult: {
        toolName: "process",
        details: {
          persistedDetailsTruncated: true,
          status: "completed",
          originalDetailKeys: ["status", "sessions"],
          sessions: [{ sessionId: "p1", status: "completed" }],
          sessionsTruncated: 40,
        },
      },
    },
  ],
  ["a call that never got its result", { unansweredCall: true }],
  [
    "only streamed commentary after the result",
    {
      answer: false,
      commentaryAfterResult: {
        openclawStreamFallback: {
          replacementText: "STILL_ANALYZING",
          source: "segment",
          itemId: "c",
        },
      },
    },
  ],
  [
    "only phase commentary after the result",
    { answer: false, commentaryAfterResult: { phase: "commentary" } },
  ],
  [
    "an unfinished response (endTurn false) after the result",
    {
      answerFields: {
        endTurn: false,
        content: [
          {
            type: "text",
            text: "TOOL_HEAVY_ANSWER",
            textSignature: JSON.stringify({ v: 1, id: "msg_answer", phase: "final_answer" }),
          },
        ],
      },
    },
  ],
  [
    "unsigned progress alongside an empty final block",
    {
      answerFields: {
        content: [
          { type: "text", text: "STILL_ANALYZING" },
          {
            type: "text",
            text: "  ",
            textSignature: JSON.stringify({ v: 1, id: "msg_answer", phase: "final_answer" }),
          },
        ],
      },
    },
  ],
  [
    "only signature-marked commentary after the result",
    {
      answer: false,
      commentaryAfterResult: {
        content: [
          {
            type: "text",
            text: "STILL_ANALYZING",
            textSignature: JSON.stringify({ v: 1, id: "msg_progress", phase: "commentary" }),
          },
        ],
      },
    },
  ],
  [
    "a settled result followed by a running one for the same call",
    { conflictingDetails: { status: "running", processId: "process-1" } },
  ],
  [
    "a note before the output that names more live processes than the kept start holds",
    {
      largeResult: { toolName: "exec", details: { status: "completed" } },
      largeText: `${processNote(1, 2, 3, 4, 5)}\n\n${"r".repeat(145_000)}`,
    },
  ],
  [
    "a note after the output that names more live processes than the kept end holds",
    {
      largeResult: { toolName: "exec", details: { status: "completed" } },
      largeText: `${"r".repeat(145_000)}\n${processNote(1, 2, 3, 4, 5)}\n`,
    },
  ],
] as const)("still fails an oversized tool exchange with %s", async (_case, options) => {
  const params = await sqliteSeedParams();
  const harness = selectedHarness();
  await runTurn(params, harness, "codex-first");
  const before = await readCodexAppServerBinding(params.sessionFile);
  await appendLargeToolExchange(params, options);
  params.contextTokenBudget = 32_000;
  const offset = harness.requests.length;
  await expect(runTurn(params, harness, "codex-resume")).rejects.toThrow(
    "exceed their rendered allowance",
  );
  expect(harness.requests.slice(offset).some(({ method }) => method === "turn/start")).toBe(false);
  expect((await readCodexAppServerBinding(params.sessionFile))?.historyCoveredThrough).toEqual(
    before?.historyCoveredThrough,
  );
});

it("keeps the allowance error when the saved receipts cannot be read", async () => {
  const params = await sqliteSeedParams();
  const harness = selectedHarness();
  await runTurn(params, harness, "codex-first");
  await appendLargeToolExchange(params);
  params.contextTokenBudget = 32_000;
  vi.spyOn(settlement, "canShortenCodexToolResults").mockRejectedValueOnce(new Error("busy"));
  const offset = harness.requests.length;
  await expect(runTurn(params, harness, "codex-resume")).rejects.toThrow(
    "exceed their rendered allowance",
  );
  expect(harness.requests.slice(offset).some(({ method }) => method === "turn/start")).toBe(false);
});

const savedResult = (fields: Record<string, unknown> = {}, timestamp = 3) => ({
  role: "toolResult" as const,
  toolCallId: "call",
  toolName: "exec",
  content: [{ type: "text" as const, text: "RESULT" }],
  isError: false,
  timestamp,
  ...fields,
});

const dispatchedResult = (name: string, details?: Record<string, unknown>) => ({
  toolName: "tool_call",
  details: { tool: { name }, result: { details } },
});

const truncatedDetails = (fields: Record<string, unknown> = {}) => ({
  details: { persistedDetailsTruncated: true, ...fields },
});

it.each([
  [true, {}],
  [true, { toolName: "bash" }],
  [true, { toolName: "read" }],
  [true, { toolName: "web_fetch", details: { status: 200 } }],
  [true, { toolName: "memory_get", details: { status: "ok" } }],
  [true, { toolName: "memory_get", ...truncatedDetails({ status: "ok" }) }],
  [true, dispatchedResult("memory_get", { status: "ok" })],
  [true, { details: { status: "completed" } }],
  [true, { isError: true, details: { status: "failed" } }],
  [true, { toolName: "process", details: { status: "completed", sessionId: "p1" } }],
  [true, dispatchedResult("process", { status: "completed" })],
  [true, dispatchedResult("read")],
  [true, { toolName: "read", ...truncatedDetails({ originalDetailKeys: ["truncation"] }) }],
  [true, truncatedDetails({ status: "completed", originalDetailKeys: ["status", "aggregated"] })],
  [false, truncatedDetails({ status: "running" })],
  [false, truncatedDetails()],
  [false, { toolName: "dispatch_action", ...truncatedDetails({ status: "completed" }) }],
  [false, { toolName: "process", details: { status: "completed", sessions: [] } }],
  [false, dispatchedResult("process", { status: "completed", sessions: [] })],
  [
    false,
    {
      toolName: "process",
      ...truncatedDetails({ status: "completed", originalDetailKeys: ["status", "sessions"] }),
    },
  ],
  [false, { toolName: "terminal", details: { sessions: [{ status: "running" }] } }],
  [false, { toolName: "sessions_list", details: { sessions: [{ status: "running" }] } }],
  [false, { toolName: "subagents", details: { status: "ok", active: [{ runId: "run-1" }] } }],
  [false, { toolName: "sessions_send", details: pendingSend }],
  [false, dispatchedResult("sessions_send", pendingSend)],
  [false, { toolName: "agents_wait", details: { completed: [], pending: ["run-1"] } }],
  [false, { toolName: "sessions_yield", details: { status: "already_pending" } }],
  [false, { toolName: "openclaw__process", details: { mcpServer: "openclaw" } }],
  [false, { toolName: "spawn_agent" }],
  [false, dispatchedResult("exec", { status: "running" })],
  [false, { toolName: "read", details: { status: "running" } }],
  [false, { details: { status: "approval-pending" } }],
  [false, { details: { status: "interrupted", reason: "sessions_yield" } }],
  [false, { isError: true, details: { reason: "missing_tool_result" } }],
  [false, { isError: true, details: { openclawSyntheticMissingToolResult: true } }],
  [false, { __openclaw: { toolOutput: { outcome: "unknown" } } }],
])("reports %s for shortening %j", (allowed, fields) => {
  expect(settlement.canShortenToolResult(savedResult(fields))).toBe(allowed);
});

it("keeps notes about live processes whole when shortening command output", () => {
  const unconfirmed =
    "OpenClaw could not confirm that every process started by this command stopped. Use background: true for long-running services.";
  for (const note of [processNote(1), unconfirmed]) {
    for (const [before, after, allowed] of [
      [1_000 - note.length, 9_000, true],
      [1_001 - note.length, 9_000, false],
      [4_000, 4_000, false],
      [9_000, 1_000 - note.length, true],
      [9_000, 1_001 - note.length, false],
    ] as const) {
      const content = [{ type: "text", text: `${"r".repeat(before)}${note}${"r".repeat(after)}` }];
      const details = { status: "completed" };
      for (const command of [
        { toolName: "exec", details },
        { toolName: "process", details },
        dispatchedResult("exec", details),
      ]) {
        expect(settlement.canShortenToolResult(savedResult({ ...command, content }))).toBe(allowed);
      }
      for (const other of [{ toolName: "read" }, { toolName: "bash" }, dispatchedResult("read")]) {
        expect(settlement.canShortenToolResult(savedResult({ ...other, content }))).toBe(true);
      }
    }
  }
});

it("checks every saved result of the requested call across pages", async () => {
  const params = await sqliteSeedParams();
  const settled = (calls: Array<[string, number]>) =>
    settlement.canShortenCodexToolResults(
      {
        sessionFile: params.sessionFile,
        sessionId: params.sessionId,
        sessionTarget: params.sessionTarget,
      },
      new Set(calls.map(([id, timestamp]) => `${timestamp}:${id}`)),
    );
  const append = (message: Parameters<typeof appendSqliteHistoryMessage>[1]) =>
    appendSqliteHistoryMessage(params, message);
  const call = (timestamp: number) => ({
    ...assistantMessage("", timestamp),
    content: [{ type: "toolCall" as const, id: "call", name: "exec", arguments: {} }],
    stopReason: "toolUse" as const,
  });
  await append(call(1));
  await append(savedResult({ details: { status: "running" } }, 2));
  await append(userMessage("q".repeat(5_000_000), 3));
  await append(call(4));
  expect(await settled([["call", 4]])).toBe(false);
  await append(savedResult({ details: { status: "completed" } }, 5));
  expect(await settled([["call", 4]])).toBe(true);
  expect(await settled([["call", 1]])).toBe(false);
  expect(await settled([["other", 4]])).toBe(false);
  await append(savedResult({ details: { status: "running" } }, 6));
  expect(await settled([["call", 4]])).toBe(false);
});

it("shortens only oversized results of exchanges that completed with a visible answer", () => {
  const call = (id: string, timestamp: number, text = "") => ({
    ...assistantMessage(text, timestamp),
    content: [
      ...(text ? [{ type: "text" as const, text }] : []),
      { type: "toolCall" as const, id, name: "read", arguments: {} },
    ],
    stopReason: "toolUse" as const,
  });
  const result = (id: string, timestamp: number, chars = 8_001) => ({
    role: "toolResult" as const,
    toolCallId: id,
    toolName: "read",
    content: [{ type: "text" as const, text: "r".repeat(chars) }],
    isError: false,
    timestamp,
  });
  const question = userMessage("QUESTION", 1);
  const answer = assistantMessage("ANSWER", 9);
  const scheduled = {
    ...assistantMessage("Scheduled report", 4),
    provider: "openclaw",
    model: "automation-result",
  };
  const literal = assistantMessage("NO_REPLY\nNO_REPLY", 5);
  const shortened = {
    ...result("a", 3),
    content: [
      {
        type: "text",
        text: `${"r".repeat(1_000)}\n[Output omitted to fit the history allowance: 6001 characters. The saved transcript keeps it in full.]\n${"r".repeat(1_000)}`,
      },
    ],
  };
  for (const end of [[literal], [scheduled, answer]]) {
    const before = [question, call("a", 2, "CHECKING")];
    expect(omitLargeCodexToolResults([...before, result("a", 3), ...end])).toEqual({
      messages: [...before, shortened, ...end],
      calls: new Set(["2:a"]),
    });
  }
  const kept = [call("a", 6), result("a", 7, 8_000), answer];
  expect(
    omitLargeCodexToolResults([
      question,
      call("a", 2),
      result("a", 3),
      assistantMessage("ONE", 4),
      userMessage("AGAIN", 5),
      ...kept,
    ]),
  ).toMatchObject({ messages: expect.arrayContaining(kept), calls: new Set(["2:a"]) });
  for (const rows of [
    ...[
      "[[reply_to_current]]",
      "[[audio_as_voice]]",
      "[[reply_to_current]] NO_REPLY",
      "<think>working</think>",
    ].map((text) => [question, call("a", 2), result("a", 3), assistantMessage(text, 9)]),
    [question, answer],
    [question, call("a", 2), result("a", 3, 8_000), answer],
    [question, call("a", 2), call("a", 3), result("a", 4), result("a", 5), answer],
    [question, call("a", 2), result("a", 3), result("a", 4), answer],
    [question, call("a", 2), userMessage("STEER", 3), result("a", 4), answer],
    [question, call("a", 2), result("a", 3), userMessage("NEXT", 4), answer],
    [question, result("a", 3), answer],
    [question, call("a", 2), result("a", 3), { ...answer, stopReason: "error" }],
  ]) {
    expect(omitLargeCodexToolResults(rows as AgentMessage[])).toBeUndefined();
  }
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
