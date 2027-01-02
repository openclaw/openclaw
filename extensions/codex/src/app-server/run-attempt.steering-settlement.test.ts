import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core";
import { resolveActiveEmbeddedRunSessionId } from "openclaw/plugin-sdk/agent-harness-runtime";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import { initializeGlobalHookRunner } from "openclaw/plugin-sdk/hook-runtime";
import {
  createMockPluginRegistry,
  createPluginRecord,
  createPluginRegistry,
  createPluginRuntimeMock,
  disposePluginRegistryInstances,
  resetGlobalHookRunner,
  setActivePluginRegistry,
} from "openclaw/plugin-sdk/plugin-test-runtime";
import {
  appendSessionTranscriptMessageByIdentity,
  withSessionTranscriptWriteLock,
} from "openclaw/plugin-sdk/session-transcript-runtime";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createCodexAppServerAgentHarness } from "../../harness.js";
import type { CodexSteeringQueueOptions } from "./attempt-steering.js";
import { readAttemptTerminal } from "./attempt-terminal.test-helper.js";
import { TURN_TERMINAL_SETTLEMENT_TIMEOUT_MS } from "./attempt-timeouts.js";
import { nativeCommandItem } from "./codex-app-server.test-fixtures.js";
import { isJsonObject, type CodexServerNotification, type JsonObject } from "./protocol.js";
import { itemNotification, rawItemCompleted, turnCompleted } from "./protocol.test-helpers.js";
import {
  bindProductionHarnessHostCapabilitiesForTest,
  createStartedThreadHarness,
  createTestParams,
  fastWait,
  queueActiveRunMessageForTest,
  runCodexAppServerAttempt,
  setupRunAttemptTestHooks,
  tempDir,
} from "./run-attempt-test-harness.js";
import { createSteeringRecorder } from "./run-attempt.steering.test-support.js";
import { testCodexAppServerBindingStore } from "./session-binding.test-helpers.js";
import {
  attachSqliteSessionTarget,
  readTranscriptMessagesByIdentity,
} from "./sqlite-session.test-helpers.js";
import { codexTranscriptMirrorRuntime } from "./transcript-mirror.js";
import { readMirrorIdentity } from "./upstream-prompt-provenance.js";

setupRunAttemptTestHooks();

const prefixText = "Earlier completed answer.";
const steerText = "Use this committed follow-up.";
const codaText = "Completed the steered request.";
const prefix = { id: "prefix", type: "agentMessage", phase: "final_answer", text: prefixText };
const successfulTerminal = { aborted: false, timedOut: false, promptError: null };

let privateCompletion: true | undefined;

async function createFixture() {
  const params = createTestParams();
  await attachSqliteSessionTarget(
    params,
    path.join(tempDir, "steering-settlement.sqlite"),
    "steering-settlement",
  );
  const target = {
    ...params.sessionTarget,
    agentId: "main",
    sessionId: params.sessionId,
    sessionKey: expectDefined(params.sessionKey, "steering session key"),
  };
  params.timeoutMs = 60 * 60_000;
  params.privateCompletion = privateCompletion;
  let hidesAnswers = false;
  const preparedAnswers: Array<
    Parameters<NonNullable<typeof params.prepareAssistantTranscriptMessage>>[0]
  > = [];
  params.prepareAssistantTranscriptMessage = (message) => {
    preparedAnswers.push(message);
    return hidesAnswers && message.stopReason === "stop" ? { ...message, display: false } : message;
  };
  const closeHost = await bindProductionHarnessHostCapabilitiesForTest(params);
  const message = {
    role: "user" as const,
    content: steerText,
    timestamp: 1,
    idempotencyKey: "steer-source:user",
  };
  let persisted = false;
  const recorder = createSteeringRecorder(
    message,
    async () => {
      if (!persisted) {
        const committed = await appendSessionTranscriptMessageByIdentity({ ...target, message });
        persisted = Boolean(committed);
      }
      return undefined;
    },
    () => persisted,
  );
  const prefixCompleted = createDeferred<void>();
  const abort = new AbortController();
  const onAttemptTimeout = vi.fn();
  params.abortSignal = abort.signal;
  params.onAttemptTimeout = onAttemptTimeout;
  params.onAgentEvent = (event) => {
    if (
      event.stream === "codex_app_server.item" &&
      event.data.phase === "completed" &&
      event.data.itemId === prefix.id
    ) {
      prefixCompleted.resolve();
    }
  };
  const registration = createPluginRegistry({
    runtime: createPluginRuntimeMock({ config: { current: () => params.config ?? {} } }),
    logger: { info() {}, warn() {}, error() {}, debug() {} },
    activateGlobalSideEffects: false,
  });
  const record = createPluginRecord({
    id: "codex",
    origin: "bundled",
    source: path.join(tempDir, "bundled-codex", "index.js"),
    rootDir: path.join(tempDir, "bundled-codex"),
  });
  registration.registry.plugins.push(record);
  registration
    .createApi(record, { config: params.config ?? {} })
    .registerAgentHarness(
      createCodexAppServerAgentHarness({ bindingStore: testCodexAppServerBindingStore }),
    );
  setActivePluginRegistry(registration.registry);
  const registeredHarness = expectDefined(
    registration.registry.agentHarnesses[0]?.harness,
    "registrar-owned bundled Codex harness",
  );
  const harness = createStartedThreadHarness();
  const run = runCodexAppServerAttempt(params, { registeredHarness });
  const accepted = vi.fn();
  let lock: ReturnType<typeof holdTranscript> | undefined;
  const notifications: Promise<unknown>[] = [];
  const notify = (notification: CodexServerNotification) => {
    const pending = harness.notify(notification);
    notifications.push(pending);
    return pending;
  };
  return {
    params,
    target,
    recorder,
    onAttemptTimeout,
    preparedAnswers,
    harness,
    run,
    accepted,
    start: async () => {
      await run.waitForTurnAccepted();
      await notify(itemNotification("item/completed", prefix));
      await prefixCompleted.promise;
    },
    item: (item: JsonObject) => notify(itemNotification("item/completed", item)),
    complete: (items: JsonObject[]) =>
      notify(turnCompleted({ id: "turn-1", status: "completed", items })),
    hold: async () => {
      lock = holdTranscript(target);
      await lock.acquired;
      return lock;
    },
    cleanup: async () => {
      lock?.release();
      abort.abort("test cleanup");
      vi.useRealTimers();
      try {
        await Promise.allSettled([run, ...notifications, ...(lock ? [lock.writer] : [])]);
      } finally {
        closeHost();
        await disposePluginRegistryInstances(registration.registry);
      }
    },
    readMessages: () => readTranscriptMessagesByIdentity(params),
    hideAnswers: (hide = true) => {
      hidesAnswers = hide;
    },
    queue: (options: Partial<CodexSteeringQueueOptions> = {}) =>
      queueActiveRunMessageForTest(params.sessionId, steerText, {
        debounceMs: 0,
        isInboundUserMessage: true,
        toolAuthorityFingerprint: params.toolAuthorityFingerprint,
        userTurnTranscriptRecorder: recorder,
        waitForTranscriptCommit: true,
        onQueueAccepted: accepted,
        ...options,
      }),
  };
}

let f: Awaited<ReturnType<typeof createFixture>>;
let cleanup = async () => {};
beforeEach(async () => {
  cleanup = async () => {};
  f = await createFixture();
  cleanup = f.cleanup;
  await f.start();
});
afterEach(async () => {
  resetGlobalHookRunner();
  await cleanup();
});

function holdTranscript(target: Parameters<typeof withSessionTranscriptWriteLock>[0]) {
  const acquired = createDeferred<void>();
  const release = createDeferred<void>();
  const writer = withSessionTranscriptWriteLock(target, async () => {
    acquired.resolve();
    await release.promise;
  });
  return { acquired: acquired.promise, release: release.resolve, writer };
}

function messageText({ content }: Record<string, unknown>): string {
  return typeof content === "string"
    ? content
    : Array.isArray(content)
      ? content
          .flatMap((block) =>
            isJsonObject(block) && block.type === "text" && typeof block.text === "string"
              ? [block.text]
              : [],
          )
          .join("")
      : "";
}

function nativeSteer() {
  const steer = expectDefined(
    f.harness.requests.find((request) => request.method === "turn/steer"),
    "native steer",
  );
  const params = expectDefined(
    isJsonObject(steer.params) ? steer.params : undefined,
    "steer params",
  );
  const clientId = expectDefined(
    typeof params.clientUserMessageId === "string" ? params.clientUserMessageId : undefined,
    "native steer correlation",
  );
  return { params, clientId };
}

it("seals native steering when terminal receipt arrives behind its queued prefix write", async () => {
  const lock = await f.hold();
  const mirror = vi.spyOn(codexTranscriptMirrorRuntime, "mirror");
  expect(f.queue()).toBe(true);
  await vi.waitFor(() => expect(mirror).toHaveBeenCalledOnce(), fastWait);
  expect(f.recorder.persistApproved).not.toHaveBeenCalled();
  expect(f.harness.requests.some((request) => request.method === "turn/steer")).toBe(false);

  const terminal = f.complete([prefix]);
  await vi.waitFor(() => expect(f.accepted).toHaveBeenCalledExactlyOnceWith(false), fastWait);
  lock.release();
  await lock.writer;
  await terminal;
  const result = await f.run;

  expect(f.harness.requests.some((request) => request.method === "turn/steer")).toBe(false);
  expect(f.recorder.persistApproved).not.toHaveBeenCalled();
  expect(readAttemptTerminal(result)).toMatchObject(successfulTerminal);
  expect(result.assistantTexts).toEqual([prefixText]);
  const messages = await f.readMessages();
  expect(messages.filter((message) => messageText(message) === steerText)).toEqual([]);
  expect(
    messages.filter(
      (message) => messageText(message) === prefixText && message.excludeFromContext !== true,
    ),
  ).toHaveLength(1);
});

it("keeps one steering prefix and source through degraded tainted native completion", async () => {
  expect(f.queue()).toBe(true);
  await vi.waitFor(() => expect(f.accepted).toHaveBeenCalledExactlyOnceWith(true), fastWait);
  const { params, clientId } = nativeSteer();
  expect(f.recorder.persistApproved).toHaveBeenCalledOnce();
  expect(params).toMatchObject({
    input: [{ type: "text", text: steerText, text_elements: [] }],
  });
  await f.item({
    id: "steered-user",
    type: "userMessage",
    clientId,
  });
  const before = (await f.readMessages()).map(messageText);
  expect(before.filter((text) => text === prefixText || text === steerText)).toEqual([
    prefixText,
    steerText,
  ]);

  const lock = await f.hold();
  const mirror = vi.spyOn(codexTranscriptMirrorRuntime, "mirror");
  vi.useFakeTimers();
  void f.item({
    ...nativeCommandItem("checkpoint-command", "completed", 1),
    command: "echo saved",
    cwd: f.params.workspaceDir,
    aggregatedOutput: "saved",
  });
  await vi.waitFor(() => expect(mirror).toHaveBeenCalledOnce(), fastWait);
  void f.item({
    id: "queued-search",
    type: "webSearch",
    query: "synthetic result",
    action: { type: "search", query: "synthetic result" },
    results: null,
  });
  const receivedAt = Date.now();
  void f.complete([
    prefix,
    { id: "coda", type: "agentMessage", phase: "final_answer", text: codaText },
  ]);
  await vi.advanceTimersByTimeAsync(receivedAt + TURN_TERMINAL_SETTLEMENT_TIMEOUT_MS - Date.now());
  await vi.advanceTimersByTimeAsync(1);
  lock.release();
  await lock.writer;
  const result = await f.run;
  vi.useRealTimers();

  expect(result).toMatchObject({
    lastAssistant: { stopReason: "stop" },
    terminal: {
      kind: "ok",
      settlementWarning: {
        pendingStage: "transcript/checkpoint",
        timeoutMs: TURN_TERMINAL_SETTLEMENT_TIMEOUT_MS,
      },
    },
  });
  expect(result.codexAppServerFailure).toBeUndefined();
  expect(readAttemptTerminal(result)).toMatchObject(successfulTerminal);
  expect(f.onAttemptTimeout).not.toHaveBeenCalled();
  expect(f.recorder.persistApproved).toHaveBeenCalledOnce();
  expect(f.harness.requests.filter((request) => request.method === "turn/steer")).toHaveLength(1);
  const messages = await f.readMessages();
  expect(
    messages.map(messageText).filter((text) => [prefixText, steerText, codaText].includes(text)),
  ).toEqual([prefixText, steerText, codaText]);
  expect(messages.find((message) => messageText(message) === codaText)).toMatchObject({
    stopReason: "stop",
    __openclaw: { turnTainted: true, settlementWarning: expect.any(Object) },
  });
  expect(resolveActiveEmbeddedRunSessionId(f.target.sessionKey)).toBeUndefined();
});

it("refuses a steer when the text before it cannot be saved", async () => {
  vi.spyOn(codexTranscriptMirrorRuntime, "mirror")
    .mockRejectedValueOnce(new Error("disk full"))
    .mockRejectedValueOnce(new Error("disk full"));
  expect(f.queue()).toBe(true);
  await vi.waitFor(() => expect(f.accepted).toHaveBeenCalledExactlyOnceWith(false), fastWait);
  expect(f.recorder.persistApproved).not.toHaveBeenCalled();
  expect(f.harness.requests.some((request) => request.method === "turn/steer")).toBe(false);

  await f.complete([prefix]);
  expect((await f.run).assistantTexts).toEqual([prefixText]);
  expect((await f.readMessages()).map(messageText)).toContain(prefixText);
});

const draft = { id: "draft", type: "agentMessage", phase: "final_answer", text: "" };

async function streamDraft() {
  await f.harness.notify(itemNotification("item/started", draft));
  await f.harness.notify({
    method: "item/agentMessage/delta",
    params: { threadId: "thread-1", turnId: "turn-1", itemId: draft.id, delta: "Half a draft" },
  });
}

async function expectTextsAroundTool(before: string[], after: string) {
  await f.run;
  const messages = await f.readMessages();
  const order = messages.flatMap((message) => {
    const text = messageText(message);
    return message.role === "toolResult"
      ? ["result"]
      : JSON.stringify(message.content).includes('"toolCall"')
        ? ["call"]
        : [...before, after].includes(text)
          ? [text]
          : [];
  });
  expect(order).toEqual([...before, "call", "result", after]);
}

it.each([false, true])(
  "saves an earlier answer above a tool that only the finished turn reports, later answer seen: %s",
  async (seen) => {
    const answer = { ...draft, text: codaText };
    if (seen) {
      await f.item(answer);
    }
    await f.complete([prefix, nativeCommandItem("late-command", "completed", 1), answer]);
    await expectTextsAroundTool([prefixText], codaText);
  },
);

it("saves an earlier answer above commentary that only the finished turn reports", async () => {
  const unlabeled = { id: "unlabeled", type: "agentMessage", text: "Unlabeled step." };
  const note = { id: "note", type: "agentMessage", phase: "commentary", text: "Just a note." };
  await f.complete([prefix, unlabeled, note, { ...draft, text: codaText }]);
  await f.run;
  const texts = (await f.readMessages()).map(messageText);
  expect(
    texts.filter((text) => [prefixText, unlabeled.text, note.text, codaText].includes(text)),
  ).toEqual([prefixText, unlabeled.text, note.text, codaText]);
});

it("saves a finished answer above a tool that Codex requests directly", async () => {
  await f.harness.handleServerRequest({
    id: "direct-tool",
    method: "item/tool/call",
    params: {
      threadId: "thread-1",
      turnId: "turn-1",
      callId: "direct-call",
      namespace: null,
      tool: "missing_tool",
      arguments: {},
    },
  });
  const answer = { ...draft, text: codaText };
  await f.item(answer);
  await f.complete([prefix, answer]);
  await expectTextsAroundTool([prefixText], codaText);
});

const command = nativeCommandItem("seen-command", "completed", 1);
const lastAnswer = { id: "last", type: "agentMessage", phase: "final_answer", text: codaText };

async function readTexts(...expected: string[]) {
  await f.run;
  return (await f.readMessages())
    .filter((message) => message.excludeFromContext !== true)
    .map(messageText)
    .filter((text) => expected.includes(text));
}

it.each([
  rawItemCompleted({
    type: "message",
    id: "note",
    role: "assistant",
    phase: "commentary",
    content: [{ type: "output_text", text: "Just a note." }],
  }),
  itemNotification("item/completed", {
    id: "note",
    type: "agentMessage",
    delivery: "async",
    text: "Just a note.",
  }),
])("saves a finished answer above a later note: $method", async (note) => {
  await f.harness.notify(note);
  await f.item(command);
  await f.item(lastAnswer);
  await f.complete([prefix, command, lastAnswer]);
  const expected = [prefixText, "Just a note.", codaText];
  expect(await readTexts(...expected)).toEqual(expected);
});

it("keeps an earlier answer that only the finished turn reports, next to a tool seen live", async () => {
  const unlabeled = { id: "unlabeled", type: "agentMessage", text: "Unlabeled step." };
  await f.item(command);
  await f.complete([prefix, unlabeled, command, lastAnswer]);
  await f.run;
  const messages = (await f.readMessages()).filter(
    (message) => message.excludeFromContext !== true,
  );
  const tool = messages.findIndex((message) => message.role === "toolResult");
  const texts = messages.map(messageText);
  expect(texts.slice(0, tool)).toContain(prefixText);
  expect(texts.slice(tool + 1)).toEqual([unlabeled.text, codaText]);
});

it.each([
  { id: "note", type: "agentMessage", phase: "commentary", text: "Just a note." },
  nativeCommandItem("next-command", "completed", 1),
])(
  "saves a hidden answer only once, when the turn ends, when the chat hides answers: $type",
  async (next) => {
    f.hideAnswers();
    await f.item(next);
    await f.complete([prefix, next]);
    await f.run;
    const messages = await f.readMessages();
    const answers = messages.filter((message) => messageText(message) === prefixText);
    expect(answers).toHaveLength(1);
    expect(answers[0]).toMatchObject({ stopReason: "stop", display: false });
    const early = f.preparedAnswers[0];
    expect(early && messageText(early)).toBe(prefixText);
    expect(early).toMatchObject({ stopReason: "stop", endTurn: false });
    const others = messages.filter(
      (message) => message.role !== "user" && messageText(message) !== prefixText,
    );
    expect(others.length).toBeGreaterThan(0);
    expect(others.every((message) => message.display !== false)).toBe(true);
  },
);

it("shows an answer part before a steer that the final reply leaves out", async () => {
  f.hideAnswers();
  await f.item(command);
  expect(f.queue()).toBe(true);
  await vi.waitFor(() => expect(f.accepted).toHaveBeenCalledExactlyOnceWith(true), fastWait);
  await f.item({ id: "steered-user", type: "userMessage", clientId: nativeSteer().clientId });
  await f.item(lastAnswer);
  await f.complete([prefix, command, lastAnswer]);
  expect((await f.run).assistantTexts).toEqual([codaText]);
  const messages = await f.readMessages();
  const shown = messages.filter((message) => message.display !== false).map(messageText);
  expect(shown.filter((text) => text.includes(prefixText))).toEqual([prefixText]);
  expect(shown.indexOf(prefixText)).toBeLessThan(shown.indexOf(steerText));
  expect(shown).not.toContain(codaText);
});

it("keeps working texts out of a chat that stops hiding answers during the turn", async () => {
  const work = { id: "work", type: "agentMessage", text: "Let me check again." };
  const second = nativeCommandItem("second-command", "completed", 1);
  f.hideAnswers();
  await f.item(command);
  f.hideAnswers(false);
  await f.item(work);
  await f.item(second);
  await f.item(lastAnswer);
  await f.complete([prefix, command, work, second, lastAnswer]);
  await f.run;
  const texts = (await f.readMessages()).map(messageText).join("\n");
  expect(texts).toContain(codaText);
  expect(texts).not.toContain(work.text);
});

it("keeps both parts of a hidden answer together in the closing message", async () => {
  f.hideAnswers();
  const part = { ...prefix, id: "part", phase: "partial_answer", text: "First half." };
  await f.item(part);
  await f.item(command);
  await f.item(lastAnswer);
  await f.complete([prefix, part, command, lastAnswer]);
  await f.run;
  const closing = f.preparedAnswers.at(-1);
  expect(closing && messageText(closing)).toContain(part.text);
  expect(closing && messageText(closing)).toContain(codaText);
  expect(closing).not.toMatchObject({ endTurn: false });
});

describe("when nobody sees the reply", () => {
  beforeAll(() => {
    privateCompletion = true;
  });
  afterAll(() => {
    privateCompletion = undefined;
  });

  it("keeps an unlabeled answer that was saved early out of later turns", async () => {
    const unlabeled = { id: "unlabeled", type: "agentMessage", text: "Unlabeled answer." };
    await f.item(unlabeled);
    await f.item(command);
    await f.complete([prefix, unlabeled, command]);
    await f.run;
    const answers = (await f.readMessages()).filter(
      (message) => messageText(message) === unlabeled.text,
    );
    expect(answers[0]).toMatchObject({ stopReason: "toolUse" });
    for (const answer of answers) {
      expect(answer).toMatchObject({ display: false, excludeFromContext: true });
    }
  });
});

function dropSteps(drops: (text: string) => boolean = () => true) {
  const dropped: string[] = [];
  const handler = (event: unknown) => {
    const { message } = event as { message: Record<string, unknown> };
    const text = messageText(message);
    if (message.role !== "assistant" || message.stopReason !== "toolUse" || !drops(text)) {
      return undefined;
    }
    dropped.push(text);
    return { block: true };
  };
  initializeGlobalHookRunner(
    createMockPluginRegistry([{ hookName: "before_message_write", handler }]),
  );
  return dropped;
}

it.each(["before", "during"])(
  "keeps an answer a plugin dropped %s a steer out of the next reply",
  async (when) => {
    const dropped = dropSteps();
    if (when === "before") {
      await f.item({ id: "note", type: "agentMessage", phase: "commentary", text: "Just a note." });
      await vi.waitFor(() => expect(dropped).toContain(prefixText), fastWait);
    }
    expect(f.queue()).toBe(true);
    await vi.waitFor(() => expect(f.accepted).toHaveBeenCalledExactlyOnceWith(true), fastWait);
    const coda = { ...prefix, id: "coda", text: codaText };
    await f.item(coda);
    await f.complete([prefix, coda]);
    expect((await f.run).assistantTexts).toEqual([codaText]);
    const texts = (await f.readMessages())
      .map(messageText)
      .filter((text) => [prefixText, steerText, codaText].includes(text));
    expect(texts).toEqual([steerText, codaText]);
    expect(dropped.filter((text) => text === prefixText)).toHaveLength(1);
  },
);

it("saves the rest of a draft whose first part a plugin dropped", async () => {
  const dropped = dropSteps((text) => text === "Half a draft");
  await streamDraft();
  expect(f.queue()).toBe(true);
  await vi.waitFor(() => expect(f.accepted).toHaveBeenCalledExactlyOnceWith(true), fastWait);
  expect(dropped).toEqual(["Half a draft"]);
  const whole = { ...draft, text: "Half a draft, now whole." };
  const coda = { ...prefix, id: "coda", text: codaText };
  for (const item of [whole, command, coda]) {
    await f.item(item);
  }
  await f.complete([prefix, whole, command, coda]);
  await f.run;
  const texts = (await f.readMessages()).map(messageText);
  expect(texts.join("\n")).not.toContain("Half a draft");
  expect(texts.filter((text) => text.includes("now whole."))).toHaveLength(1);
  expect(texts.filter((text) => text === codaText)).toHaveLength(1);
});

it("saves a dropped draft whole and once when its steer cannot be saved", async () => {
  const dropped = dropSteps((text) => text === "Half a draft");
  await streamDraft();
  const message = { role: "user" as const, content: steerText, timestamp: 1 };
  const failing = createSteeringRecorder(
    { ...message, idempotencyKey: "failed-steer:user" },
    async () => {
      throw new Error("disk full");
    },
    () => false,
  );
  expect(f.queue({ userTurnTranscriptRecorder: failing })).toBe(true);
  await vi.waitFor(() => expect(f.accepted).toHaveBeenCalledExactlyOnceWith(false), fastWait);
  expect(dropped).toEqual(["Half a draft"]);
  const whole = { ...draft, text: "Half a draft, now whole." };
  const note = { id: "note", type: "agentMessage", phase: "commentary", text: "Just a note." };
  await f.item(whole);
  await f.item(note);
  await f.complete([prefix, whole, note]);
  await f.run;
  const texts = (await f.readMessages())
    .filter((entry) => entry.role === "assistant" && entry.display !== false)
    .map(messageText);
  expect(texts.filter((text) => /Half a draft|now whole/.test(text))).toEqual([whole.text]);
});

it.each([
  { plugin: "half texts", saved: true, expected: ["Half a draft, now whole."] },
  { plugin: "half texts", saved: false, expected: ["Half a draft, now whole."] },
  { plugin: "all steps", saved: true, expected: [", now whole."] },
  { plugin: "all steps", saved: false, expected: [`${prefixText}\n\nHalf a draft, now whole.`] },
])(
  "saves a draft that ends while its steer is pending (drops $plugin, steer saved: $saved)",
  async ({ plugin, saved, expected }) => {
    dropSteps((text) => plugin === "all steps" || text === "Half a draft");
    await streamDraft();
    const gate = createDeferred<void>();
    let persisted = false;
    const pending = createSteeringRecorder(
      { role: "user", content: steerText, timestamp: 1, idempotencyKey: "pending-steer:user" },
      async () => {
        await gate.promise;
        if (!saved) {
          throw new Error("disk full");
        }
        persisted = true;
        return undefined;
      },
      () => persisted,
    );
    expect(f.queue({ userTurnTranscriptRecorder: pending })).toBe(true);
    await vi.waitFor(() => expect(pending.persistApproved).toHaveBeenCalled(), fastWait);
    const whole = { ...draft, text: "Half a draft, now whole." };
    const note = { id: "note", type: "agentMessage", phase: "commentary", text: "Just a note." };
    await f.item(whole);
    await f.item(note);
    gate.resolve();
    await vi.waitFor(() => expect(f.accepted).toHaveBeenCalledExactlyOnceWith(saved), fastWait);
    await f.complete([prefix, whole, note]);
    await f.run;
    const texts = (await f.readMessages())
      .filter((entry) => entry.role === "assistant" && entry.display !== false)
      .map(messageText);
    expect(texts.filter((text) => /Half a draft|now whole/.test(text))).toEqual(expected);
  },
);

it("keeps an answer when a plugin drops the steps of a turn", async () => {
  const dropped = dropSteps();
  const note = { id: "note", type: "agentMessage", phase: "commentary", text: "Just a note." };
  const second = { ...note, id: "second-note", text: "Another note." };
  await f.item(note);
  await f.item(second);
  await f.complete([prefix, note, second]);
  expect((await f.run).assistantTexts).toEqual([prefixText]);
  const answers = (await f.readMessages()).filter(
    (message) => messageText(message) === prefixText && message.display !== false,
  );
  expect(answers).toHaveLength(1);
  expect(answers[0]).toMatchObject({ stopReason: "stop" });
  expect(dropped.filter((text) => text === prefixText)).toHaveLength(1);
});

it("keeps an answer whose save was skipped", async () => {
  const mirror = codexTranscriptMirrorRuntime.mirror;
  vi.spyOn(codexTranscriptMirrorRuntime, "mirror").mockImplementationOnce(async (params) => {
    const [answer, ...rest] = params.messages;
    params.omittedMirrorIdentities?.add(
      expectDefined(readMirrorIdentity(expectDefined(answer, "answer")), "answer identity"),
    );
    params.checkpoint?.advance(1);
    return await mirror({ ...params, messages: rest });
  });
  await f.item(command);
  await f.complete([prefix, command]);
  expect(await readTexts(prefixText)).toEqual([prefixText]);
  expect((await f.run).assistantTexts).toEqual([prefixText]);
});

it("leaves out a queued draft when the turn ends with another answer", async () => {
  await streamDraft();
  const lock = await f.hold();
  const mirror = vi.spyOn(codexTranscriptMirrorRuntime, "mirror");
  expect(f.queue()).toBe(true);
  await vi.waitFor(() => expect(mirror).toHaveBeenCalledOnce(), fastWait);
  const terminal = f.complete([prefix, { ...draft, text: codaText }]);
  await vi.waitFor(() => expect(f.accepted).toHaveBeenCalledExactlyOnceWith(false), fastWait);
  lock.release();
  await lock.writer;
  await terminal;
  await f.run;
  const texts = (await f.readMessages()).map(messageText).join("\n");
  expect(texts).toContain(codaText);
  expect(texts).not.toContain("Half a draft");
});

it("saves a draft once when the save before a steer loses its confirmation", async () => {
  await streamDraft();
  const mirror = codexTranscriptMirrorRuntime.mirror;
  vi.spyOn(codexTranscriptMirrorRuntime, "mirror").mockImplementationOnce(async (params) => {
    await mirror({ ...params, checkpoint: undefined });
    throw new Error("confirmation lost");
  });
  expect(f.queue()).toBe(true);
  await vi.waitFor(() => expect(f.accepted).toHaveBeenCalledOnce(), fastWait);
  const answer = { ...draft, text: "Half a draft, now whole." };
  await f.item(answer);
  await f.complete([prefix, answer]);
  await f.run;
  const texts = (await f.readMessages()).map(messageText).join("\n");
  expect(texts.split("Half a draft")).toHaveLength(2);
  expect(texts).toContain("now whole.");
});

it("drops an unsaved draft when its steer is refused", async () => {
  await streamDraft();
  vi.spyOn(codexTranscriptMirrorRuntime, "mirror")
    .mockRejectedValueOnce(new Error("disk full"))
    .mockRejectedValueOnce(new Error("disk full"));
  expect(f.queue()).toBe(true);
  await vi.waitFor(() => expect(f.accepted).toHaveBeenCalledExactlyOnceWith(false), fastWait);

  const answer = { ...draft, text: codaText };
  await f.item(answer);
  await f.complete([prefix, answer]);
  expect((await f.run).assistantTexts).toEqual([prefixText, codaText]);
  const texts = (await f.readMessages()).map(messageText);
  expect(texts).toContain(codaText);
  expect(texts.join("\n")).not.toContain("Half a draft");
});

it("saves finished work before a steer while other output is still arriving", async () => {
  await f.harness.notify(
    rawItemCompleted({
      type: "function_call",
      call_id: "command",
      name: "exec_command",
      arguments: JSON.stringify({ cmd: "echo saved" }),
    }),
  );
  await f.harness.notify(
    itemNotification("item/started", {
      id: "note",
      type: "agentMessage",
      phase: "commentary",
      text: "Still typing",
    }),
  );
  await f.item(nativeCommandItem("command", "completed", 1));
  expect(f.queue()).toBe(true);
  await vi.waitFor(() => expect(f.accepted).toHaveBeenCalledExactlyOnceWith(true), fastWait);

  const messages = await f.readMessages();
  expect(messages.slice(-4).map((message) => message.role)).toEqual([
    "assistant",
    "assistant",
    "toolResult",
    "user",
  ]);
  expect(messages.map(messageText)).not.toContain("Still typing");
  const note = {
    id: "note",
    type: "agentMessage",
    phase: "commentary",
    text: "Still typing. Done.",
  };
  await f.item(note);
  expect((await f.readMessages()).map(messageText).slice(-2)).toEqual([steerText, note.text]);
});

it("persists a controller-adapted human steer before native dispatch", async () => {
  const release = createDeferred<void>();
  const persist = expectDefined(
    f.recorder.persistApproved.getMockImplementation(),
    "recorder persistence",
  );
  f.recorder.persistApproved.mockImplementation(async () => {
    await release.promise;
    return await persist();
  });
  try {
    expect(
      f.queue({
        isInboundUserMessage: true,
        allowPendingUserInputAnswer: false,
      }),
    ).toBe(true);
    await vi.waitFor(() => expect(f.recorder.persistApproved).toHaveBeenCalledOnce(), fastWait);
    expect(f.harness.requests.filter((request) => request.method === "turn/steer")).toHaveLength(0);
    expect(f.accepted).not.toHaveBeenCalled();
    release.resolve();
    await vi.waitFor(() => expect(f.accepted).toHaveBeenCalledExactlyOnceWith(true), fastWait);
    expect(f.harness.requests.filter((request) => request.method === "turn/steer")).toHaveLength(1);
    expect(f.recorder.hasPersisted()).toBe(true);
    const { clientId } = nativeSteer();
    const userItem = {
      id: "adapted-human",
      type: "userMessage",
      clientId,
      content: [{ type: "text", text: steerText, text_elements: [] }],
    };
    await f.item(userItem);
    expect(f.recorder.persistApproved).toHaveBeenCalledOnce();
    expect(
      (await f.readMessages()).filter((message) => messageText(message) === steerText),
    ).toHaveLength(1);
    const final = {
      id: "adapted-human-final",
      type: "agentMessage",
      phase: "final_answer",
      text: codaText,
    };
    const finalItem = f.item(final);
    await f.complete([prefix, userItem, final]);
    await finalItem;
    const result = await f.run;
    expect(readAttemptTerminal(result)).toMatchObject(successfulTerminal);
    expect(result.sourceReplyDeliveryState).toBe("missing");
    expect(f.recorder.persistApproved).toHaveBeenCalledOnce();
    expect(
      (await f.readMessages()).filter((message) => messageText(message) === steerText),
    ).toHaveLength(1);
  } finally {
    release.resolve();
  }
});
