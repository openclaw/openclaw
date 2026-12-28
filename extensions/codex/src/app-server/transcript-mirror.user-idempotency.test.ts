import path from "node:path";
import { embeddedAgentLog, type AgentMessage } from "openclaw/plugin-sdk/agent-harness-runtime";
import {
  initializeGlobalHookRunner,
  resetGlobalHookRunner,
} from "openclaw/plugin-sdk/hook-runtime";
import { createMockPluginRegistry } from "openclaw/plugin-sdk/plugin-test-runtime";
import { upsertSessionEntry } from "openclaw/plugin-sdk/session-store-runtime";
import {
  appendSessionTranscriptMessageByIdentity,
  readSessionTranscriptEvents,
} from "openclaw/plugin-sdk/session-transcript-runtime";
import { useSessionStoreTempDirs } from "openclaw/plugin-sdk/sqlite-runtime-testing";
import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import {
  castAgentMessage,
  makeAgentAssistantMessage,
  makeAgentUserMessage,
} from "openclaw/plugin-sdk/test-fixtures";
import { afterAll, afterEach, expect, it, vi } from "vitest";
import {
  createParams,
  registerCodexEventProjectorTestLifecycle,
} from "./event-projector.test-harness.js";
import { CodexTranscriptCheckpoint } from "./transcript-checkpoint.js";
import {
  attachCodexMirrorAttestation,
  fingerprintCodexMirrorSourceMessage,
} from "./transcript-mirror-attestation.js";
import { codexTranscriptMirrorRuntime } from "./transcript-mirror.js";
import { readMirrorMessages } from "./transcript-mirror.test-harness.js";
import {
  attachCodexAssistantItemIds,
  attachCodexMirrorIdentity,
  readMirrorIdentity,
} from "./upstream-prompt-provenance.js";

registerCodexEventProjectorTestLifecycle();
const sessionDirs = useSessionStoreTempDirs(afterAll, "codex-mirror-user-race-");

async function createTarget(sessionId: string, withSessionFile = false) {
  const target = {
    agentId: "main",
    sessionId,
    sessionKey: `agent:main:${sessionId}`,
    storePath: path.join(sessionDirs.make(), "openclaw-agent.sqlite"),
  };
  await upsertSessionEntry({
    ...target,
    entry: {
      sessionId,
      updatedAt: 1,
      ...(withSessionFile
        ? { sessionFile: `sqlite:${target.agentId}:${sessionId}:${target.storePath}` }
        : {}),
    },
  });
  return target;
}

function assistant(text: string, timestamp: number, identity: string) {
  return attachCodexMirrorIdentity(
    makeAgentAssistantMessage({ content: [{ type: "text", text }], timestamp }),
    identity,
  );
}

function workerOutOfMemory() {
  return new Error("SQLite worker stopped", {
    cause: Object.assign(new Error("heap out of memory"), { code: "ERR_WORKER_OUT_OF_MEMORY" }),
  });
}

function expectPublished(update: unknown) {
  expect(transcriptRace.publish.mock.calls).toMatchObject([[{ update }]]);
}

const transcriptRace = vi.hoisted(() => ({
  competingMessage: undefined as unknown,
  publishByIdentity: vi.fn(),
  publish: vi.fn(),
  beforeBatch: vi.fn<(keys: readonly string[]) => Promise<void>>().mockResolvedValue(undefined),
  beforeAppend: vi.fn<() => Promise<void>>().mockResolvedValue(undefined),
  beforeGroup: vi.fn<() => Promise<void>>().mockResolvedValue(undefined),
  afterGroup: vi.fn<() => Promise<void>>().mockResolvedValue(undefined),
}));

vi.mock("openclaw/plugin-sdk/session-transcript-runtime", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("openclaw/plugin-sdk/session-transcript-runtime")>();
  return {
    ...actual,
    publishSessionTranscriptUpdateByIdentity: transcriptRace.publishByIdentity,
  };
});

vi.mock("openclaw/plugin-sdk/codex-session-transcript-runtime", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("openclaw/plugin-sdk/codex-session-transcript-runtime")>();
  return {
    ...actual,
    appendCodexSessionTranscriptMirrorBatch: async (
      params: Parameters<typeof actual.appendCodexSessionTranscriptMirrorBatch>[0],
    ) => {
      await transcriptRace.beforeGroup();
      await transcriptRace.beforeBatch(
        params.messages.map((message) => (isRecord(message) ? String(message.idempotencyKey) : "")),
      );
      const saved = await actual.appendCodexSessionTranscriptMirrorBatch(params);
      await transcriptRace.afterGroup();
      return saved;
    },
    withCodexSessionTranscriptMirrorWrite: async (
      params: Parameters<typeof actual.withCodexSessionTranscriptMirrorWrite>[0],
      run: Parameters<typeof actual.withCodexSessionTranscriptMirrorWrite>[1],
    ) =>
      await actual.withCodexSessionTranscriptMirrorWrite(params, async (locked) => {
        const competingMessage = transcriptRace.competingMessage;
        transcriptRace.competingMessage = undefined;
        return await run({
          ...locked,
          publishCommittedUpdate: async (update) => {
            await locked.publishCommittedUpdate(update);
            transcriptRace.publish({ update });
          },
          readMessageFacts: async (factParams) => {
            await transcriptRace.beforeBatch(factParams.idempotencyKeys);
            const staleFacts = await locked.readMessageFacts(factParams);
            if (competingMessage) {
              await locked.appendMessage({
                message: competingMessage as AgentMessage,
                idempotencyLookup: "scan",
              });
            }
            return staleFacts;
          },
          appendMessageWithMessageSequence: async (options) => {
            await transcriptRace.beforeAppend();
            const result = await locked.appendMessageWithMessageSequence(options);
            return { ...result, lifecycleRevision: "committed-mirror-lifecycle" };
          },
        });
      }),
  };
});

afterEach(() => {
  resetGlobalHookRunner();
  transcriptRace.competingMessage = undefined;
  transcriptRace.publishByIdentity.mockReset();
  transcriptRace.publish.mockReset();
  transcriptRace.beforeBatch.mockReset().mockResolvedValue(undefined);
  transcriptRace.beforeAppend.mockReset().mockResolvedValue(undefined);
  transcriptRace.beforeGroup.mockReset().mockResolvedValue(undefined);
  transcriptRace.afterGroup.mockReset().mockResolvedValue(undefined);
});

it("publishes each committed assistant before a later mirror append can stall", async () => {
  transcriptRace.publishByIdentity.mockRejectedValue(new Error("Session reader queue full"));
  const target = await createTarget("commit-publication");
  const reachedSecond = Promise.withResolvers<void>();
  const releaseSecond = Promise.withResolvers<void>();
  transcriptRace.beforeAppend.mockResolvedValueOnce(undefined).mockImplementationOnce(async () => {
    reachedSecond.resolve();
    await releaseSecond.promise;
  });
  const mirror = codexTranscriptMirrorRuntime.mirror({
    ...target,
    runId: "run-1",
    idempotencyScope: "codex-app-server:thread-1",
    messages: ["first", "second"].map((itemId, index) =>
      attachCodexAssistantItemIds(assistant(itemId, index, `turn-1:assistant:${itemId}`), [itemId]),
    ),
  });
  try {
    await reachedSecond.promise;
    expect(await readMirrorMessages(target)).toEqual([{ role: "assistant", text: "first" }]);
    expectPublished({ assistantItemIds: ["first"], anchor: { displaySeq: 1 } });
  } finally {
    releaseSecond.resolve();
    await mirror;
  }
  expect(await readMirrorMessages(target)).toEqual([
    { role: "assistant", text: "first" },
    { role: "assistant", text: "second" },
  ]);
  expect(transcriptRace.publishByIdentity).not.toHaveBeenCalled();
  expect(transcriptRace.publish).toHaveBeenCalledTimes(2);
  expect(transcriptRace.publish.mock.calls[1]).toMatchObject([
    { update: { assistantItemIds: ["second"], anchor: { displaySeq: 2 } } },
  ]);
});

it("adopts a competing indexed user without duplicating writes or slowing assistant mirrors", async () => {
  const target = await createTarget("user-race", true);
  const redactedContent = [{ type: "text" as const, text: "[redacted by hook]" }];
  const redact = (message: AgentMessage) =>
    castAgentMessage({ ...message, content: redactedContent });
  const beforeMessageWrite = (...args: unknown[]) => {
    const event = args[0] as { message: AgentMessage };
    return { message: event.message.role === "user" ? redact(event.message) : event.message };
  };
  initializeGlobalHookRunner(
    createMockPluginRegistry([{ hookName: "before_message_write", handler: beforeMessageWrite }]),
  );

  const sourceUser = attachCodexMirrorIdentity(
    {
      ...makeAgentUserMessage({
        content: [{ type: "text", text: "private user prompt" }],
        timestamp: 1,
      }),
      idempotencyKey: "codex-user-race:prompt",
    },
    "turn-1:prompt",
  );
  const userFingerprint = fingerprintCodexMirrorSourceMessage(sourceUser);
  transcriptRace.competingMessage = attachCodexMirrorAttestation(
    redact(sourceUser),
    userFingerprint,
  );
  const result = await codexTranscriptMirrorRuntime.mirror({
    ...target,
    messages: [sourceUser, assistant("answer", 2, "turn-1:assistant")],
    idempotencyScope: "codex-app-server:thread-1",
  });

  const messageEvents = (await readSessionTranscriptEvents(target)).filter(
    (event): event is { id: string; type: "message"; message: AgentMessage } =>
      isRecord(event) && typeof event.id === "string" && event.type === "message",
  );
  const messages = messageEvents.map((event) => event.message);

  expect(messages.filter((message) => message.role === "user")).toHaveLength(1);
  expect(messages.filter((message) => message.role === "assistant")).toHaveLength(1);
  expect(result.userMessageReceipts).toMatchObject([
    {
      appended: false,
      message: {
        content: redactedContent,
        idempotencyKey: "codex-user-race:prompt",
        __openclaw: {
          mirrorOrigin: "codex-app-server",
          mirrorSourceFingerprint: userFingerprint,
        },
      },
      anchor: {
        entryId: messageEvents.find((event) => event.message.role === "user")?.id,
      },
    },
  ]);
  const [receipt] = result.userMessageReceipts;
  expect(receipt?.message).toBe(result.messagesPresent[0]);
  expect(result.assistantMirrorIdentitiesOwned).toEqual(["turn-1:assistant"]);
  expectPublished({
    lifecycleRevision: "committed-mirror-lifecycle",
    message: { role: "assistant" },
    anchor: { displaySeq: 2 },
  });
});

it("bounds checkpoint batches by payload and entry count while preserving write order", async () => {
  const target = await createTarget("checkpoint-batches");
  const params = { ...(await createParams()), ...target, sessionTarget: target };
  const checkpoint = new CodexTranscriptCheckpoint(params, "thread-1", "turn-1");
  const reasoning = "🦞".repeat(786_432);
  for (let index = 0; index < 37; index++) {
    const message =
      index < 3
        ? attachCodexMirrorIdentity(
            makeAgentAssistantMessage({
              content: [{ type: "thinking", thinking: reasoning }],
              timestamp: index + 1,
            }),
            `turn-1:item:${index}`,
          )
        : assistant(`message ${index}`, index + 1, `turn-1:item:${index}`);
    checkpoint.enqueue({ read: () => message });
  }
  await checkpoint.flush();
  await checkpoint.flush(true);
  const sizes = transcriptRace.beforeBatch.mock.calls.map(([keys]) => keys.length);
  expect(sizes.length).toBeGreaterThan(2);
  expect(Math.max(...sizes)).toBeLessThan(37);
  const messages = await readSessionTranscriptEvents(target);
  expect(
    messages.flatMap((event) =>
      isRecord(event) && event.type === "message"
        ? [readMirrorIdentity(castAgentMessage(event.message))]
        : [],
    ),
  ).toEqual(Array.from({ length: 37 }, (_, index) => `turn-1:item:${index}`));
}, 30_000);

it("keeps a split through worker recovery and advances past the rejected item once", async () => {
  const target = await createTarget("checkpoint-recovery");
  const other = { ...target, sessionId: "other", sessionKey: "agent:main:other" };
  await upsertSessionEntry({ ...other, entry: { sessionId: other.sessionId, updatedAt: 1 } });
  const params = { ...(await createParams()), ...target, sessionTarget: target };
  const checkpoint = new CodexTranscriptCheckpoint(params, "thread-1", "turn-1");
  const warn = vi.spyOn(embeddedAgentLog, "warn");
  transcriptRace.beforeBatch
    .mockRejectedValueOnce(workerOutOfMemory())
    .mockRejectedValueOnce(new Error("Worker reopening"))
    .mockImplementation(async (keys) => {
      if (keys.some((key) => key.endsWith(":oversized"))) {
        throw workerOutOfMemory();
      }
    });
  const messages = ["first", "oversized", "last"].map((id) => assistant(id, 1, `turn-1:${id}`));
  for (const message of messages) {
    checkpoint.enqueue({ read: () => message });
  }

  try {
    await checkpoint.flush();
    const otherWrite = appendSessionTranscriptMessageByIdentity({
      ...other,
      message: makeAgentUserMessage({ content: "independent session", timestamp: 1 }),
    });
    await Promise.all([checkpoint.flush(), otherWrite]);
    await checkpoint.flush(true);

    expect(transcriptRace.beforeBatch.mock.calls.map(([keys]) => keys.length)).toEqual([
      3, 1, 1, 1, 1, 1,
    ]);
    transcriptRace.beforeBatch.mockResolvedValue(undefined);
    await codexTranscriptMirrorRuntime.mirror({
      ...target,
      messages,
      idempotencyScope: "codex-app-server:thread-1",
      omittedMirrorIdentities: checkpoint.omittedMirrorIdentities,
    });
    expect(await readMirrorMessages(target)).toEqual([
      { role: "assistant", text: "first" },
      { role: "assistant", text: "last" },
    ]);
    expect(await readMirrorMessages(other)).toEqual([
      { role: "user", text: "independent session" },
    ]);
    expect(warn.mock.calls.filter(([message]) => message.includes("omitted oversized"))).toEqual([
      [
        "omitted oversized codex app-server transcript messages",
        expect.objectContaining({ runId: params.runId, sessionId: params.sessionId, omitted: 1 }),
      ],
    ]);
  } finally {
    warn.mockRestore();
  }
}, 30_000);

it("saves a checkpoint alone after its shared save ran out of memory", async () => {
  const target = await createTarget("checkpoint-shared-memory");
  const params = { ...(await createParams()), ...target, sessionTarget: target };
  const checkpoint = new CodexTranscriptCheckpoint(params, "thread-1", "turn-1");
  transcriptRace.beforeGroup.mockRejectedValue(workerOutOfMemory());
  checkpoint.enqueue({ read: () => assistant("small", 1, "turn-1:small") });
  await checkpoint.flush(true);
  expect(transcriptRace.beforeGroup).toHaveBeenCalledOnce();
  expect(await readMirrorMessages(target)).toHaveLength(1);
});

it("publishes the saved anchor after a shared save lost its receipt", async () => {
  const target = await createTarget("checkpoint-lost-receipt");
  const params = { ...(await createParams()), ...target, sessionTarget: target };
  const checkpoint = new CodexTranscriptCheckpoint(params, "thread-1", "turn-1");
  const enqueue = (id: string) =>
    checkpoint.enqueue({
      read: () => attachCodexAssistantItemIds(assistant(id, 1, `turn-1:${id}`), [id]),
    });
  transcriptRace.afterGroup.mockRejectedValueOnce(new Error("lost receipt"));
  enqueue("first");
  await checkpoint.flush();
  expect(transcriptRace.publish).not.toHaveBeenCalled();
  await checkpoint.flush();
  expectPublished({ assistantItemIds: ["first"], anchor: { displaySeq: 1 } });
  enqueue("second");
  await checkpoint.flush(true);
  expect(transcriptRace.beforeGroup).toHaveBeenCalledTimes(2);
  expect(await readMirrorMessages(target)).toHaveLength(2);
});

it("uses the recovered batch limit for every remaining checkpoint item", async () => {
  const target = await createTarget("checkpoint-split-siblings");
  const params = { ...(await createParams()), ...target, sessionTarget: target };
  const checkpoint = new CodexTranscriptCheckpoint(params, "thread-1", "turn-1");
  transcriptRace.beforeBatch.mockImplementation(async (keys) => {
    if (keys.length > 1) {
      throw workerOutOfMemory();
    }
  });
  for (const id of ["first", "second", "third", "last"]) {
    checkpoint.enqueue({ read: () => assistant(id, 1, `turn-1:${id}`) });
  }
  await checkpoint.flush(true);
  expect(transcriptRace.beforeBatch.mock.calls.map(([keys]) => keys.length)).toEqual([
    4, 2, 1, 1, 1, 1,
  ]);
  expect(await readMirrorMessages(target)).toHaveLength(4);
});

it.each([true, false])(
  "settles an async delivery after a bounded worker OOM retry (recovers=%s)",
  async (recovers) => {
    const target = await createTarget("async-oversized");
    const onBlockReply = vi.fn();
    const params = { ...(await createParams()), ...target, sessionTarget: target, onBlockReply };
    transcriptRace.beforeBatch.mockRejectedValueOnce(workerOutOfMemory());
    if (!recovers) {
      transcriptRace.beforeBatch.mockRejectedValueOnce(workerOutOfMemory());
      onBlockReply.mockRejectedValueOnce(new Error("Channel temporarily unavailable"));
    }
    const warn = vi.spyOn(embeddedAgentLog, "warn");
    const omittedMirrorIdentities = new Set<string>();
    try {
      const deliver = () =>
        codexTranscriptMirrorRuntime.deliverAsyncMessageBestEffort({
          cwd: params.workspaceDir,
          params,
          itemId: "async-item",
          message: assistant("async reply", 1, "unused"),
          text: "async reply",
          threadId: "thread-1",
          turnId: "turn-1",
          omittedMirrorIdentities,
        });
      if (!recovers) {
        await expect(deliver()).resolves.toBe("retry");
      }
      await expect(deliver()).resolves.toBe("settled");
      expect(transcriptRace.beforeBatch).toHaveBeenCalledTimes(2);
      expect(onBlockReply).toHaveBeenCalledTimes(recovers ? 1 : 2);
      expect(onBlockReply).toHaveBeenLastCalledWith(
        expect.objectContaining({
          text: recovers
            ? "async reply"
            : "OpenClaw couldn’t deliver a Codex update after a problem saving it to chat history.",
        }),
        expect.objectContaining({ deliveryIntentId: expect.any(String) }),
      );
      if (recovers) {
        expect(warn).not.toHaveBeenCalled();
      } else {
        expect(warn).toHaveBeenCalledWith(
          "omitted oversized codex app-server transcript messages",
          expect.objectContaining({ runId: params.runId, sessionId: params.sessionId, omitted: 1 }),
        );
      }
    } finally {
      warn.mockRestore();
    }
  },
);
