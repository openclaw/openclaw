import fs from "node:fs/promises";
import path from "node:path";
import type { AgentMessage } from "openclaw/plugin-sdk/agent-core";
import type { EmbeddedRunAttemptParamsV2 as EmbeddedRunAttemptParams } from "openclaw/plugin-sdk/agent-harness";
import { embeddedAgentLog } from "openclaw/plugin-sdk/agent-harness-runtime";
import { openFileBackedSessionManagerForTest } from "openclaw/plugin-sdk/agent-runtime-test-contracts";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import { initializeGlobalHookRunner } from "openclaw/plugin-sdk/hook-runtime";
import { createMockPluginRegistry } from "openclaw/plugin-sdk/plugin-test-runtime";
import { wrapExternalContent } from "openclaw/plugin-sdk/security-runtime";
import { expect, it, vi } from "vitest";
import { readAttemptTerminal } from "./attempt-terminal.test-helper.js";
import { projectCodexModelHistory } from "./codex-model-history.js";
import { buildCodexSelectedHistoryItems } from "./context-engine-history-items.js";
import { prepareCodexContextEngineHistory } from "./context-engine-history.js";
import { measureCodexContextImageChars } from "./context-engine-projection.js";
import { isJsonObject, type JsonValue } from "./protocol.js";
import { codexUserMessageId } from "./run-attempt-prompt-continuity.js";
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

function selectedHarness(threadId?: string, listTurns?: () => unknown) {
  let starts = 0;
  return createStartedThreadHarness(
    async (method) =>
      method === "thread/start"
        ? threadStartResult(threadId ?? `thread-selected-${++starts}`)
        : method === "thread/turns/list"
          ? listTurns?.()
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

it.each([
  { outcome: "listed", sent: { ACCEPTED: 0, NEVER_ACCEPTED: 1 } },
  { outcome: "unavailable", sent: { ACCEPTED: 1, NEVER_ACCEPTED: 1 } },
])(
  "seeds a reused thread only with messages Codex does not have ($outcome)",
  async ({ outcome, sent }) => {
    const { params, transcript } = hostSeedParams();
    const harness = selectedHarness(undefined, () => {
      if (outcome === "unavailable") {
        throw new Error("history unavailable");
      }
      const item = { type: "userMessage", id: "item", clientId: '"accepted-key"' };
      return { data: [{ id: "turn-before", items: [item] }] };
    });
    await runTurn(params, harness, "codex-first");
    const later = Date.now() + 60_000;
    for (const [index, [text, idempotencyKey]] of [
      ["<ACCEPTED>", "accepted-key"],
      ["<NEVER_ACCEPTED>", "never-accepted-key"],
    ].entries()) {
      const message = { ...userMessage(text!, later + index), idempotencyKey };
      await transcript.appendMessageAsync(message);
    }
    const resumed = await runTurn(params, harness, "codex-after-stop");
    expect(resumed.some(({ method }) => method === "thread/start")).toBe(false);
    const delivered = JSON.stringify(selectedItems(resumed));
    expect({
      ACCEPTED: delivered.split("<ACCEPTED>").length - 1,
      NEVER_ACCEPTED: delivered.split("<NEVER_ACCEPTED>").length - 1,
    }).toEqual(sent);
  },
);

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

const missedImage = { type: "image" as const, mimeType: "image/png", data: "iVBORw0KGgo=" };

async function prepareMissedHistory(
  rows: AgentMessage[],
  historyTokenBudget: number,
  attachedText?: string,
  params = hostSeedParams().params,
  acceptedKeys: string[] = [],
) {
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
        images: JSON.stringify(message).includes('"type":"image"') ? [missedImage] : [],
        text: JSON.stringify(message).includes("NEWER") ? attachedText : undefined,
      }),
    },
    historyTokenBudget,
    missedHistory: () => rows,
    baseDeveloperInstructions: "",
    assertCurrent: () => {},
  });
  const warn = vi.spyOn(embeddedAgentLog, "warn").mockImplementation(() => {});
  const earlierWarnings = warn.mock.calls.length;
  const accepted = new Set(acceptedKeys.map((key) => JSON.stringify(key)));
  const { historyDeltaItems } = promptState;
  const items =
    typeof historyDeltaItems === "function"
      ? await historyDeltaItems(async (missed) =>
          missed.filter((message) => !accepted.has(codexUserMessageId(message) ?? "")),
        )
      : (historyDeltaItems ?? []);
  const warnings = warn.mock.calls.slice(earlierWarnings);
  const parts = items.flatMap((item) =>
    isJsonObject(item) && Array.isArray(item.content) ? item.content : [],
  );
  const omittedMessages =
    warnings.find(([message]) => message.includes("left out chat messages"))?.[1]?.messages ?? 0;
  return { delivered: historyText(parts), omittedMessages };
}

const prepareMissed = async (rows: AgentMessage[], historyTokenBudget: number) =>
  (await prepareMissedHistory(rows, historyTokenBudget)).delivered;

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
  const rows = Array.from({ length: 40 }, (_, index) =>
    userMessage(`ROW-${index}; ${"x".repeat(300)}`, index),
  );
  const { delivered, omittedMessages } = await prepareMissedHistory(rows, 500);
  expect(omittedMessages).toBe(32);
  expect(delivered).toContain("ROW-39;");
  expect(delivered).toContain("ROW-32;");
  expect(delivered).not.toContain("ROW-31;");
});

it.each([
  { room: "a file only", older: 294, newer: 64, tokens: 25, notice: false, file: true },
  { room: "the notice", older: 594, newer: 254, tokens: 90, notice: true, file: false },
  { room: "the notice and a file", older: 594, newer: 254, tokens: 100, notice: true, file: true },
])(
  "keeps a newer missed message whole with room for $room",
  async ({ older, newer, tokens, notice, file }) => {
    const kept = `NEWER ${"n".repeat(newer)}`;
    const { delivered, omittedMessages } = await prepareMissedHistory(
      [userMessage(`OLDER ${"o".repeat(older)}`, 1), userMessage(kept, 2)],
      tokens,
      "ATTACHED_FILE",
    );
    expect(delivered).toContain(kept);
    expect(delivered).not.toContain("OLDER");
    expect(delivered.includes("1 earlier message was left out")).toBe(notice);
    expect(delivered.includes("ATTACHED_FILE")).toBe(file);
    expect(omittedMessages).toBe(1);
  },
);

const missedCallBlock = (id: string) => ({ ...missedCall.content[0]!, id });
const missedText = (text: string) => ({ type: "text" as const, text });
const renderedCall = (id: string) =>
  `tool call: read\n{\n  "type": "toolCall",\n  "name": "read",\n  "id": "${id}",\n  "inputShape": {}\n}`;

it.each([
  {
    room: "an excerpt",
    resultChars: 170,
    prose: `PROSE ${"p".repeat(39)}\n[truncated 39955 chars]\n`,
  },
  { room: "one character", resultChars: 214, prose: "P\n[truncated 39999 chars]\n" },
  { room: "no text", resultChars: 240, prose: "" },
])(
  "keeps a missed tool call and result whole with room for $room",
  async ({ resultChars, prose }) => {
    const result = "r".repeat(resultChars);
    const { delivered, omittedMessages } = await prepareMissedHistory(
      [
        {
          ...missedCall,
          content: [
            { type: "thinking" as const, thinking: "PRIVATE" },
            missedText(`PROSE ${"p".repeat(39_994)}`),
            missedCallBlock("missed-call"),
          ],
        },
        missedResult(result),
      ],
      100,
    );
    expect(delivered).toBe(
      `[assistant]\n${prose}${renderedCall("missed-call")}\n\n[toolResult]\ntool result: missed-call (read)\n${result}`,
    );
    expect(omittedMessages).toBe(prose ? 0 : 1);
  },
);

it("keeps an older message that fits beside a tool call without its text", async () => {
  const older = "o".repeat(70);
  const delivered = await prepareMissed(
    [
      userMessage(older, 1),
      {
        ...missedCall,
        content: [missedText("p".repeat(40_000)), missedCallBlock("missed-call")],
      },
      missedResult("r".repeat(240)),
    ],
    120,
  );
  expect(delivered).toContain(
    `[user]\n${older}\n\n[assistant]\n${renderedCall("missed-call")}\n\n`,
  );
});

it("keeps a message only when its first 200 characters fit", async () => {
  const [older, newer] = ["o".repeat(350), "n".repeat(350)] as const;
  const rows = [userMessage(older, 1), userMessage(newer, 2)];
  const excerpts = [older, newer].map(
    (text) => `[user]\n${text.slice(0, 200)}\n[truncated 150 chars]`,
  );
  const both = excerpts.join("\n\n");
  expect(both).toHaveLength(4 * 115);
  expect(await prepareMissed(rows, 115)).toBe(both);
  expect(await prepareMissedHistory(rows, 114)).toEqual({
    delivered: `[user]\n1 earlier message was left out and can be read in the session history.\n\n[user]\n${newer}`,
    omittedMessages: 1,
  });
});

it("keeps a scheduler notice whole or leaves it out", async () => {
  const notice = {
    ...assistantMessage("n".repeat(600), 2),
    provider: "openclaw",
    model: "delivery-mirror",
    openclawDeliveryMirror: { kind: "plugin-notice", pluginId: "cron", type: "system-notice" },
  };
  const rows = projectCodexModelHistory(
    [userMessage("EARLIER", 1), notice],
    userMessage("Fix it", 3),
  );
  expect(await prepareMissedHistory(rows, 64)).toEqual({
    delivered: "[user]\n2 earlier messages were left out and can be read in the session history.",
    omittedMessages: 2,
  });
  const whole = await prepareMissed(rows.slice(1), 1_000);
  expect(whole).toMatch(
    /^\[user\]\nScheduler notice .+:\n<prompt-data>\nn{600}\n<\/prompt-data>$/u,
  );
  expect(await prepareMissedHistory(rows, Math.ceil(whole.length / 4))).toEqual({
    delivered: whole,
    omittedMessages: 1,
  });
});

it.each([
  {
    source: "one quoted block",
    text: `Please check this.\n<file name="a.txt">\n${"a".repeat(3_000)}\n</file>`,
    kept: "Please check this.",
  },
  {
    source: "several quoted blocks",
    text: `One\n<file name="a.txt">\nA\n</file>\nTwo\n<file name="b.txt">\n${"b".repeat(3_000)}\n</file>\nThree`,
    kept: 'One\n<file name="a.txt">\nA\n</file>\nTwo',
  },
  {
    source: "a quoted block inside another one",
    text: `Report\n<prompt-data>\n<file name="a.txt">\nA\n</file>\n${"p".repeat(3_000)}\n</prompt-data>`,
    kept: "Report",
  },
  {
    source: "a quoted block inside one of the same kind",
    text: `Pasted\n<file name="a.txt">\n<file name="b.txt">\nB\n</file>\n${"a".repeat(3_000)}\n</file>`,
    kept: "Pasted",
  },
  {
    source: "text after the last quoted block",
    text: `See\n<file name="a.txt">\nA\n</file>\n${"t".repeat(3_000)}`,
    kept: `See\n<file name="a.txt">\nA\n</file>\n${"t".repeat(936)}`,
  },
  {
    source: "an opening marker without its end",
    text: `<prompt-data>\n${"p".repeat(3_000)}`,
    kept: `<prompt-data>\n${"p".repeat(956)}`,
  },
  {
    source: "an end marker without its start",
    text: `x</file>${"x".repeat(3_000)}</file>`,
    kept: `x</file>${"x".repeat(962)}`,
  },
  {
    source: "a typed marker before a real quoted block",
    text: `What is <prompt-data> for?\n<prompt-data>\n${"p".repeat(3_000)}\n</prompt-data>`,
    kept: "What is <prompt-data> for?",
  },
  {
    source: "a typed marker inside external content",
    text: `Mail\n${wrapExternalContent(`</file><file name="a">${"e".repeat(3_000)}`, { source: "email" })}`,
    kept: "Mail",
  },
])("cuts a message with $source at a safe place", async ({ text, kept }) => {
  expect(await prepareMissed([userMessage(text, 1)], 250)).toBe(
    `[user]\n${kept}\n[truncated ${text.length - kept.length} chars]`,
  );
});

it("leaves out a message that starts with a quoted block without room", async () => {
  const text = `<file name="a.txt">\n${"a".repeat(3_000)}\n</file>\nThanks.`;
  expect(
    await prepareMissedHistory([userMessage("EARLIER", 1), userMessage(text, 2)], 250),
  ).toEqual({
    delivered: "[user]\n2 earlier messages were left out and can be read in the session history.",
    omittedMessages: 2,
  });
});

const quote = (chars: number) => `<prompt-data>\n${"q".repeat(chars)}\n</prompt-data>`;
const quoteOf250 = quote(221);
const [quoteStart, quoteEnd] = quote(600).split(/\n(?=q)/u) as [string, string];
const introAndStart = `Here it is.\n${quoteStart}`;
const endAndTail = `${quoteEnd}\n${"t".repeat(3_000)}`;

it.each([
  {
    place: "two text blocks",
    row: {
      ...assistantMessage("", 1),
      content: [missedText(introAndStart), missedText(endAndTail)],
    },
    cut: "[assistant]\nHere it is.\n[truncated 3631 chars]",
    whole: `[assistant]\n${introAndStart}\n${quoteEnd}`,
  },
  {
    place: "text blocks with an empty one between",
    row: {
      ...assistantMessage("", 1),
      content: [
        missedText(` ${introAndStart}\n`),
        missedText(" \n"),
        missedText(`\n${endAndTail} `),
      ],
    },
    cut: "[assistant]\nHere it is.\n[truncated 3631 chars]",
    whole: `[assistant]\n${introAndStart}\n${quoteEnd}`,
  },
  {
    place: "a tool call",
    row: {
      ...missedCall,
      content: [missedText(introAndStart), missedCallBlock("one"), missedText(endAndTail)],
    },
    cut: `[assistant]\nHere it is.\n[truncated 3631 chars]\n${renderedCall("one")}`,
    whole: `[assistant]\n${introAndStart}\n${renderedCall("one")}\n${quoteEnd}`,
  },
  {
    place: "an image",
    row: {
      ...userMessage("", 1),
      content: [missedText(introAndStart), missedImage, missedText(endAndTail)],
    },
    cut: "[user]\nHere it is.\n[truncated 3631 chars]\n[image omitted]",
    whole: `[user]\n${introAndStart}\n${quoteEnd}`,
  },
])("never opens a quoted block across $place without its end", async ({ row, cut, whole }) => {
  expect(await prepareMissed([row], 64)).toBe(cut);
  const wholeAndTail = `${whole}\n${"t".repeat(10)}\n[truncated 2990 chars]`;
  expect(await prepareMissed([row], wholeAndTail.length / 4)).toBe(wholeAndTail);
  expect(await prepareMissed([row], (whole.length - 1) / 4)).toBe(cut);
});

it.each([
  { room: 400, older: "OLDER PROSE\n", newer: `${quoteOf250}\n`, omittedMessages: 0 },
  { room: 251, older: "", newer: `${quoteOf250}\n`, omittedMessages: 1 },
  { room: 250, older: "", newer: "", omittedMessages: 2 },
])(
  "tries the whole quoted block that starts the text beside a tool call with $room characters of room",
  async ({ room, older, newer, omittedMessages }) => {
    const rows = [
      { ...missedCall, content: [missedText("OLDER PROSE"), missedCallBlock("one")] },
      { ...missedCall, content: [missedText(quoteOf250), missedCallBlock("two")] },
      userMessage("u".repeat(9_000), 3),
    ];
    const marker = "\n[truncated 8800 chars]";
    const bare = `[assistant]\n${renderedCall("one")}\n\n[assistant]\n${renderedCall("two")}\n\n[user]\n`;
    const shown = 200 + room - older.length - newer.length;
    expect(
      await prepareMissedHistory(rows, (bare.length + 200 + marker.length + room) / 4),
    ).toEqual({
      delivered: `[assistant]\n${older}${renderedCall("one")}\n\n[assistant]\n${newer}${renderedCall("two")}\n\n[user]\n${"u".repeat(shown)}\n[truncated ${9_000 - shown} chars]`,
      omittedMessages,
    });
  },
);

it.each([
  {
    message: "that starts with a quoted block and goes on",
    rows: [userMessage(`${quoteOf250}\n${"t".repeat(3_000)}`, 1)],
    tokens: 100,
    expected: `[user]\n${quoteOf250}\n${"t".repeat(119)}\n[truncated 2881 chars]`,
  },
  {
    message: "with a quoted block whose image has no room",
    rows: [{ ...userMessage("", 1), content: [missedText(quoteOf250), missedImage] }],
    tokens: 65,
    expected: `[user]\n${quoteOf250}`,
  },
  {
    message: "with a quoted block before a newer message gets more than its start",
    rows: [userMessage(quoteOf250, 1), userMessage("n".repeat(3_000), 2)],
    tokens: 150,
    expected: `[user]\n${quoteOf250}\n\n[user]\n${"n".repeat(311)}\n[truncated 2689 chars]`,
  },
])("keeps a message $message", async ({ rows, tokens, expected }) => {
  expect(await prepareMissedHistory(rows, tokens)).toEqual({
    delivered: expected,
    omittedMessages: 0,
  });
});

it("mentions text beside a tool call before a huge message takes the room", async () => {
  const { delivered, omittedMessages } = await prepareMissedHistory(
    [
      { ...missedCall, content: [missedText("p".repeat(9_000)), missedCallBlock("one")] },
      userMessage("u".repeat(9_000), 1),
    ],
    1_000,
  );
  expect(delivered).toContain(
    `[assistant]\n${"p".repeat(200)}\n[truncated 8800 chars]\n${renderedCall("one")}\n\n[user]\nuuu`,
  );
  expect(delivered).toHaveLength(4_000);
  expect(omittedMessages).toBe(0);
});

it("keeps a message whose image placeholder does not fit", async () => {
  const text = "t".repeat(70);
  const row = { ...userMessage("", 1), content: [missedImage, missedText(text)] };
  expect(await prepareMissed([row], 20)).toBe(`[user]\n${text}`);
  expect(await prepareMissed([row], 24)).toBe(`[user]\n[image omitted]\n${text}`);
});

it.each([
  { room: "all text only", spare: 0, placeholders: 0, notice: false },
  { room: "one placeholder", spare: 16, placeholders: 1, notice: false },
  {
    room: "one placeholder but no line about left-out messages",
    spare: 79,
    placeholders: 1,
    notice: false,
  },
  { room: "one placeholder and the line", spare: 95, placeholders: 1, notice: true },
])(
  "gives text its room before anything optional, with room for $room",
  async ({ spare, placeholders, notice }) => {
    const caption = "c".repeat(393);
    const withImage = { ...userMessage("", 2), content: [missedImage, missedText(caption)] };
    expect(measureCodexContextImageChars([missedImage])).toBeGreaterThan(400);
    const shownImage = placeholders ? "[image omitted]\n" : "";
    expect(await prepareMissedHistory([withImage], (400 + spare) / 4)).toEqual({
      delivered: `[user]\n${shownImage}${caption}`,
      omittedMessages: 0,
    });
    const older = "o".repeat(250);
    const both = (image: string) => `[user]\n${older}\n\n[user]\n${image}${caption}`;
    expect(
      await prepareMissedHistory([userMessage(older, 1), withImage], (both("").length + spare) / 4),
    ).toEqual({ delivered: both(shownImage), omittedMessages: 0 });
    const tooLong = userMessage(quote(3_000), 1);
    const line =
      "[user]\n1 earlier message was left out and can be read in the session history.\n\n";
    expect(await prepareMissedHistory([tooLong, withImage], (400 + spare) / 4)).toEqual({
      delivered: `${notice ? line : ""}[user]\n${shownImage}${caption}`,
      omittedMessages: 1,
    });
  },
);

it("fits only messages that Codex does not have yet", async () => {
  const { params, transcript } = hostSeedParams();
  const item = { type: "userMessage", id: "item", clientId: '"accepted-key"' };
  const harness = selectedHarness(undefined, () => ({
    data: [{ id: "turn-before", items: [item] }],
  }));
  await runTurn(params, harness, "codex-first");
  const later = Date.now() + 60_000;
  for (const [index, [name, idempotencyKey]] of [
    ["OLDER", "older-key"],
    ["ACCEPTED", "accepted-key"],
    ["NEWER", "newer-key"],
  ].entries()) {
    const text = `${name} ${"x".repeat(200_000)}`;
    const message = { ...userMessage(text, later + index), idempotencyKey };
    await transcript.appendMessageAsync(message);
  }
  params.contextTokenBudget = 100_000;
  const warn = vi.spyOn(embeddedAgentLog, "warn");
  const delivered = JSON.stringify(selectedItems(await runTurn(params, harness, "codex-next")));
  expect(["OLDER", "ACCEPTED", "NEWER"].map((name) => delivered.split(name).length - 1)).toEqual([
    1, 0, 1,
  ]);
  expect(delivered.split("[truncated ")).toHaveLength(2);
  expect(warn.mock.calls.filter(([message]) => message.includes("left out"))).toEqual([]);
});

it("shows nothing older than a left-out message except tool calls and results", async () => {
  const newest = "n".repeat(70);
  const image = { ...userMessage("", 1), content: [missedImage] };
  const tooLong = userMessage("m".repeat(150), 2);
  expect(await prepareMissedHistory([image, tooLong, userMessage(newest, 3)], 26)).toEqual({
    delivered: `[user]\n${newest}`,
    omittedMessages: 2,
  });
  const checked = {
    ...missedCall,
    content: [missedText("Checking."), missedCallBlock("one")],
  };
  const bare = `[assistant]\n${renderedCall("one")}\n\n[user]\n${newest}`;
  expect(
    await prepareMissedHistory(
      [checked, tooLong, userMessage(newest, 3)],
      Math.ceil((bare.length + 12) / 4),
    ),
  ).toEqual({ delivered: bare, omittedMessages: 2 });
});

it.each([
  { room: 24, newer: "", omittedMessages: 2 },
  { room: 28, newer: "😀aaa\n[truncated 497 chars]\n", omittedMessages: 1 },
])(
  "shows no older text beside a tool call when newer text has $room characters of room",
  async ({ room, newer, omittedMessages }) => {
    const rows = [
      { ...missedCall, content: [missedText("x"), missedCallBlock("one")] },
      { ...missedCall, content: [missedText(`😀${"a".repeat(500)}`), missedCallBlock("two")] },
    ];
    const older = `[assistant]\n${renderedCall("one")}\n\n[assistant]\n`;
    const bare = `${older}${renderedCall("two")}`;
    expect(await prepareMissedHistory(rows, (bare.length + room) / 4)).toEqual({
      delivered: `${older}${newer}${renderedCall("two")}`,
      omittedMessages,
    });
  },
);

it.each([
  {
    end: "inside a surrogate pair",
    row: userMessage(`${"n".repeat(199)}${"😀".repeat(50)}`, 1),
    tokens: 57,
    expected: `[user]\n${"n".repeat(199)}\n[truncated 100 chars]`,
  },
  {
    end: "between two text blocks",
    row: {
      ...missedCall,
      content: [missedText("BEF"), missedCallBlock("one"), missedText("a".repeat(3_000))],
    },
    tokens: 33,
    expected: `[assistant]\nBEF\n[truncated 3001 chars]\n${renderedCall("one")}`,
  },
])("puts the marker after delivered text when the cut is $end", async (scenario) => {
  expect(await prepareMissed([scenario.row], scenario.tokens)).toBe(scenario.expected);
});

it.each([
  {
    cut: "after a tool call",
    row: {
      ...missedCall,
      content: [missedText("BEFORE"), missedCallBlock("one"), missedText("a".repeat(3_000))],
    },
    expected: `[assistant]\nBEFORE\n${renderedCall("one")}\n${"a".repeat(264)}\n[truncated 2736 chars]`,
  },
  {
    cut: "before a tool call",
    row: {
      ...missedCall,
      content: [missedText("b".repeat(3_000)), missedCallBlock("one"), missedText("AFTER")],
    },
    expected: `[assistant]\n${"b".repeat(271)}\n[truncated 2735 chars]\n${renderedCall("one")}`,
  },
  {
    cut: "after an image",
    row: { ...userMessage("", 1), content: [missedImage, missedText("c".repeat(3_000))] },
    expected: `[user]\n${"c".repeat(370)}\n[truncated 2630 chars]`,
  },
])("keeps the blocks of a missed message in order when text $cut is cut", async (scenario) => {
  expect(await prepareMissed([scenario.row], 100)).toBe(scenario.expected);
});

it.each([
  {
    tokens: 45,
    expected: "[user]\n1 earlier message was left out and can be read in the session history.",
  },
  { tokens: 1, expected: "" },
])(
  "leaves out a message that fits in no form (allowance $tokens)",
  async ({ tokens, expected }) => {
    expect(await prepareMissed([userMessage("x".repeat(1_000), 1)], tokens)).toBe(expected);
  },
);

type RandomKind = "text" | "notice" | "blank" | "call" | "image" | "thinking" | "result";
type RandomPart = { kind: RandomKind; text: string; start: number; end: number };
type RandomRow = {
  role: "user" | "custom" | "assistant" | "toolResult";
  signature: string;
  text: string;
  frames: Array<{ start: number; end: number; signature: string }>;
  shownAt: number[];
  parts: RandomPart[];
};
type RandomShape = { role: RandomRow["role"]; kinds: RandomKind[] };
type ShownRow = { chars: number; images: number };

const isToolRow = ({ parts }: RandomRow) =>
  parts.some(({ kind }) => kind === "call" || kind === "result");
const isNoticeRow = ({ parts }: RandomRow) => parts.some(({ kind }) => kind === "notice");
const hasText = ({ text }: RandomRow) => text.length > 0;
const countRowImages = ({ parts }: RandomRow) =>
  parts.filter(({ kind }) => kind === "image").length;

function listShownChars(text: string, frames: RandomRow["frames"]) {
  const shownAt = [0];
  for (let end = 1; end <= text.length; end++) {
    const cutsFrame = frames.some((frame) => frame.start < end && end < frame.end);
    const cutsCharacter = text.codePointAt(end - 1)! > 0xffff;
    const endsInSpace = " \n".includes(text[end - 1]!);
    shownAt.push(cutsFrame || cutsCharacter || endsInSpace ? shownAt[end - 1]! : end);
  }
  return shownAt;
}

function countFirstExcerpt({ text, shownAt }: RandomRow) {
  let chars = Math.min(200, text.length);
  while (chars < text.length && shownAt[chars] === 0) {
    chars++;
  }
  return chars;
}

function renderRandomRow(row: RandomRow, { chars, images }: ShownRow, thinking = false) {
  const shown = row.shownAt[Math.min(chars, row.text.length)]!;
  const missing = row.text.length - shown;
  const lines: string[] = [];
  let image = 0;
  for (const { kind, text, start, end } of row.parts) {
    if (kind === "text" || kind === "notice") {
      if (start < shown) {
        lines.push(row.text.slice(start, Math.min(end, shown)));
        if (missing > 0 && shown <= end) {
          lines.push(`[truncated ${missing} chars]`);
        }
      }
      continue;
    }
    image += kind === "image" ? 1 : 0;
    const hidden =
      kind === "blank" ||
      (kind === "thinking" && !thinking) ||
      (kind === "image" && image > images);
    if (!hidden) {
      lines.push(text);
    }
  }
  return lines.length ? `[${row.role}]\n${lines.join("\n")}` : "";
}

function renderShown(row: RandomRow, shown: ShownRow | undefined) {
  if (!shown) {
    return "";
  }
  const cut = renderRandomRow(row, shown);
  const complete = renderRandomRow(row, { ...shown, chars: Infinity });
  return shown.chars === 0 || cut.length < complete.length ? cut : complete;
}

function searchBestFit(rows: RandomRow[], maxChars: number) {
  const everythingInRow = { chars: Infinity, images: Infinity };
  const join = (texts: string[]) => texts.filter(Boolean).join("\n\n");
  const everything = join(rows.map((row) => renderRandomRow(row, everythingInRow, true)));
  if (everything.length <= maxChars) {
    return { omitted: 0, text: everything };
  }
  for (let oldestShown = 0; oldestShown <= rows.length; oldestShown++) {
    const shown = rows.map((row, index): ShownRow | undefined =>
      isToolRow(row)
        ? { chars: 0, images: 0 }
        : index >= oldestShown
          ? { chars: countFirstExcerpt(row), images: hasText(row) ? 0 : 1 }
          : undefined,
    );
    const texts = () => rows.map((row, index) => renderShown(row, shown[index]));
    if (join(texts()).length > maxChars) {
      continue;
    }
    const raise = (index: number, key: keyof ShownRow, limit: number) => {
      const others = join(texts().with(index, "")).length;
      const current = shown[index]!;
      for (let value = limit; value > current[key]; value--) {
        const larger = { ...current, [key]: value };
        const text = renderShown(rows[index]!, larger);
        if (others + (others && text ? 2 : 0) + text.length <= maxChars) {
          shown[index] = larger;
          return;
        }
      }
    };
    const delivers = (index: number) =>
      hasText(rows[index]!)
        ? renderShown(rows[index]!, shown[index]).includes(rows[index]!.signature)
        : Boolean(shown[index]);
    const newestFirst = rows.map((_row, index) => index).toReversed();
    const allowed = newestFirst.filter((index) => index >= oldestShown);
    const messages = allowed.filter((index) => !isToolRow(rows[index]!));
    const besideTools = allowed.filter((index) => isToolRow(rows[index]!) && hasText(rows[index]!));
    for (const [position, index] of besideTools.entries()) {
      if (besideTools.slice(0, position).every(delivers)) {
        raise(index, "chars", countFirstExcerpt(rows[index]!));
      }
    }
    for (const index of [...messages, ...besideTools.filter(delivers)]) {
      raise(index, "chars", Math.min(rows[index]!.text.length, maxChars));
    }
    for (const index of messages) {
      raise(index, "images", countRowImages(rows[index]!));
    }
    const gone = rows.filter(
      (row, index) => (hasText(row) || countRowImages(row) > 0) && !delivers(index),
    ).length;
    const notice = `[user]\n${gone} earlier ${gone === 1 ? "message was" : "messages were"} left out and can be read in the session history.`;
    const noticed = join([notice, ...texts()]);
    return { omitted: gone, text: gone && noticed.length <= maxChars ? noticed : join(texts()) };
  }
  return undefined;
}

const talkingShapes: RandomShape[] = [
  { role: "user", kinds: ["text"] },
  { role: "user", kinds: ["text", "text"] },
  { role: "user", kinds: ["image", "text"] },
  { role: "user", kinds: ["text", "image", "image", "text"] },
  { role: "user", kinds: ["notice"] },
  { role: "custom", kinds: ["text"] },
  { role: "assistant", kinds: ["text", "blank", "text", "text"] },
  { role: "assistant", kinds: ["thinking", "text", "thinking", "text"] },
  { role: "assistant", kinds: ["text", "call"] },
  { role: "assistant", kinds: ["call", "text"] },
  { role: "assistant", kinds: ["text", "call", "text"] },
  { role: "assistant", kinds: ["thinking", "text", "text", "call", "text", "call", "text"] },
  { role: "toolResult", kinds: ["result"] },
];
const quietShapes: RandomShape[] = [
  { role: "user", kinds: ["image"] },
  { role: "user", kinds: ["image", "image", "image"] },
  { role: "user", kinds: ["blank", "image"] },
  { role: "user", kinds: ["blank"] },
  { role: "user", kinds: [] },
  { role: "assistant", kinds: ["thinking"] },
  { role: "assistant", kinds: ["blank"] },
  { role: "assistant", kinds: [] },
  { role: "assistant", kinds: ["call"] },
  { role: "assistant", kinds: ["blank", "thinking", "call"] },
];

const alphabets = [["a", "b", "c"], ["😀"], ["a", "😀", "b"], ["e", "\u0301"], ["w", " ", " "]];
const paddings = ["", " ", "\n", "\t \n"];
const frameMarkers = [
  ['<file name="notes.txt">', "</file>"],
  ["<prompt-data>", "</prompt-data>"],
  ["<<<BEGIN_UNTRUSTED_EXEC_OUTPUT>>>", "<<<END_UNTRUSTED_EXEC_OUTPUT>>>"],
  ["<turn_aborted>", "</turn_aborted>"],
] as const;

function writeRandomLine(random: (limit: number) => number, start: string) {
  const alphabet = alphabets[random(alphabets.length)]!;
  const length = random([20, 300, 3_000][random(3)]!);
  let line = start;
  for (let index = 0; line.length < length; index++) {
    line += alphabet[index % alphabet.length]!;
  }
  return line.trimEnd();
}

function writeRandomText(random: (limit: number) => number, signature: string, id: number) {
  const frames: RandomRow["frames"] = [];
  const line = () => writeRandomLine(random, ".");
  let text = random(3) ? writeRandomLine(random, signature) : "";
  if (text && random(2)) {
    return { text: `${text}\n${line()}\n${line()}`, frames };
  }
  const strayKind = random(frameMarkers.length * 2);
  const stray = frameMarkers[strayKind]?.[random(2)];
  const strayPlace = random(6);
  if (text) {
    text += stray && strayPlace === 0 ? `\n${stray}\n` : "\n";
  }
  for (let index = random(3); index >= 0; index--) {
    const frameSignature = String.fromCodePoint(0x5000 + id * 8 + index);
    const shape = random(frameMarkers.length + 2);
    const [opening, closing] = frameMarkers[random(frameMarkers.length)]!;
    const content = [
      writeRandomLine(random, `${text ? "" : signature}${frameSignature}`),
      ...(random(3) ? [] : [opening, line(), closing]),
      line(),
      ...(stray && strayPlace === 1 && shape !== strayKind && index === 0 ? [stray] : []),
    ].join("\n");
    const markers = frameMarkers[shape];
    const framed = markers
      ? `${markers[0]}\n${content}\n${markers[1]}`
      : wrapExternalContent(content, { source: "email", includeWarning: random(4) === 0 }).trim();
    const start = text.length;
    text += framed;
    frames.push({ start, end: text.length, signature: frameSignature });
    if (index === 0 && stray && strayPlace === 2) {
      text += `\n${stray}`;
    }
    text += random(3) ? `\n${line()}\n` : "";
  }
  return { text: text.trimEnd(), frames };
}

function writeRandomRow(
  random: (limit: number) => number,
  { role, kinds }: RandomShape,
  id: number,
): RandomRow {
  const signature = String.fromCodePoint((random(2) ? 0x4e00 : 0x1f300) + id);
  const written = kinds.some((kind) => kind === "text" || kind === "notice")
    ? writeRandomText(random, signature, id)
    : { text: "", frames: [] };
  const { text } = written;
  const frames = kinds.includes("notice")
    ? [{ start: 0, end: text.length, signature }]
    : written.frames;
  const lineBreaks = [...text.matchAll(/(?<=\S)\n(?=\S)/gu)].map(({ index }) => index);
  const splits = kinds
    .filter((kind) => kind === "text")
    .slice(1)
    .flatMap(() => lineBreaks.splice(random(lineBreaks.length), 1))
    .toSorted((left, right) => left - right);
  let start = 0;
  const parts = kinds.map((kind, index): RandomPart => {
    const own = { kind, start: 0, end: 0 };
    if (kind === "notice") {
      return { ...own, text, end: text.length };
    }
    if (kind === "text") {
      if (start > text.length) {
        return { ...own, kind: "blank", text: " " };
      }
      const from = start;
      const end = splits.shift() ?? text.length;
      const pad = () => paddings[random(paddings.length)]!;
      start = end + 1;
      return { kind, start: from, end, text: `${pad()}${text.slice(from, end)}${pad()}` };
    }
    const texts = {
      blank: " \n ",
      image: "[image omitted]",
      thinking: "[thinking content omitted]",
      call: renderedCall(`call-${id}-${index}`),
      result: `tool result: missed-call (read)\n${writeRandomLine(random, signature)}`,
    };
    return { ...own, text: texts[kind] };
  });
  return { role, signature, text, frames, shownAt: listShownChars(text, frames), parts };
}

function toAgentMessage(row: RandomRow, index: number): AgentMessage {
  const { role, parts } = row;
  if (role === "toolResult") {
    return missedResult(parts[0]!.text.slice(parts[0]!.text.indexOf("\n") + 1));
  }
  if (role !== "assistant") {
    const content = parts.map(({ kind, text }) =>
      kind === "image" ? missedImage : missedText(text),
    );
    const message = {
      ...userMessage("", index),
      content,
      idempotencyKey: row.signature,
      ...(isNoticeRow(row) && { synthetic: true as const }),
    };
    return role === "user"
      ? message
      : { role, customType: "report", content, display: true, timestamp: index };
  }
  const content = parts.map(({ kind, text }) =>
    kind === "call"
      ? missedCallBlock(/"id": "(.*)"/u.exec(text)![1]!)
      : kind === "thinking"
        ? { type: "thinking" as const, thinking: "PRIVATE" }
        : missedText(text),
  );
  return { ...assistantMessage("", index), content };
}

it("matches a brute-force search for the best fit of missed messages", async () => {
  let state = 198_047;
  const random = (limit: number) => {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
    return Math.floor((state / 2 ** 32) * limit);
  };
  const { params } = hostSeedParams();
  const seen = {
    whole: 0,
    shortened: 0,
    omitted: 0,
    noticed: 0,
    rejected: 0,
    cutAfterCall: 0,
    cutAfterEmoji: 0,
    cutBeforeFrame: 0,
    cutAfterFrame: 0,
    keptAllFrames: 0,
    splitFrameKept: 0,
    splitFrameLeftOut: 0,
    firstFrameBesideCall: 0,
    firstFrameOfCutMessage: 0,
    noticeKept: 0,
    noticeLeftOut: 0,
    quietBeforeCutoff: 0,
    silentToolText: 0,
    acceptedLeftOut: 0,
    completeWithoutPlaceholder: 0,
  };
  for (let run = 0; run < 3_000; run++) {
    const picked = Array.from(
      { length: 1 + random(5) },
      () => talkingShapes[random(talkingShapes.length)]!,
    );
    picked.splice(run % (picked.length + 1), 0, quietShapes[random(quietShapes.length)]!);
    const saved = picked.map((shape, index) => writeRandomRow(random, shape, index));
    const accepted = saved.filter(({ role }) => role === "user" && run % 3 === 0 && random(2));
    const rows = saved.filter((row) => !accepted.includes(row));
    const measureRows = (shown: RandomRow[], shape: ShownRow) =>
      shown
        .map((row) => renderShown(row, shape))
        .filter(Boolean)
        .join("\n\n").length;
    const textChars = measureRows(rows, { chars: Infinity, images: 0 });
    const toolChars = measureRows(rows.filter(isToolRow), { chars: 0, images: 0 });
    const maxChars =
      run % 4 === 0 && textChars < 2_000
        ? Math.max(1, textChars - 8 + random(40))
        : run % 2
          ? toolChars + 1 + random([60, 600][random(2)]!)
          : 52 + random(1_450);
    const history = prepareMissedHistory(
      saved.map(toAgentMessage),
      maxChars / 4,
      undefined,
      params,
      accepted.map(({ signature }) => signature),
    );
    const best = searchBestFit(rows, maxChars);
    if (!best) {
      await expect(history).rejects.toThrow("exceed their rendered allowance");
      seen.rejected++;
      continue;
    }
    const { delivered, omittedMessages } = await history;
    expect({ run, omitted: omittedMessages, text: delivered }).toEqual({ run, ...best });

    expect(delivered).not.toMatch(/[\]}]\n\[truncated |\p{Surrogate}/u);
    for (const { signature } of accepted) {
      expect(delivered).not.toContain(signature);
      seen.acceptedLeftOut++;
    }
    for (const row of rows) {
      const texts = row.parts.filter(({ kind }) => kind === "text");
      const isShown = delivered.includes(row.signature);
      const isCut = isShown && !texts.every(({ text }) => delivered.includes(text.trim()));
      for (const { start, end, signature } of row.frames) {
        const kept = delivered.includes(signature);
        const pieces = row.parts
          .map((part) => row.text.slice(Math.max(start, part.start), Math.min(end, part.end)))
          .filter(Boolean);
        for (const piece of pieces) {
          expect(kept && !delivered.includes(piece)).toBe(false);
        }
        seen.splitFrameKept += kept && pieces.length > 1 ? 1 : 0;
        seen.splitFrameLeftOut += !kept && pieces.length > 1 ? 1 : 0;
        seen.cutBeforeFrame += !kept && isShown ? 1 : 0;
        seen.cutAfterFrame += kept && isCut ? 1 : 0;
        if (kept && start === 0 && end > 200 && !isNoticeRow(row)) {
          seen.firstFrameBesideCall += isToolRow(row) && best.text.includes("[truncated ") ? 1 : 0;
          seen.firstFrameOfCutMessage += !isToolRow(row) && isCut ? 1 : 0;
        }
      }
      const caption = `[${row.role}]\n${texts.map(({ text }) => text.trim()).join("\n")}`;
      seen.completeWithoutPlaceholder +=
        countRowImages(row) > 0 && hasText(row) && delivered.includes(caption) ? 1 : 0;
      seen.keptAllFrames += row.frames.length > 1 && isShown && !isCut ? 1 : 0;
      seen.noticeKept += isNoticeRow(row) && isShown ? 1 : 0;
      seen.noticeLeftOut += isNoticeRow(row) && !isShown ? 1 : 0;
    }
    const positions = rows
      .flatMap(({ parts, text: rowText, signature }) =>
        parts.flatMap(({ kind, text, start, end }) =>
          kind === "call" || kind === "result"
            ? [text]
            : rowText.slice(start, end).includes(signature)
              ? [signature]
              : [],
        ),
      )
      .map((text) => delivered.indexOf(text))
      .filter((position) => position >= 0);
    expect(positions).toEqual(positions.toSorted((left, right) => left - right));
    for (const { kind, text } of rows.flatMap(({ parts }) => parts)) {
      expect((kind === "call" || kind === "result") && !delivered.includes(text)).toBe(false);
    }

    const isMissing = (row: RandomRow) => hasText(row) && !delivered.includes(row.signature);
    const newestGone = rows.findLastIndex((row) => !isToolRow(row) && isMissing(row));
    const newestSilent = rows.findLastIndex((row) => isToolRow(row) && isMissing(row));
    for (const [index, row] of rows.entries()) {
      const mustBeMissing = index < newestGone || (isToolRow(row) && index < newestSilent);
      expect(mustBeMissing && hasText(row) && !isMissing(row)).toBe(false);
    }
    expect(delivered.split("[image omitted]").length - 1).toBeLessThanOrEqual(
      rows.slice(newestGone + 1).reduce((images, row) => images + countRowImages(row), 0),
    );
    if (rows.every((row) => hasText(row) || countRowImages(row) === 0)) {
      expect(omittedMessages).toBe(rows.filter(isMissing).length);
    }

    seen.cutAfterEmoji += /\p{Extended_Pictographic}\n\[truncated /u.test(delivered) ? 1 : 0;
    seen.silentToolText += newestSilent >= 0 ? 1 : 0;
    seen[best.omitted ? "omitted" : best.text.includes("[truncated ") ? "shortened" : "whole"]++;
    seen.noticed += best.text.includes(" left out ") ? 1 : 0;
    seen.cutAfterCall += /\n\}\n[^[]+\n\[truncated /u.test(delivered) ? 1 : 0;
    seen.quietBeforeCutoff += rows
      .slice(0, Math.max(newestGone, 0))
      .some((row) => !isToolRow(row) && countRowImages(row) > 0 && !hasText(row))
      ? 1
      : 0;
  }
  expect(Object.entries(seen).filter(([, count]) => count <= 10)).toEqual([]);
});

it("fails a resume whose missed tool work fits in no form instead of dropping it", async () => {
  await expect(
    prepareMissed([missedCall, missedResult("a".repeat(40_000))], 2_000),
  ).rejects.toThrow("exceed their rendered allowance");
});

it.each([
  { prompt: "stays", hooks: [], omitted: 2 },
  {
    prompt: "gets shorter",
    hooks: [{ hookName: "before_prompt_build", handler: () => ({ systemPrompt: "" }) }],
    omitted: 0,
  },
])(
  "logs the messages left out of the final history when the system prompt $prompt",
  async ({ hooks, omitted }) => {
    const { params, transcript } = hostSeedParams();
    initializeGlobalHookRunner(createMockPluginRegistry(hooks));
    const harness = selectedHarness();
    await runTurn(params, harness, "codex-first");
    const later = Date.now() + 60_000;
    await transcript.appendMessageAsync(userMessage("MISSED_ONE", later));
    await transcript.appendMessageAsync(userMessage("MISSED_TWO", later + 1));
    params.contextTokenBudget = 4_000;
    const warn = vi.spyOn(embeddedAgentLog, "warn");
    const delivered = JSON.stringify(selectedItems(await runTurn(params, harness, "codex-next")));
    expect(delivered.includes("MISSED_ONE")).toBe(omitted === 0);
    expect(
      warn.mock.calls.filter(([message]) => message.includes("left out chat messages")),
    ).toEqual(
      omitted ? [[expect.any(String), { sessionId: params.sessionId, messages: omitted }]] : [],
    );
  },
);

it("gives missed messages the room of the context window for any maxActiveTranscriptBytes", async () => {
  const { params, transcript } = hostSeedParams();
  const harness = selectedHarness();
  await runTurn(params, harness, "codex-first");
  const later = Date.now() + 60_000;
  const newer = "n".repeat(3_000);
  await transcript.appendMessageAsync(userMessage("o".repeat(3_000), later));
  await transcript.appendMessageAsync(userMessage(newer, later + 1));
  params.contextTokenBudget = 8_000;
  const deliver = async (maxActiveTranscriptBytes: string) => {
    params.config = {
      ...params.config,
      agents: { defaults: { compaction: { maxActiveTranscriptBytes } } },
    };
    const items = selectedItems(
      await runTurn(params, harness, `codex-${maxActiveTranscriptBytes}`),
    );
    return historyText(
      items.flatMap((item) =>
        isJsonObject(item) && Array.isArray(item.content) ? item.content : [],
      ),
    );
  };
  const small = await deliver("1kb");
  expect(small).toContain(`[user]\n${newer}`);
  expect(small).toMatch(/^\[user\]\no+\n\[truncated \d+ chars\]/u);
  expect(await deliver("2mb")).toBe(small);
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
