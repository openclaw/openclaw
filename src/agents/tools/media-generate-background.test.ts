import assert from "node:assert/strict";
import { createEnteredGate } from "../entered-gate.test-support.js";
vi.mock("../media-generation-activity.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../media-generation-activity.js")>();
  const { observeMediaActivity } =
    await import("../media-generation-activity.observer.test-support.js");
  return { ...observeMediaActivity(actual, taskExecutorMocks) };
});
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../../config/runtime-snapshot.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { resetAgentEventsForTest } from "../../infra/agent-events.js";
import { getAgentRunContext } from "../../infra/agent-run-registry.js";
import type { InputProvenance } from "../../sessions/input-provenance.js";
import { normalizeSessionDeliveryState } from "../../utils/delivery-context.shared.js";
import { resolveGeneratedMediaSessionDeliveryRoute } from "../subagents/announce/subagent-announce-origin.js";
import {
  createMediaCompletionFixture,
  resetMediaBackgroundMocks,
} from "./media-generate-background.test-support.js";
const taskExecutorMocks = vi.hoisted(() => ({
  createOperation: vi.fn(),
  recordProgress: vi.fn(),
  completeOperation: vi.fn(),
  failOperation: vi.fn(),
}));
const { send, reply } = vi.hoisted(() => ({ send: vi.fn(), reply: vi.fn() }));
const sessionMocks = vi.hoisted((): { entry: SessionEntry } => ({
  entry: { sessionId: "media-requester", updatedAt: 1 },
}));
const transcriptMocks = vi.hoisted(() => ({ events: [] as unknown[] }));

// mock-isolation: Tool cases inspect the media handoff without sending to a channel.
vi.mock("./generated-media-delivery.js", () => ({ sendGeneratedMedia: send }));
// mock-isolation: Tool cases inspect the owed result without waking a parent.
vi.mock("../subagents/result.js", () => ({
  deliverOwedResult: reply,
  deliverSubagentResult: vi.fn(),
}));
// mock-isolation: Keep the session database outside this routing fixture.
vi.mock("../../config/sessions/session-transcript-hydration.js", () => ({
  prepareSessionTranscriptHydration: () => ({
    readRecentActiveEvents: async () => transcriptMocks.events,
  }),
}));
// mock-isolation: Keep the session database outside this routing fixture.
vi.mock("../../config/sessions/session-entry-read-runtime.js", () => ({
  readSessionEntryReadOnlyInWorker: async (_scope: unknown, assertCurrent: () => void) => {
    assertCurrent();
    return sessionMocks.entry;
  },
  withSessionEntryReadOnlyInWorker: async (
    _scope: unknown,
    assertCurrent: () => void,
    consume: (read: { ok: true; value: SessionEntry }) => Promise<unknown>,
  ) => {
    assertCurrent();
    return consume({ ok: true, value: sessionMocks.entry });
  },
}));

const {
  imageGenerationTaskLifecycle,
  musicGenerationTaskLifecycle,
  videoGenerationTaskLifecycle,
  runMediaGenerationTask,
  prepareMediaGenerationTask,
} = await import("./media-generate-background.js");

beforeEach(() => {
  resetMediaBackgroundMocks(taskExecutorMocks);
  setRuntimeConfigSnapshot({});
  taskExecutorMocks.createOperation.mockReturnValue({ taskId: "task-123" });
  send.mockReset().mockResolvedValue("sent");
  reply.mockReset().mockResolvedValue(undefined);
  resetAgentEventsForTest();
});
afterEach(() => {
  clearRuntimeConfigSnapshot();
  vi.useRealTimers();
  resetAgentEventsForTest();
  sessionMocks.entry = { sessionId: "media-requester", updatedAt: 1 };
  transcriptMocks.events = [];
});

function expectReplyInstruction(required: string[]) {
  expect(reply).toHaveBeenCalledOnce();
  const text = String(reply.mock.calls[0]?.[0].text);
  const instruction = text.slice(text.lastIndexOf("Action:"));
  for (const part of [...required, "Keep internal task/session details private"]) {
    expect(instruction).toContain(part);
  }
  for (const part of ['message(action="send")', "NO_REPLY", "MEDIA:"]) {
    expect(instruction).not.toContain(part);
  }
}

function completion(kind: "image" | "music" | "video", result: string, mediaUrls?: string[]) {
  return createMediaCompletionFixture({
    runId: `tool:${kind}_generate:abc`,
    taskLabel: `${kind} generation`,
    result,
    mediaUrls,
  });
}

function setDelivery(to: string, accountId: string) {
  sessionMocks.entry.delivery = normalizeSessionDeliveryState({
    context: { channel: "telegram", to, accountId },
  });
}

it.each([
  [undefined, "webchat"],
  [{ kind: "external_user" }, "webchat"],
  [{ kind: "internal_system", sourceTool: "cron" }, "telegram"],
  [{ kind: "inter_session", sourceTool: "sessions_send" }, "telegram"],
] satisfies Array<[InputProvenance | undefined, string]>)(
  "routes a prepared WebChat media task with provenance %j to %s",
  async (inputProvenance, channel) => {
    setDelivery("test-room", "test-bot");
    let backgroundWork: (() => Promise<void>) | undefined;
    const run = vi.fn(async () => ({
      provider: "openai",
      model: "gpt-image-1",
      count: 1,
      wakeResult: "generated",
      mediaUrls: ["/tmp/generated.png"],
      contentText: "generated",
      details: {},
    }));
    const cfg: OpenClawConfig = {
      agents: { defaults: { mediaModels: { image: { primary: "openai/gpt-image-1" } } } },
    };
    setRuntimeConfigSnapshot(cfg, cfg);
    await prepareMediaGenerationTask({
      generationLabel: "image",
      cfg,
      args: { prompt: "synthetic provenance proof" },
      options: { inputProvenance },
      acquire: async () => undefined,
      resolveProviders: () => [],
      prepare: async ({ prompt }) => ({
        kind: "task",
        params: {
          lifecycle: imageGenerationTaskLifecycle,
          sessionKey: "agent:main:main",
          requesterOrigin: {
            channel: "webchat",
            ...(channel === "webchat"
              ? { to: "stale-peer", accountId: "test-bot", threadId: "stale-thread" }
              : {}),
          },
          prompt,
          requestKey: "provenance-proof",
          scheduleBackgroundWork: (work) => {
            backgroundWork = work;
          },
          onFailure: vi.fn(),
          run,
        },
      }),
    });
    assert(backgroundWork);
    setDelivery("changed-room", "changed-bot");
    await backgroundWork();
    expect(run).toHaveBeenCalledOnce();
    expect(send).toHaveBeenCalledOnce();
    expect(
      resolveGeneratedMediaSessionDeliveryRoute({
        requesterSessionOrigin: send.mock.calls[0]?.[0].origin,
        sessionKey: "agent:main:main",
      }).route,
    ).toEqual({
      channel,
      chatType: "direct",
      ...(channel === "webchat"
        ? { to: "agent:main:main" }
        : { to: "test-room", accountId: "test-bot" }),
    });
  },
);

it("wakes the original conversation with generated attachments and visible-reply guidance", async () => {
  const attachments = (
    [
      ["audio", "audio/mpeg", "night-drive.mp3"],
      ["image", "image/png", "night-drive-cover.png"],
    ] as const
  ).map(([type, mimeType, name]) => ({ type, mimeType, name, path: `/tmp/generated-${name}` }));
  const path = "/tmp/generated-preview.png";
  const completed = completion("music", `Generated a track and cover art.\nMEDIA:${path}`, [path]);
  await musicGenerationTaskLifecycle.wakeTaskCompletion({
    ...completed,
    attachments,
  });
  expect(send.mock.lastCall?.[0]).toMatchObject({
    requester: { sessionKey: completed.handle.requesterSessionKey },
    origin: { channel: "discord", to: "channel:1" },
    files: { [path]: {}, ...Object.fromEntries(attachments.map((file) => [file.path, file])) },
  });
  expect(reply.mock.lastCall?.[0]).toMatchObject({
    to: { sessionKey: completed.handle.requesterSessionKey },
    text: expect.stringContaining(`MEDIA:${path}`),
    originFacts: {
      subagent: { deliveryContext: { channel: "discord", to: "channel:1" }, media: [] },
    },
  });
  expect(send.mock.invocationCallOrder[0]).toBeLessThan(reply.mock.invocationCallOrder[0]!);
  expectReplyInstruction([
    "do not send them again",
    "Check the result against what the user asked for",
    "generate again with adjusted parameters",
    "current visible-reply contract",
    ...attachments.map((file) => file.path),
  ]);
  musicGenerationTaskLifecycle.completeTaskRun({ handle: completed.handle, count: 1 });
  await expect(musicGenerationTaskLifecycle.wakeTaskCompletion(completed)).resolves.toEqual({
    status: "permanent_failure",
  });
  expect(send).toHaveBeenCalledOnce();
  expect(reply).toHaveBeenCalledOnce();
});
it("settles without a second send when the message tool already delivered the media", async () => {
  const path = "/tmp/generated-sent.png";
  transcriptMocks.events = [
    {
      type: "message",
      message: {
        role: "assistant",
        openclawDelivery: { mediaUrls: [`file://${path}`] },
        openclawDeliveryMirror: { kind: "message-tool-source-reply", final: true },
      },
    },
  ];
  await expect(
    imageGenerationTaskLifecycle.wakeTaskCompletion(
      completion("image", `Generated an image.\nMEDIA:${path}`, [path]),
    ),
  ).resolves.toEqual({ status: "delivered" });
  expect(send).not.toHaveBeenCalled();
  expect(reply).not.toHaveBeenCalled();
});
it("announces only the remaining files when the message tool sent part of a batch", async () => {
  const sent = "/tmp/track.mp3";
  const cover = { type: "image", mimeType: "image/png", path: "/tmp/cover.png" } as const;
  transcriptMocks.events = [
    {
      type: "message",
      message: {
        role: "assistant",
        openclawDelivery: { mediaUrls: [`file://${sent}`] },
        openclawDeliveryMirror: { kind: "message-tool-source-reply", final: true },
      },
    },
  ];
  await musicGenerationTaskLifecycle.wakeTaskCompletion({
    ...completion("music", "Generated a track and cover art.", [sent, cover.path]),
    attachments: [{ type: "audio", mimeType: "audio/mpeg", path: sent }, cover],
  });
  expect(send.mock.lastCall?.[0].files).toEqual({ [cover.path]: cover });
});
it("still wakes the requester after a nonfinal message-tool media send", async () => {
  const path = "/tmp/generated-preview-sent.png";
  transcriptMocks.events = [
    {
      type: "message",
      message: {
        role: "assistant",
        openclawDelivery: { mediaUrls: [path] },
        openclawDeliveryMirror: { kind: "message-tool-source-reply", final: false },
      },
    },
  ];
  await imageGenerationTaskLifecycle.wakeTaskCompletion(
    completion("image", `Generated an image.\nMEDIA:${path}`, [path]),
  );
  expect(send).toHaveBeenCalledOnce();
  expect(reply).toHaveBeenCalledOnce();
});
it("admits the exact successful image outputs, not paths from completion text or media URLs", async () => {
  const unrelatedPath = "/tmp/unrelated-completion-image.png";
  await imageGenerationTaskLifecycle.wakeTaskCompletion({
    ...completion("image", `Generated an image. Inspect ${unrelatedPath}`, [unrelatedPath]),
    attachments: [
      { type: "image", mimeType: "image/png", path: "/tmp/lobster.png", name: "a.png" },
    ],
  });
  expect(reply.mock.lastCall?.[0].originFacts.subagent.media).toEqual([
    { path: "/tmp/lobster.png", contentType: "image/png", fileName: "a.png", kind: "image" },
  ]);
});

it("keeps the detached video tool run context registered until terminal status", async () => {
  const handle = await videoGenerationTaskLifecycle.createTaskRun({
    sessionKey: "agent:main:discord:channel:123",
    prompt: "friendly lobster surfing",
    providerId: "fal",
  });
  assert(handle, "expected video generation task handle");
  expect(handle.runId).toMatch(/^tool:video_generate:/);
  expect(getAgentRunContext(handle.runId)?.sessionKey).toBe("agent:main:discord:channel:123");
  const beforeProgress = Date.now();
  videoGenerationTaskLifecycle.recordTaskProgress({
    handle,
    progressSummary: "Generating video",
  });
  expect(getAgentRunContext(handle.runId)?.lastActiveAt).toBeGreaterThanOrEqual(beforeProgress);
  videoGenerationTaskLifecycle.failTaskRun({
    handle,
  });
  expect(getAgentRunContext(handle.runId)).toBeUndefined();
});

it("keeps active video generation failure wakes agent-mediated", async () => {
  await videoGenerationTaskLifecycle.wakeTaskCompletion({
    ...completion("video", "All video generation models failed."),
    status: "error",
    statusLabel: "failed",
  });
  expect(send).not.toHaveBeenCalled();
  expectReplyInstruction([
    "retry with adjusted parameters",
    "tell the user briefly what failed",
    "do not copy the internal event text verbatim",
  ]);
});
it.each(["admission", "generation"] as const)(
  "awaits cleanup and retains both errors after %s fails",
  async (phase) => {
    const error = new Error(phase);
    const cleanupError = new Error("cleanup failed");
    const cleanupGate = createEnteredGate();
    const release = vi.fn(async () => {
      await cleanupGate.hold();
      throw cleanupError;
    });
    const lifecycle = {
      createTaskRun: vi.fn(async () => {
        if (phase === "admission") {
          throw error;
        }
        return null;
      }),
      recordTaskProgress: vi.fn(),
      completeTaskRun: vi.fn(),
      failTaskRun: vi.fn(),
      wakeTaskCompletion: vi.fn(async () => ({ status: "delivered" as const })),
    };
    const run = vi.fn(async () => {
      throw error;
    });
    const scheduleBackgroundWork = vi.fn();
    const observed = vi.fn();
    const outcome = runMediaGenerationTask({
      lifecycle,
      generationLabel: "image",
      prompt: "synthetic cleanup proof",
      requestKey: "cleanup-proof",
      scheduleBackgroundWork,
      onFailure: vi.fn(),
      resources: {
        run: async <T>(work: () => T | Promise<T>) => await work(),
        release,
      },
      run,
    }).catch(observed);
    await cleanupGate.entered;
    expect(observed).not.toHaveBeenCalled();
    expect(lifecycle.failTaskRun).not.toHaveBeenCalled();
    cleanupGate.release();
    await outcome;
    expect(release).toHaveBeenCalledOnce();
    expect(observed).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        message: `Media ${phase} and cleanup failed`,
        errors: [error, cleanupError],
        cause: error,
      }),
    );
    expect(run).toHaveBeenCalledTimes(phase === "generation" ? 1 : 0);
    expect(lifecycle.failTaskRun).toHaveBeenCalledTimes(phase === "generation" ? 1 : 0);
    expect(lifecycle.completeTaskRun).not.toHaveBeenCalled();
    expect(scheduleBackgroundWork).not.toHaveBeenCalled();
  },
);
