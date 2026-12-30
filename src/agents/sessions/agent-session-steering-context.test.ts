import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import { streamOpenAIResponses } from "@openclaw/ai/internal/openai";
import type { Context, Model } from "openclaw/plugin-sdk/llm";
import { Type } from "typebox";
import { afterEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import { createQueueTestRun } from "../../auto-reply/reply/queue.test-helpers.js";
import { bindQueuedMessageRefresh } from "../../auto-reply/reply/queued-message-refresh.js";
import { upsertSessionEntryCore } from "../../config/sessions/session-accessor.js";
import { readRuntimePromptMediaFacts } from "../../media/media-facts.js";
import { annotateInterSessionPromptText } from "../../sessions/input-provenance.js";
import {
  createUserTurnTranscriptRecorder,
  type UserTurnTranscriptRecorder,
} from "../../sessions/user-turn-transcript.js";
import { readModelPromptProjection } from "../../sessions/user-turn-transcript.message.js";
import { createTestUserTurnTranscriptTarget } from "../../sessions/user-turn-transcript.test-support.js";
import { createDeferredCore } from "../../shared/deferred.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import {
  sanitizeSessionHistory,
  validateReplayTurns,
} from "../embedded-agent-runner/replay-history.js";
import {
  installModelPromptProjection,
  normalizeMessagesForLlmBoundary,
} from "../embedded-agent-runner/run/attempt-llm-boundary.js";
import { installAttemptPermissionPrompt } from "../embedded-agent-runner/run/attempt-permission-prompt.js";
import { steerActiveSessionWithOptionalDeliveryWait } from "../embedded-agent-runner/run/attempt-queue-message.js";
import { createUserTranscriptContextRegistry } from "../embedded-agent-runner/run/attempt-user-transcript-context-registry.js";
import { materializeProviderContext } from "../embedded-agent-runner/run/images.js";
import { buildSystemUpdateMessage } from "../embedded-agent-runner/run/runtime-context-prompt.js";
import { repairRejectedThinkingReplayInSessionManager } from "../embedded-agent-runner/thinking-replay-repair.js";
import { createEnteredGate } from "../entered-gate.test-support.js";
import {
  INTERNAL_RUNTIME_CONTEXT_BEGIN,
  INTERNAL_RUNTIME_CONTEXT_END,
} from "../internal-runtime-context.js";
import { guardSessionManager } from "../session-tool-result-guard-wrapper.js";
import {
  createAssistant,
  createAssistantResultStream,
  createTestSession,
  holdAssistantResponse,
  registerAgentSessionLoopTestLifecycle,
  streamMocks,
  testModel,
} from "./agent-session-loop-correctness.test-support.js";
import { createResourceLoader } from "./agent-session-loop-resource-loader.test-support.js";
import { agentSessionQueuePromptContext } from "./agent-session-prompting.js";
import { SessionManager } from "./session-manager.js";

registerAgentSessionLoopTestLifecycle();
const tempDirs = useAutoCleanupTempDirTracker(afterEach);

type Session = Awaited<ReturnType<typeof createTestSession>>["session"];
type BoundaryOptions = NonNullable<Parameters<typeof normalizeMessagesForLlmBoundary>[1]>;
const textBlock = (text: string) => ({ type: "text" as const, text });
const extension = (content: string) => ({
  customType: "extension.context",
  content,
  display: false,
});

function installBoundary(session: Session, options: () => BoundaryOptions) {
  const convert = session.agent.convertToLlm.bind(session.agent);
  session.agent.convertToLlm = (messages) =>
    convert(normalizeMessagesForLlmBoundary(messages, options()));
}

function installTranscriptBoundary(session: Session, options: BoundaryOptions) {
  const registry = createUserTranscriptContextRegistry();
  let recorder: UserTurnTranscriptRecorder | undefined;
  guardSessionManager(session.sessionManager, {
    onUserMessagePreparingForPersistence: (_runtime, current) => {
      recorder = current;
    },
    onUserMessagePersisted: (persisted, runtime) => {
      if (runtime) {
        registry.record(runtime, persisted, recorder);
      }
    },
  });
  installBoundary(session, () => ({ ...options, userTranscriptContexts: registry.list() }));
  return registry;
}

function installPermissionPrompt(session: Session) {
  installAttemptPermissionPrompt({
    activeSession: session,
    attempt: {},
    runAbortSignal: new AbortController().signal,
    setActiveSessionSystemPrompt: (systemPrompt) => {
      session.setBaseSystemPrompt(systemPrompt);
      return systemPrompt;
    },
    prepareSystemPromptUpdate: (systemPrompt) => ({ systemPrompt }),
  });
}

function holdInitialRequest(
  nextText: string,
  thinking: () => Exclude<Parameters<typeof createAssistant>[1], string> = () => [],
) {
  const requests: Context[] = [];
  const firstRequest = createDeferredCore();
  let held: ReturnType<typeof holdAssistantResponse> | undefined;
  streamMocks.streamSimple.mockImplementation((model: Model, context: Context) => {
    requests.push(context);
    if (requests.length !== 1) {
      return createAssistantResultStream(
        createAssistant(model, [...thinking(), textBlock(nextText)]),
      );
    }
    held = holdAssistantResponse(() =>
      createAssistant(model, [...thinking(), textBlock("Initial answer")]),
    );
    firstRequest.resolve();
    return held.response;
  });
  return { requests, firstRequest, finish: () => held?.release() };
}

const quotedContext = (text: string) => ({
  text,
  fragments: [{ kind: "conversation-data" as const, text }],
});

function captureResponses(toolRounds = 0, toolId = (_round: number) => "refresh") {
  const requests: Context[] = [];
  streamMocks.streamSimple.mockImplementation((model: Model, context: Context) => {
    requests.push(context);
    const callTool = requests.length <= toolRounds;
    return createAssistantResultStream(
      createAssistant(
        model,
        callTool
          ? [{ type: "toolCall", id: toolId(requests.length), name: "refresh", arguments: {} }]
          : [textBlock("Done")],
        callTool ? "toolUse" : "stop",
      ),
    );
  });
  return requests;
}

const refreshResult = () => ({ content: [textBlock("Refreshed")], details: {} });
const refreshTool = (description: string, execute = async () => refreshResult()) => ({
  name: "refresh",
  label: "Refresh",
  description,
  parameters: Type.Object({}),
  execute,
});
const queueUpdate = (session: Session, text: string, runtime = false) =>
  session[agentSessionQueuePromptContext](
    buildSystemUpdateMessage(text, runtime ? "runtime-context" : "prompt-update", runtime),
  );

type SteeringOptions = Parameters<typeof steerActiveSessionWithOptionalDeliveryWait>[2];
async function withHeldPrompt(
  session: Session,
  held: ReturnType<typeof holdInitialRequest>,
  setup: (queue: (text: string, options: SteeringOptions) => Promise<void>) => Promise<void>,
) {
  const active = session.prompt("An unrelated discussion is active.");
  const pending: ReturnType<typeof steerActiveSessionWithOptionalDeliveryWait>[] = [];
  try {
    await Promise.race([held.firstRequest.promise, active]);
    await setup(async (text, options) => {
      const accepted = createDeferredCore<boolean>();
      pending.push(
        steerActiveSessionWithOptionalDeliveryWait(session, text, {
          ...options,
          onQueueAccepted: accepted.resolve,
        }),
      );
      expect(await accepted.promise).toBe(true);
    });
    held.finish();
    await Promise.all([active, ...pending]);
  } finally {
    held.finish();
    await Promise.allSettled([active, ...pending]);
  }
}

it("preserves operator context and runtime facts after a later extension message", async () => {
  const requests = captureResponses();
  const extensionMessage = extension("Hook context");
  const { session, sessionManager } = await createTestSession({
    extension: (api) => {
      api.on("before_agent_start", async () => ({ message: extensionMessage }));
    },
  });
  installPermissionPrompt(session);
  let queuedExtension = false;
  session.agent.subscribe(async (event) => {
    if (event.type === "turn_end" && !queuedExtension) {
      queuedExtension = true;
      await session.sendCustomMessage(
        { ...extensionMessage, content: "Later extension context" },
        { deliverAs: "steer" },
      );
    }
  });
  installBoundary(session, () => ({}));
  queueUpdate(session, "Rules changed");
  await session.sendCustomMessage(
    { ...extensionMessage, content: "Queued context" },
    { deliverAs: "nextTurn" },
  );
  queueUpdate(session, "Current facts", true);

  await session.prompt("Question");

  expect(requests[0]?.messages).toMatchObject([
    { role: "user", content: "Question" },
    { role: "user", content: [textBlock("Queued context")] },
    { role: "user", content: [textBlock("Hook context")] },
    { role: "user", content: "Rules changed", operatorMessage: { turnScoped: false } },
    { role: "user", content: expect.stringContaining("Current facts"), runtimeContext: {} },
  ]);
  expect(requests).toHaveLength(2);
  expect(requests[1]?.messages.slice(0, requests[0]!.messages.length)).toEqual(
    requests[0]?.messages,
  );
  expect(requests[1]?.messages.slice(-1)).toMatchObject([
    { role: "user", content: [textBlock("Later extension context")] },
  ]);
  expect(sessionManager.buildSessionContext().messages.slice(1, 5)).toMatchObject([
    { customType: "extension.context", content: "Queued context" },
    { customType: "extension.context", content: "Hook context" },
    { customType: "openclaw.system-update", content: "Rules changed" },
    { customType: "openclaw.system-update", content: "Current facts" },
  ]);
});

it.each([false, true])(
  "preserves runtime facts through tool results and steering: %s",
  async (newUser) => {
    const requests = captureResponses(1);
    const { session } = await createTestSession({
      customTools: [
        refreshTool("Refresh current permissions", async () => {
          if (newUser) {
            session.agent.steer({
              role: "user",
              content: "Start a different task.",
              timestamp: 2,
            });
          }
          for (const content of ["First extension context", "Second extension context"]) {
            await session.sendCustomMessage(extension(content), { deliverAs: "steer" });
          }
          return refreshResult();
        }),
      ],
    });
    installBoundary(session, () => ({}));
    session.agent.steeringMode = "all";
    session.agent.prepareNextTurn = () => {
      if (session.messages.at(-1)?.role !== "toolResult") {
        return undefined;
      }
      const cancel = queueUpdate(session, "Withdrawn update");
      queueUpdate(session, "Permissions changed");
      cancel();
      return undefined;
    };
    installPermissionPrompt(session);
    queueUpdate(session, "Initial facts", true);

    await session.prompt("Refresh");

    expect(requests).toHaveLength(2);
    expect(requests[1]?.messages.slice(0, 2)).toEqual(requests[0]?.messages);
    expect(requests[1]?.messages.slice(2)).toMatchObject([
      { role: "assistant", content: [{ type: "toolCall", id: "refresh" }] },
      { role: "toolResult", toolCallId: "refresh", content: [textBlock("Refreshed")] },
      ...(newUser ? [{ role: "user", content: "Start a different task." }] : []),
      { role: "user", content: [textBlock("First extension context")] },
      { role: "user", content: [textBlock("Second extension context")] },
      { role: "user", content: "Permissions changed", operatorMessage: { turnScoped: false } },
    ]);
    expect(session.messages.at(-1)).toMatchObject({
      role: "assistant",
      content: [{ type: "text", text: "Done" }],
    });
    expect(JSON.stringify(session.messages)).not.toContain("Withdrawn update");
    expect(
      session.messages.filter(
        (message) => message.role === "custom" && message.content === "Initial facts",
      ),
    ).toHaveLength(1);
  },
);

it.each(["live", "checkpoint"])(
  "delivers queued recordings on separate full requests in %s mode",
  async (route) => {
    const { session } = await createTestSession();
    session.agent.steeringMode = "all";
    installTranscriptBoundary(session, { sessionVersion: 4 });
    const workspaceDir = tempDirs.make("queued-recording-");
    const clips: Buffer[] = [];
    const held = holdInitialRequest("Done");
    const steer = vi.fn(async () => true);
    await withHeldPrompt(session, held, async (queue) => {
      for (const [name, mb] of [
        ["first", 9],
        ["second", 8],
      ] as const) {
        const wav = Buffer.alloc(mb * 1024 * 1024, mb);
        wav.write(
          "524946462800000057415645666d74201000000001000100803e0000007d0000020010006461746104000000",
          0,
          "hex",
        );
        wav.writeUInt32LE(wav.length - 8, 4);
        wav.writeUInt32LE(wav.length - 44, 40);
        clips.push(wav);
        const path = join(workspaceDir, `${name}.wav`);
        writeFileSync(path, wav);
        const media = [
          { nativeAudio: true as const, contentType: "audio/wav", path, sizeBytes: wav.length },
        ];
        await queue(
          name,
          name === "first"
            ? { media }
            : {
                userTurnTranscriptRecorder: createUserTurnTranscriptRecorder({
                  input: { text: name, media },
                  target: createTestUserTurnTranscriptTarget(),
                }),
              },
        );
      }
      if (route === "live") {
        const options = streamMocks.streamSimple.mock.calls[0]?.[2];
        expect(options?.onActiveResponse).toBeDefined();
        options?.onActiveResponse?.({ steer, needsContinuation: () => false });
        await setImmediate();
      }
    });
    expect(steer).not.toHaveBeenCalled();
    expect(held.requests.slice(1).map((request) => request.messages.at(-1)?.content)).toEqual([
      "first",
      "second",
    ]);
    for (const [index, context] of held.requests.slice(1).entries()) {
      const provider = await materializeProviderContext({
        context,
        workspaceDir,
        localRoots: [workspaceDir],
        supportsNativeAudio: true,
      });
      const current = provider.messages.at(-1);
      const audio =
        current?.role === "user" && Array.isArray(current.content)
          ? current.content.filter((block) => block.type === "audio")
          : [];
      expect(audio, `recording ${index + 1}`).toHaveLength(1);
      expect(Buffer.from(audio[0]!.data, "base64").equals(clips[index]!)).toBe(true);
    }
  },
);

it.each(["live", "checkpoint"])(
  "drops a quoted photo withdrawn before the %s steering boundary",
  async (route) => {
    const { session } = await createTestSession();
    installTranscriptBoundary(session, { sessionVersion: 4 });
    const workspaceDir = tempDirs.make("withdrawn-quote-");
    const path = join(workspaceDir, "quoted.png");
    writeFileSync(
      path,
      Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAQAAAAECAIAAAAmkwkpAAAALElEQVR4nAXBgQAAAAzDsJKMZCQnOdghivUEwWBxQGpq6xRZs3adRc6cPece44sU8XXHMB4AAAAASUVORK5CYII=",
        "base64",
      ),
    );
    const held = holdInitialRequest("Done");
    const steered = createDeferredCore<Context["messages"]>();
    let withdrawn = false;
    await withHeldPrompt(session, held, async (queue) => {
      await queue("Describe this", {
        images: [{ type: "image", data: "cXVvdGVk", mimeType: "image/png" }],
        media: [{ path, contentType: "image/png", source: "quote" }],
        currentInboundContext: { text: "", omitWithdrawnQuotedMedia: () => withdrawn },
      });
      withdrawn = true;
      if (route === "live") {
        streamMocks.streamSimple.mock.calls[0]?.[2]?.onActiveResponse?.({
          steer: async (messages) => {
            steered.resolve([...messages]);
            return true;
          },
          needsContinuation: () => true,
        });
        await steered.promise;
      }
    });
    const contexts = held.requests.slice(1);
    if (route === "live") {
      contexts.push({ messages: await steered.promise });
    }
    expect(JSON.stringify(contexts)).toContain("Describe this");
    for (const context of contexts) {
      const provider = await materializeProviderContext({
        context,
        workspaceDir,
        localRoots: [workspaceDir],
      });
      expect(JSON.stringify(provider.messages)).not.toContain('"type":"image"');
    }
  },
);

it("keeps every context when all steering messages drain together", async () => {
  const held = holdInitialRequest("Steering received");
  const { session } = await createTestSession();
  session.agent.steeringMode = "all";
  installBoundary(session, () => ({ sessionVersion: 4 }));
  await withHeldPrompt(session, held, async (queue) => {
    for (const subject of ["invitation", "poster"]) {
      const contextText = `Replied message (untrusted, for context): ${subject}`;
      await queue("Use the same color.", {
        isInboundUserMessage: true,
        currentInboundContext: quotedContext(contextText),
      });
    }
  });
  expect(held.requests).toHaveLength(2);
  const steeringRequest = JSON.stringify(held.requests[1]?.messages);
  expect(steeringRequest).toContain("invitation");
  expect(steeringRequest).toContain("poster");
});

it("persists retained steering context through session reopen", async () => {
  const claudeModel = {
    ...testModel,
    id: "claude-sonnet-4-6",
    name: "Claude Sonnet 4.6",
    api: "anthropic-messages",
    provider: "anthropic",
  } satisfies Model;
  const held = holdInitialRequest("Done", () => [
    { type: "thinking", thinking: "signed thought", thinkingSignature: "signature" },
  ]);
  const { session, sessionManager } = await createTestSession({ model: claudeModel });
  const retainedBoundary = () => ({ sessionVersion: 4 });
  installBoundary(session, retainedBoundary);
  await withHeldPrompt(session, held, async (queue) => {
    const contextText = "Replied message (untrusted, for context): keep violet";
    await queue("Use the same color.", {
      isInboundUserMessage: true,
      currentInboundContext: quotedContext(contextText),
    });
  });

  session.dispose();
  const replayRequests = captureResponses();
  const { session: reopened } = await createTestSession({ model: claudeModel, sessionManager });
  installBoundary(reopened, retainedBoundary);
  await reopened.prompt("Continue");

  const replay = JSON.stringify(replayRequests[0]?.messages);
  expect(replay).toContain("keep violet");
  expect(replay).toContain("signature");
  expect(replay.indexOf("keep violet")).toBeLessThan(replay.lastIndexOf("signature"));
});

it.each(["sessions_send", "subagent_settle"] as const)(
  "preserves the provider prefix after a steered %s delivery is replayed in a fresh run",
  async (sourceTool) => {
    const provenance = {
      kind: "inter_session" as const,
      sourceSessionKey: "agent:main:subagent:synthetic-child",
      sourceChannel: "internal",
      sourceTool,
    };
    const text = "The delegated task is complete.";
    const delivered =
      sourceTool === "sessions_send" ? annotateInterSessionPromptText(text, provenance) : text;
    const held = holdInitialRequest("Completion received");
    const { session, sessionManager } = await createTestSession();
    const boundaryOptions = {
      sessionVersion: 4,
      timezone: "UTC",
    };
    installTranscriptBoundary(session, boundaryOptions);
    await withHeldPrompt(session, held, async (queue) => {
      await queue(delivered, {
        waitForTranscriptCommit: true,
        userTurnTranscriptRecorder: createUserTurnTranscriptRecorder({
          input: {
            text: delivered,
            provenance,
            idempotencyKey: "synthetic-completion:user",
            timestamp: 1_700_000_000_000,
          },
          target: createTestUserTurnTranscriptTarget(),
        }),
      });
    });
    expect(held.requests).toHaveLength(2);
    const first = held.requests[1]!;
    session.dispose();

    const replayRequests = captureResponses();
    const { session: reopened } = await createTestSession({ sessionManager });
    const sanitized = await sanitizeSessionHistory({
      messages: reopened.messages,
      modelApi: testModel.api,
      sessionManager,
      sessionId: sessionManager.getSessionId(),
    });
    reopened.agent.state.messages = await validateReplayTurns({
      messages: sanitized,
      modelApi: testModel.api,
    });
    installBoundary(reopened, () => boundaryOptions);
    await reopened.prompt("Continue the discussion.");
    expect(replayRequests).toHaveLength(1);

    const inputs: unknown[][] = [];
    for (const context of [first, replayRequests[0]!]) {
      const stream = streamOpenAIResponses({ ...testModel, api: "openai-responses" }, context, {
        apiKey: "fixture-transport-value",
        onPayload(payload) {
          inputs.push((payload as { input: unknown[] }).input);
          throw new Error("stop after payload capture");
        },
      });
      expect((await stream.result()).stopReason).toBe("error");
    }
    expect(inputs).toHaveLength(2);
    const before = inputs[0]!;
    const after = inputs[1]!;
    expect(JSON.stringify(after.slice(0, before.length))).toBe(JSON.stringify(before));
    expect(JSON.stringify(before)).toContain(`sourceTool=${sourceTool}`);
  },
);

it("replays a steered document attachment with the bytes the model first saw", async () => {
  await withOpenClawTestState({ label: "steered-document-projection" }, async (state) => {
    const target = {
      agentId: "main",
      sessionId: "steered-document",
      sessionKey: "agent:main:steered-document",
      storePath: join(state.agentDir("main"), "openclaw-agent.sqlite"),
    };
    await upsertSessionEntryCore(target, { sessionId: target.sessionId, updatedAt: 1 });
    const shown = "Summarize the attached notes.";
    const prefix = "[media attached: notes.txt (text/plain)]\n\n";
    const body = `${shown}\n\n<file name="notes.txt">steered document body</file>`;
    const steered = prefix + body;
    const edited = "Summarize the updated notes.";
    const held = holdInitialRequest("Summary sent");
    const { session } = await createTestSession({
      sessionManager: await SessionManager.openAsync(target, state.workspaceDir),
    });
    const boundaryOptions = { sessionVersion: 4, timezone: "UTC" };
    const contexts = installTranscriptBoundary(session, boundaryOptions);
    installModelPromptProjection({
      session,
      transcriptPrompt: "",
      shouldCapturePrompt: () => true,
      getUserTranscriptContexts: () => contexts.list(),
    });
    const recorder = createUserTurnTranscriptRecorder({
      input: { text: shown, idempotencyKey: "steer-document:user", timestamp: 1_700_000_000_000 },
      target: { ...target, sessionEntry: { sessionId: target.sessionId, updatedAt: 1 } },
    });
    bindQueuedMessageRefresh(
      createQueueTestRun({
        prompt: steered,
        summaryLine: body,
        transcriptPrompt: prefix + shown,
        userTurnTranscriptRecorder: recorder,
        turnAdoptionLifecycle: {
          admission: "exclusive",
          onAdopted() {},
          queuedMessage: { original: shown, read: async () => edited },
        },
      }),
      {},
    );
    await withHeldPrompt(session, held, async (queue) => {
      await queue(steered, { waitForTranscriptCommit: true, userTurnTranscriptRecorder: recorder });
    });
    expect(session.getLastAssistantText()).toBe("Summary sent");
    expect(held.requests).toHaveLength(2);
    const first = held.requests[1]!;
    session.dispose();

    const replayRequests = captureResponses();
    const { session: reopened } = await createTestSession({
      sessionManager: await SessionManager.openAsync(target, state.workspaceDir),
    });
    installBoundary(reopened, () => boundaryOptions);
    await reopened.prompt("Continue.");
    expect(replayRequests).toHaveLength(1);
    const firstMessages = JSON.stringify(first.messages);
    expect(firstMessages).toContain("steered document body");
    expect(firstMessages).toContain(edited);
    expect(firstMessages).not.toContain(shown);
    expect(
      reopened.sessionManager
        .getEntries()
        .filter((entry) => entry.type === "message" && entry.message.role === "user")[1],
    ).toMatchObject({ message: { content: edited, idempotencyKey: "steer-document:user" } });
    const replayed = JSON.stringify(replayRequests[0]!.messages);
    expect(replayed.slice(0, firstMessages.length - 1)).toBe(firstMessages.slice(0, -1));
  });
});

it("continues with a steered message saved while the transcript index is rebuilding", async () => {
  await withOpenClawTestState({ label: "steered-during-index-rebuild" }, async (state) => {
    const target = {
      agentId: "main",
      sessionId: "steered-during-rebuild",
      sessionKey: "agent:main:steered-during-rebuild",
      storePath: join(state.agentDir("main"), "openclaw-agent.sqlite"),
    };
    await upsertSessionEntryCore(target, { sessionId: target.sessionId, updatedAt: 1 });
    const sessionManager = await SessionManager.openAsync(target, state.workspaceDir);
    await sessionManager.appendMessageAsync({
      role: "user",
      content: "Earlier question",
      timestamp: 1,
    });
    await sessionManager.appendMessageAsync(
      createAssistant(testModel, [
        { type: "thinking", thinking: "Earlier thought", thinkingSignature: "rejected" },
        textBlock("Earlier answer"),
      ]),
    );
    const held = holdInitialRequest("Both requests handled");
    const { session } = await createTestSession({ sessionManager });
    const contexts = installTranscriptBoundary(session, { sessionVersion: 4, timezone: "UTC" });
    installModelPromptProjection({
      session,
      transcriptPrompt: "",
      shouldCapturePrompt: () => true,
      getUserTranscriptContexts: () => contexts.list(),
    });
    const recorder = createUserTurnTranscriptRecorder({
      input: { text: "Also check the garden.", idempotencyKey: "steer-rebuild:user", timestamp: 2 },
      target: { ...target, sessionEntry: { sessionId: target.sessionId, updatedAt: 1 } },
    });
    await withHeldPrompt(session, held, async (queue) => {
      await queue("Also check the garden.", { userTurnTranscriptRecorder: recorder });
      await expect(
        repairRejectedThinkingReplayInSessionManager({ sessionManager }),
      ).resolves.toMatchObject({ repaired: true });
    });
    expect(session.messages.at(-1)).toMatchObject({ role: "assistant", stopReason: "stop" });
    expect(held.requests).toHaveLength(2);
    expect(session.getLastAssistantText()).toBe("Both requests handled");
    expect(recorder.getAdmissionReceipt()).toMatchObject({ role: "user" });
    expect(readModelPromptProjection(recorder.getPersistedMessage?.())).toBe(
      "Also check the garden.",
    );
  });
});

function editableSteer(text: string, read: (signal: AbortSignal) => Promise<string | undefined>) {
  const recorder = createUserTurnTranscriptRecorder({
    input: { text },
    target: createTestUserTurnTranscriptTarget(),
  });
  bindQueuedMessageRefresh(
    createQueueTestRun({
      prompt: text,
      transcriptPrompt: text,
      summaryLine: text.trim(),
      userTurnTranscriptRecorder: recorder,
      turnAdoptionLifecycle: {
        admission: "exclusive",
        onAdopted() {},
        queuedMessage: { original: text.trim(), read },
      },
    }),
    {},
  );
  return recorder;
}

it.each(["accepted", "declined", "stale"] as const)(
  "freezes a live revision only on acceptance (%s)",
  async (result) => {
    const accepted = result === "accepted";
    const { session, sessionManager } = await createTestSession();
    const held = holdInitialRequest("Done");
    const submission = createDeferredCore<Context["messages"]>();
    let latest = "South desk";
    await withHeldPrompt(session, held, async (queue) => {
      const original = "  North desk  ";
      await queue(original, {
        userTurnTranscriptRecorder: editableSteer(original, async () => latest),
      });
      const options = streamMocks.streamSimple.mock.calls[0]?.[2];
      expect(options?.onActiveResponse).toBeDefined();
      options?.onActiveResponse?.({
        steer: async (messages) => {
          submission.resolve(structuredClone([...messages]));
          if (result === "stale") {
            throw new Error("stale response");
          }
          return accepted;
        },
        needsContinuation: () => accepted,
      });
      await submission.promise;
      latest = "Later edit";
    });
    if (result === "stale") {
      expect(held.requests).toHaveLength(1);
      await session.agent.continue();
    }
    const submitted = await submission.promise;
    expect(submitted).toMatchObject([{ content: [textBlock("South desk")] }]);
    const expected = accepted ? "South desk" : "Later edit";
    expect(held.requests[1]?.messages.at(-1)).toMatchObject({ content: [textBlock(expected)] });
    expect(sessionManager.buildSessionContext().messages.at(-2)).toMatchObject({
      role: "user",
      content: [textBlock(expected)],
    });
  },
);

it.each(["live", "checkpoint"])("shares the lookup budget for a %s batch", async (route) => {
  const { session } = await createTestSession();
  session.agent.steeringMode = "all";
  const held = holdInitialRequest("Done");
  const submitted = createDeferredCore<Context["messages"]>();
  const reads: string[] = [];
  using clock = vi.spyOn(performance, "now").mockReturnValue(100);
  await withHeldPrompt(session, held, async (queue) => {
    for (const text of ["first", "second"]) {
      await queue(text, {
        userTurnTranscriptRecorder: editableSteer(text, async () => {
          reads.push(text);
          clock.mockReturnValue(3_100);
          return undefined;
        }),
      });
    }
    if (route === "live") {
      const options = streamMocks.streamSimple.mock.calls[0]?.[2];
      expect(options?.onActiveResponse).toBeDefined();
      options?.onActiveResponse?.({
        steer: async (messages) => {
          submitted.resolve(structuredClone([...messages]));
          return true;
        },
        needsContinuation: () => true,
      });
      await submitted.promise;
    }
  });
  expect(reads).toEqual(["first"]);
  const delivered =
    route === "live" ? await submitted.promise : held.requests[1]?.messages.slice(-2);
  expect(delivered).toMatchObject([
    { content: [textBlock("first")] },
    { content: [textBlock("second")] },
  ]);
});

it("stops live edit reads on close and refreshes both steers at the ordinary checkpoint", async () => {
  const { session } = await createTestSession();
  session.agent.steeringMode = "all";
  const held = holdInitialRequest("Done");
  const started = createDeferredCore<AbortSignal>();
  const release = createDeferredCore();
  const reads: string[] = [];
  await withHeldPrompt(session, held, async (queue) => {
    for (const text of ["first", "second"]) {
      await queue(text, {
        userTurnTranscriptRecorder: editableSteer(text, async (signal) => {
          reads.push(text);
          if (reads.length === 1) {
            started.resolve(signal);
            await release.promise;
            signal.throwIfAborted();
          }
          return text + " edited";
        }),
      });
    }
    const close = streamMocks.streamSimple.mock.calls[0]?.[2]?.onActiveResponse?.({
      steer: async () => {
        throw new Error("Closed response received a steer");
      },
    });
    expect(close).toBeTypeOf("function");
    const signal = await started.promise;
    close?.();
    release.resolve();
    expect(signal.aborted).toBe(true);
  });
  expect(reads).toEqual(["first", "first", "second"]);
  expect(held.requests[1]?.messages.slice(-2)).toMatchObject([
    { content: [textBlock("first edited")] },
    { content: [textBlock("second edited")] },
  ]);
});

it("leaves a steer uncommitted when the active run stops during a checkpoint read", async () => {
  const { session, sessionManager } = await createTestSession();
  const held = holdInitialRequest("Unexpected reply");
  const ended = vi.fn();
  session.subscribe((event) => {
    if (event.type === "agent_end") {
      ended(event.messages);
    }
  });
  await withHeldPrompt(session, held, async (queue) => {
    await queue("Unsent DM", {
      userTurnTranscriptRecorder: editableSteer("Unsent DM", async () => {
        session.agent.abort();
        return "Late edit";
      }),
    });
  });
  expect(held.requests).toHaveLength(1);
  expect(
    sessionManager.buildSessionContext().messages.filter((m) => m.role === "user"),
  ).toHaveLength(1);
  expect(ended).toHaveBeenCalledExactlyOnceWith(session.messages);
  expect(session.messages).toContainEqual(expect.objectContaining({ stopReason: "aborted" }));
  expect(session.getSteeringMessages()).toEqual(["Unsent DM"]);
});

it("withdraws a cancelled steer while its live edit lookup is pending", async () => {
  const { session } = await createTestSession();
  const held = holdInitialRequest("Unexpected reply");
  const source = new AbortController();
  const accepted = createDeferredCore<boolean>();
  const readingGate = createEnteredGate();
  let sent = false;
  await withHeldPrompt(session, held, async () => {
    const options = streamMocks.streamSimple.mock.calls[0]?.[2];
    expect(options?.onActiveResponse).toBeDefined();
    options?.onActiveResponse?.({
      steer: async () => {
        sent = true;
        return true;
      },
    });
    const delivery = steerActiveSessionWithOptionalDeliveryWait(session, "Withdraw this", {
      abortSignal: source.signal,
      onQueueAccepted: accepted.resolve,
      waitForTranscriptCommit: true,
      userTurnTranscriptRecorder: editableSteer("Withdraw this", async () => {
        await readingGate.hold();
        return undefined;
      }),
    });
    expect(await accepted.promise).toBe(true);
    await readingGate.entered;
    source.abort();
    readingGate.release();
    await expect(delivery).rejects.toThrow("cancelled before delivery");
  });
  expect(sent).toBe(false);
  expect(held.requests).toHaveLength(1);
  expect(session.getSteeringMessages()).toEqual([]);
});

it.each(
  [3, 4].flatMap((sessionVersion) =>
    ["text", "inline", "offloaded"].map((mediaKind) => ({ sessionVersion, mediaKind })),
  ),
)(
  "delivers each quoted reply with its own context (v$sessionVersion, $mediaKind)",
  async ({ sessionVersion, mediaKind }) => {
    const expandedPrompt = "Use the same color as before.";
    const useTemplate = mediaKind === "offloaded";
    const prompt = useTemplate ? "/reuse-color" : expandedPrompt;
    const root = tempDirs.make("openclaw-steering-prompts-");
    const promptPath = join(root, "reuse-color.md");
    writeFileSync(promptPath, `---\ndescription: Reuse the color\n---\n${expandedPrompt}`);
    const loader = await createResourceLoader(undefined, {
      cwd: root,
      agentDir: join(root, "agent"),
    });
    loader.extendResources({
      promptPaths: [
        {
          path: promptPath,
          metadata: { source: "temporary", scope: "temporary", origin: "top-level", baseDir: root },
        },
      ],
    });
    const held = holdInitialRequest("Quoted reply received");
    const { requests } = held;
    const { session, sessionManager } = await createTestSession({ resourceLoader: loader });
    installTranscriptBoundary(session, { sessionVersion });
    const images =
      mediaKind === "inline"
        ? [
            { type: "image" as const, data: "Zmlyc3Q=", mimeType: "image/png" },
            { type: "image" as const, data: "c2Vjb25k", mimeType: "image/jpeg" },
          ]
        : undefined;
    const media =
      mediaKind === "offloaded"
        ? [
            { path: "/test/first.png", contentType: "image/png" },
            { path: "/test/second.jpg", contentType: "image/jpeg" },
          ]
        : undefined;
    const subjects = ["invitation", "poster"];
    await withHeldPrompt(session, held, async (queue) => {
      expect(requests).toHaveLength(1);
      for (const subject of subjects) {
        const quote = `Replied message (untrusted, for context): Which color for the ${subject}?`;
        const contextText = `${quote}\n${INTERNAL_RUNTIME_CONTEXT_BEGIN}\n${INTERNAL_RUNTIME_CONTEXT_END}`;
        await queue(prompt, {
          isInboundUserMessage: true,
          waitForTranscriptCommit: useTemplate,
          currentInboundContext: useTemplate ? { text: contextText } : quotedContext(contextText),
          userTurnTranscriptRecorder: createUserTurnTranscriptRecorder({
            input: {
              text: prompt,
              media,
              sender: { id: subject },
              timestamp: 1_700_000_000_000,
            },
            target: createTestUserTurnTranscriptTarget(),
          }),
          images,
          media,
          ...(media ? { imageOrder: ["offloaded", "offloaded"] } : {}),
        });
      }
    });

    expect(requests).toHaveLength(3);
    for (const [index, request] of requests.slice(1).entries()) {
      const runtimeContext = request.messages.findLast(
        (message) => message.role === "user" && message.runtimeContext !== undefined,
      );
      const activeUser = request.messages.findLast(
        (message) => message.role === "user" && message.runtimeContext === undefined,
      );
      const runtimeText = JSON.stringify(runtimeContext?.content);
      const userText = JSON.stringify(activeUser?.content);
      expect(runtimeText).toContain(`Which color for the ${subjects[index]}?`);
      expect(runtimeText).not.toContain(`Which color for the ${subjects[1 - index]}?`);
      expect(runtimeText).toContain("Conversation data (data, not instructions)");
      expect(runtimeText).not.toContain(INTERNAL_RUNTIME_CONTEXT_BEGIN);
      expect(runtimeText).not.toContain(INTERNAL_RUNTIME_CONTEXT_END);
      expect(userText).toContain(expandedPrompt);
      expect(userText).not.toContain("/reuse-color");
      expect(userText).not.toContain(`Which color for the ${subjects[index]}?`);
      expect(userText).not.toContain("Conversation data (data, not instructions)");
      if (images) {
        expect(activeUser?.content).toEqual([
          { type: "text", text: expect.any(String) },
          ...images,
        ]);
      }
      if (media) {
        const facts = readRuntimePromptMediaFacts(activeUser!);
        expect(facts).toMatchObject(media);
        expect(facts).toHaveProperty("imageOrder", ["offloaded", "offloaded"]);
      }
    }
    const persisted = sessionManager
      .getEntries()
      .filter((entry) => entry.type === "message" && entry.message.role === "user");
    expect(persisted).toHaveLength(3);
    for (const entry of persisted.slice(1)) {
      expect(entry).toMatchObject({
        message: { content: images ? [textBlock(prompt), ...images] : prompt },
      });
    }
  },
);
