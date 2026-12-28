import assert from "node:assert/strict";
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
import { persistCodexContextCompactionActivity } from "./context-compaction-activity.js";
import { buildCodexSelectedHistoryItems } from "./context-engine-history-items.js";
import { createCodexNativeSubagentHistoryOwner } from "./native-subagent-history-owner.js";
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
import {
  readCodexAppServerBinding,
  testCodexAppServerBindingStore,
} from "./session-binding.test-helpers.js";
import {
  attachSqliteSessionTarget,
  appendSqliteHistoryMessage,
  readTranscriptMessagesByIdentity,
} from "./sqlite-session.test-helpers.js";
import { isCodexTurnContextHandoff } from "./test-support.js";
import { attachCodexMirrorIdentity } from "./upstream-prompt-provenance.js";

const fullRead = vi.hoisted(() => ({ fails: false }));
vi.mock("./attempt-context.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./attempt-context.js")>();
  return {
    ...actual,
    readMirroredSessionHistoryMessages: async (
      params: Parameters<typeof actual.readMirroredSessionHistoryMessages>[0],
    ) => {
      if (fullRead.fails && !params.startAtSecondNewest) {
        throw new Error("FULL_READ_FAILED");
      }
      return await actual.readMirroredSessionHistoryMessages(params);
    },
  };
});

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
    const failed = harness.requests.slice(offset);
    expect(failed.some(({ method }) => method === "thread/start")).toBe(false);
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

it("reuses ordinary history on replacement when only one compaction exists", async () => {
  const { params } = hostSeedParams();
  params.hostCapabilities = { ...params.hostCapabilities, prepareBoundedSeed: undefined };
  await attachSqliteSessionTarget(params, path.join(tempDir, "single.sqlite"), params.sessionId);
  await appendSqliteHistoryMessage(params, userMessage("ORIGINAL_GOAL", 1));
  const harness = selectedHarness();
  await runTurn(params, harness, "first");
  await persistCodexContextCompactionActivity({
    sessionTarget: params.sessionTarget,
    threadId: "thread-selected-1",
    turnId: "turn-1",
    itemId: "first",
    timestamp: 3,
  });
  await runTurn(params, harness, "compacted");
  const binding = await readCodexAppServerBinding(params.sessionFile);
  await writeCodexAppServerBinding(params.sessionFile, {
    ...binding!,
    networkProxyConfigFingerprint: "retired-proxy",
  });
  fullRead.fails = true;
  try {
    const sent = await runTurn(params, harness, "replace", "thread-selected-2");
    expect(JSON.stringify(sent)).toContain("ORIGINAL_GOAL");
  } finally {
    fullRead.fails = false;
  }
});

it.each([
  { setup: "default", hostSeed: false, why: "for new tools", by: "tools", readFails: false },
  { setup: "host-seeded", hostSeed: true, why: "for new tools", by: "tools", readFails: false },
  {
    setup: "default",
    hostSeed: false,
    why: "when the next message fills it",
    by: "full",
    readFails: false,
  },
  {
    setup: "default",
    hostSeed: false,
    why: "for a new proxy after a failed read",
    by: "proxy",
    readFails: true,
  },
  {
    setup: "default",
    hostSeed: false,
    why: "when full after a failed read",
    by: "full",
    readFails: true,
  },
])("preserves hook history across a $setup thread replacement $why", async (row) => {
  const { hostSeed, by, readFails } = row;
  const { params, previous } = hostSeedParams();
  params.contextTokenBudget = 200_000;
  if (!hostSeed) {
    params.hostCapabilities = { ...params.hostCapabilities, prepareBoundedSeed: undefined };
  }
  await attachSqliteSessionTarget(params, path.join(tempDir, "compacted.sqlite"), params.sessionId);
  let replacing = false;
  const beforePromptBuild = vi.fn(async (event: unknown) =>
    replacing && JSON.stringify(event).includes("ORIGINAL_GOAL")
      ? { appendSystemContext: "HOOK_SAW_GOAL" }
      : undefined,
  );
  initializeGlobalHookRunner(
    createMockPluginRegistry([{ hookName: "before_prompt_build", handler: beforePromptBuild }]),
  );
  await appendSqliteHistoryMessage(params, userMessage("ORIGINAL_GOAL", 1));
  await appendSqliteHistoryMessage(params, previous("FIRST_ANSWER", 2));
  await appendSqliteHistoryMessage(params, userMessage("界".repeat(30_000), 2));
  await appendSqliteHistoryMessage(params, previous("SECOND_ANSWER", 2));
  const harness = selectedHarness();
  await runTurn(params, harness, "codex-first");
  for (const [itemId, text] of [
    ["first", "SECOND_WINDOW"],
    ["second", "THIRD_WINDOW"],
  ] as const) {
    await persistCodexContextCompactionActivity({
      sessionTarget: params.sessionTarget,
      threadId: "thread-selected-1",
      turnId: "turn-1",
      itemId,
      timestamp: 3,
    });
    await appendSqliteHistoryMessage(params, userMessage(text, 4));
  }
  await runTurn(params, harness, "codex-compacted");
  beforePromptBuild.mockClear();
  const later = Date.now() + 60_000;
  await appendSqliteHistoryMessage(params, userMessage("OFF_THREAD_QUESTION", later));
  await appendSqliteHistoryMessage(params, previous("OFF_THREAD_ANSWER", later + 1));
  const resumed = await runTurn(params, harness, "codex-healthy");
  expect(resumed.some(({ method }) => method === "thread/start")).toBe(false);
  expect(JSON.stringify(resumed)).toContain("OFF_THREAD_ANSWER");
  expect(JSON.stringify(resumed)).not.toContain("ORIGINAL_GOAL");
  const hookInput = JSON.stringify(beforePromptBuild.mock.calls[0]?.[0]);
  expect(hookInput).toContain("SECOND_WINDOW");
  expect(hookInput).toContain("ORIGINAL_GOAL");

  const muchLater = later + 120_000;
  await appendSqliteHistoryMessage(params, userMessage("LATER_QUESTION", muchLater));
  await appendSqliteHistoryMessage(params, previous("LATER_ANSWER", muchLater + 1));
  if (by === "full") {
    const rollout = path.join(
      params.agentDir!,
      "codex-home",
      "sessions",
      "rollout-thread-selected-1.jsonl",
    );
    await fs.mkdir(path.dirname(rollout), { recursive: true });
    const usage = { total_token_usage: { total_tokens: 479_000 }, model_context_window: 500_000 };
    await fs.writeFile(
      rollout,
      JSON.stringify({ type: "event_msg", payload: { type: "token_count", info: usage } }),
    );
  } else {
    const binding = await readCodexAppServerBinding(params.sessionFile);
    await writeCodexAppServerBinding(
      params.sessionFile,
      by === "proxy"
        ? { ...binding!, networkProxyConfigFingerprint: "retired-proxy" }
        : { ...binding!, dynamicToolsFingerprint: JSON.stringify([{ name: "retired-tool" }]) },
    );
  }
  replacing = true;
  params.prompt = `LATER_PROMPT ${"y".repeat(40_000)}`;
  if (readFails) {
    const binding = await readCodexAppServerBinding(params.sessionFile);
    assert(binding);
    const identity = {
      kind: "session" as const,
      agentId: "main",
      sessionKey: params.sessionKey,
      sessionId: params.sessionId,
    };
    const owner = createCodexNativeSubagentHistoryOwner({
      sessionId: params.sessionId,
      parentThreadId: binding.threadId,
      binding,
    });
    assert(owner);
    const receipt = {
      parentTurnId: "parent-turn",
      callId: "call-one",
      childThreadId: "child-thread",
      submissionId: "child-turn-b",
      predecessorRunId: "codex-thread:child-thread:turn:child-turn-a",
      predecessorNativeTurnId: "child-turn-a",
    };
    const store = testCodexAppServerBindingStore;
    const assertCurrent = () => expect(store.read(identity)?.threadId).toBe(binding.threadId);
    const mutation = { kind: "record-native-subagent-submission", owner, receipt } as const;
    await expect(store.mutate(identity, mutation, assertCurrent)).resolves.toBe(true);
    const offset = harness.requests.length;
    initializeGlobalHookRunner(createMockPluginRegistry([]));
    fullRead.fails = true;
    try {
      await expect(
        runCodexAppServerAttempt({ ...params, runId: "codex-read-fails" }),
      ).rejects.toThrow("FULL_READ_FAILED");
    } finally {
      fullRead.fails = false;
      initializeGlobalHookRunner(
        createMockPluginRegistry([{ hookName: "before_prompt_build", handler: beforePromptBuild }]),
      );
    }
    expect(await store.readNativeSubagentSubmissions(identity, owner)).toEqual([receipt]);
    const failed = harness.requests.slice(offset);
    expect(failed.some(({ method }) => method === "thread/start")).toBe(false);
  }
  const replaced = await runTurn(params, harness, "codex-replaced", "thread-selected-2");
  const threadStart = replaced.find(({ method }) => method === "thread/start");
  expect(threadStart).toBeDefined();
  expect(JSON.stringify(replaced)).toContain("ORIGINAL_GOAL");
  expect(JSON.stringify(replaced)).toContain("LATER_ANSWER");
  if (by === "full") {
    expect(JSON.stringify(threadStart)).toContain("HOOK_SAW_GOAL");
  }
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
