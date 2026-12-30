import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { afterEach, expect, it, vi } from "vitest";
import { setRuntimeConfigSnapshot } from "../../config/runtime-snapshot.js";
import {
  appendTranscriptMessage,
  deleteSessionEntryLifecycle,
  loadTranscriptEvents,
  replaceSessionEntry,
  resetSessionEntryLifecycle,
} from "../../config/sessions/session-accessor.js";
import { memorySessionActorOwners } from "../../config/sessions/session-actor-memory-owner.js";
import * as entryReader from "../../config/sessions/session-entry-read-runtime.js";
import * as transcript from "../../config/sessions/transcript.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import {
  listManagedImageRecordEntries,
  MANAGED_OUTGOING_ORIGINALS_SUBDIR,
} from "../../gateway/managed-image-record-store.js";
import { readSessionHistorySnapshotAsync } from "../../gateway/session-history-state.js";
import { rotateAgentEventLifecycleGeneration } from "../../infra/agent-events.js";
import * as sessionDelivery from "../../infra/session-delivery-queue-storage.js";
import * as admission from "../../infra/sqlite-worker-operation-admission.js";
import { sqliteWorkerOwnerProbe as probe } from "../../infra/sqlite-worker-owner-probe.test-support.js";
import { createEmptyPluginMetadataSnapshot } from "../../plugins/plugin-metadata-empty.test-support.js";
import { resolveIncognitoOpenClawAgentSqlitePath } from "../../state/openclaw-agent-db.paths.js";
import { observeMainThreadSql } from "../../test-utils/main-thread-sql-spies.test-support.js";
import {
  type OpenClawTestState,
  withOpenClawTestState,
} from "../../test-utils/openclaw-test-state.js";
import { cleanupSessionStateForTest } from "../../test-utils/session-state-cleanup.js";
import { createEmptyPreparedModelRuntimeFixture } from "../embedded-agent-runner/model.fixture.test-support.js";
import { createEmptyAgentDiscoveryStores } from "../embedded-agent-runner/model.js";
import { createEnteredGate } from "../entered-gate.test-support.js";
import {
  hasPendingGeneratedMediaTaskForSessionKey as hasPending,
  listMediaGenerationOperations,
} from "../media-generation-activity.js";
import { resetGeneratedMediaTaskActivityForTests } from "../media-generation-activity.test-support.js";
import { findDuplicateGuardImageGenerationTaskForSession as findDuplicate } from "../media-generation-task-status.js";
import * as announceDelivery from "../subagents/announce/subagent-announce-delivery.js";
import { createHostSandboxFsBridge } from "../test-helpers/host-sandbox-fs-bridge.js";
import { withGatewayToolCallerIdentity } from "./gateway-caller-context.js";
import { createImageGenerateTool } from "./image-generate-tool.js";
import {
  createMediaGenerationTaskLifecycle,
  scheduleMediaGenerationTaskCompletion,
  type MediaGenerationExecutionResult,
} from "./media-generate-background-shared.js";
import {
  imageGenerationTaskLifecycle,
  runMediaGenerationTask,
} from "./media-generate-background.js";
import { buildMediaGenerateToolExecutionResult as buildResult } from "./media-generate-result-shared.js";
import { createMusicGenerateTool } from "./music-generate-tool.js";
import { createVideoGenerateTool } from "./video-generate-tool.js";

const sessionKey = "agent:main:media";
const sessionId = "original";
const generated = { provider: "synthetic", model: "fixture", count: 1, wakeResult: "generated" };

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  resetGeneratedMediaTaskActivityForTests();
});

async function configure(state: OpenClawTestState, config: OpenClawConfig) {
  await state.writeConfig(config);
  setRuntimeConfigSnapshot(config);
}

async function requester(
  state: OpenClawTestState,
  key = sessionKey,
  id = sessionId,
  revision: string | null = "original",
) {
  const scope = {
    agentId: "main",
    sessionKey: key,
    storePath: state.statePath("agents", "main", "sessions", "sessions.json"),
  };
  const entry = { sessionId: id, lifecycleRevision: revision ?? undefined, updatedAt: 1 };
  const config: OpenClawConfig = {
    agents: { ownership: "explicit", entries: { main: { workspace: state.workspaceDir } } },
  };
  await configure(state, config);
  await replaceSessionEntry(scope, entry);
  return { scope, entry, config };
}

function scheduleCompletion(
  params: Pick<
    Parameters<typeof scheduleMediaGenerationTaskCompletion>[0],
    "lifecycle" | "handle" | "run"
  >,
) {
  const scheduled: Array<() => Promise<void>> = [];
  const onWakeFailure = vi.fn();
  scheduleMediaGenerationTaskCompletion({
    ...params,
    scheduleBackgroundWork: (work) => scheduled.push(work),
    progressSummary: "Generating image",
    toolName: "image_generate",
    onWakeFailure,
  });
  expect(scheduled).toHaveLength(1);
  return Object.assign(scheduled[0]!, { onWakeFailure });
}

function deleteRequester(scope: Awaited<ReturnType<typeof requester>>["scope"]) {
  return deleteSessionEntryLifecycle({
    ...scope,
    archiveTranscript: false,
    target: { canonicalKey: scope.sessionKey, storeKeys: [scope.sessionKey] },
  });
}

function successfulDelivery() {
  return vi.spyOn(announceDelivery, "deliverSubagentAnnouncement").mockResolvedValue({
    delivered: true,
    path: "direct",
  });
}

function runTask(
  params: Pick<
    Parameters<typeof runMediaGenerationTask>[0],
    "run" | "scheduleBackgroundWork" | "resources"
  >,
) {
  return runMediaGenerationTask({
    lifecycle: imageGenerationTaskLifecycle,
    sessionKey,
    generationLabel: "image",
    requesterAgentId: "main",
    prompt: "synthetic lighthouse",
    requestKey: "synthetic-request",
    onFailure: vi.fn(),
    ...params,
  });
}

it.each(["nothing", "the first image"] as const)(
  "shows undelivered generated images in chat history after %s was sent",
  async (sent) => {
    await withOpenClawTestState({ prefix: "media-retention-display-" }, async (state) => {
      const { scope, entry } = await requester(state);
      vi.spyOn(announceDelivery, "deliverSubagentAnnouncement").mockRejectedValue(
        new Error("synthetic provider rate limit"),
      );
      const png = Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l1sAAAAASUVORK5CYII=",
        "base64",
      );
      const paths = ["first.png", "second.png"].map((name) => state.statePath("media", name));
      await fs.mkdir(state.statePath("media"), { recursive: true });
      await Promise.all(paths.map((file) => fs.writeFile(file, png)));
      if (sent === "the first image") {
        await appendTranscriptMessage(
          { ...scope, sessionId },
          {
            eventId: "sent-first",
            message: {
              role: "assistant",
              content: [{ type: "text", text: "Sent the first image." }],
              openclawDelivery: { mediaUrls: [paths[0]!] },
              openclawDeliveryMirror: { kind: "message-tool-source-reply", final: true },
            },
          },
        );
      }
      const handle = await imageGenerationTaskLifecycle.createTaskRun({
        sessionKey,
        requesterAgentId: "main",
        prompt: "two synthetic lighthouses",
        requesterOrigin: { channel: "webchat" },
      });
      assert(handle);
      await scheduleCompletion({
        lifecycle: imageGenerationTaskLifecycle,
        handle,
        run: async () => ({
          ...generated,
          count: 2,
          attachments: paths.map((file) => ({
            type: "image" as const,
            path: file,
            mimeType: "image/png",
          })),
          savedMediaPaths: paths,
        }),
      })();

      const { history } = await readSessionHistorySnapshotAsync({
        target: { ...scope, sessionId, sessionEntry: entry },
      });
      const retained = history.messages.find((message) =>
        JSON.stringify(message).includes("saved media is retained"),
      );
      assert(isRecord(retained) && Array.isArray(retained.content));
      const images = retained.content.filter((block) => isRecord(block) && block.type === "image");
      expect(images.map((block) => (isRecord(block) ? block.alt : undefined))).toEqual(
        sent === "nothing" ? ["first.png", "second.png"] : ["second.png"],
      );
      for (const block of images) {
        expect(block).toMatchObject({
          url: expect.stringMatching(/^\/api\/chat\/media\/outgoing\//),
        });
      }
      expect(JSON.stringify(retained)).not.toContain(state.stateDir);
    });
  },
);

it.each(["image", "audio", "video"] as const)(
  "shows only the saved %s files in chat history",
  async (type) => {
    await withOpenClawTestState({ prefix: "media-retention-saved-" }, async (state) => {
      const { scope, entry } = await requester(state);
      vi.spyOn(announceDelivery, "deliverSubagentAnnouncement").mockRejectedValue(
        new Error("synthetic provider rate limit"),
      );
      const extension = { image: "png", audio: "mp3", video: "mp4" }[type];
      const mimeType = { image: "image/png", audio: "audio/mpeg", video: "video/mp4" }[type];
      const [saved, linked, unsaved] = ["saved", "linked", "unsaved"].map((name) =>
        state.statePath("media", `${name}.${extension}`),
      ) as [string, string, string];
      await fs.mkdir(state.statePath("media"), { recursive: true });
      const bytes =
        type === "image"
          ? Buffer.from(
              "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l1sAAAAASUVORK5CYII=",
              "base64",
            )
          : Buffer.from("synthetic media");
      await Promise.all([saved, linked, unsaved].map((file) => fs.writeFile(file, bytes)));
      const retain = async (
        attachments: NonNullable<MediaGenerationExecutionResult["attachments"]>,
        savedMediaPaths: string[],
      ) => {
        const handle = await imageGenerationTaskLifecycle.createTaskRun({
          sessionKey,
          requesterAgentId: "main",
          prompt: "synthetic lighthouse",
          requesterOrigin: { channel: "webchat" },
        });
        assert(handle);
        await scheduleCompletion({
          lifecycle: imageGenerationTaskLifecycle,
          handle,
          run: async () => ({
            ...generated,
            count: attachments.length,
            attachments,
            savedMediaPaths,
          }),
        })();
        const { history } = await readSessionHistorySnapshotAsync({
          target: { ...scope, sessionId, sessionEntry: entry },
        });
        const message = history.messages.at(-1);
        assert(isRecord(message) && Array.isArray(message.content));
        return message.content.filter(isRecord);
      };

      const mixed = await retain(
        [
          { type, path: saved, mimeType },
          { type, url: linked, mimeType },
          { type, path: unsaved, mimeType },
        ],
        [saved],
      );
      const shown = mixed.filter((block) => block.type !== "text");
      expect(shown).toEqual([
        expect.objectContaining({
          type,
          url: expect.stringMatching(/^\/api\/chat\/media\/outgoing\//),
          [type === "image" ? "alt" : "fileName"]: `saved.${extension}`,
        }),
      ]);

      const linkedOnly = await retain([{ type, url: linked, mimeType }], []);
      expect(linkedOnly.map((block) => block.type)).toEqual(["text"]);
      expect(JSON.stringify(linkedOnly)).toContain(`linked.${extension}`);
    });
  },
);

it("asks for a smaller version when a saved image is too large to attach", async () => {
  await withOpenClawTestState({ prefix: "media-retention-large-" }, async (state) => {
    const { scope, entry } = await requester(state);
    vi.spyOn(announceDelivery, "deliverSubagentAnnouncement").mockRejectedValue(
      new Error("synthetic provider rate limit"),
    );
    const png = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l1sAAAAASUVORK5CYII=",
      "base64",
    );
    const [small, large] = ["small.png", "large.png"].map((name) =>
      state.statePath("media", name),
    ) as [string, string];
    await fs.mkdir(state.statePath("media"), { recursive: true });
    await fs.writeFile(small, png);
    await fs.writeFile(large, Buffer.concat([png, Buffer.alloc(13 * 1024 * 1024)]));
    const handle = await imageGenerationTaskLifecycle.createTaskRun({
      sessionKey,
      requesterAgentId: "main",
      prompt: "two synthetic lighthouses",
      requesterOrigin: { channel: "webchat" },
    });
    assert(handle);
    await scheduleCompletion({
      lifecycle: imageGenerationTaskLifecycle,
      handle,
      run: async () => ({
        ...generated,
        count: 2,
        attachments: [small, large].map((file) => ({
          type: "image" as const,
          path: file,
          mimeType: "image/png",
        })),
        savedMediaPaths: [small, large],
      }),
    })();

    const { history } = await readSessionHistorySnapshotAsync({
      target: { ...scope, sessionId, sessionEntry: entry },
    });
    const message = history.messages.at(-1);
    assert(isRecord(message));
    expect(message.content).toEqual([
      { type: "text", text: expect.stringContaining("smaller version") },
      expect.objectContaining({ type: "image", alt: "small.png" }),
      {
        type: "attachment_error",
        attachment: expect.objectContaining({ code: "file-too-large", label: "large.png" }),
      },
    ]);
  });
});

it("keeps undelivered media from an incognito chat out of durable storage", async () => {
  await withOpenClawTestState({ prefix: "media-retention-incognito-" }, async (state) => {
    const { scope } = await requester(state);
    const key = "agent:main:dashboard:incognito-media";
    const database = {
      agentId: "main",
      path: resolveIncognitoOpenClawAgentSqlitePath({ agentId: "main", env: process.env }),
    };
    const owner = memorySessionActorOwners.get(database);
    const actor = await owner.acquire(
      { database: owner.identity, sessionKey: key },
      { assertCurrent() {}, assertReadable() {} },
    );
    assert(actor.storage);
    try {
      const entry = {
        sessionId: "incognito-media",
        updatedAt: Date.now(),
        incognito: true as const,
      };
      await actor.storage.mutate(
        { type: "session.entry.create", input: { entry } },
        { assertCurrent() {}, authorize() {} },
      );
      vi.spyOn(announceDelivery, "deliverSubagentAnnouncement").mockRejectedValue(
        new Error("synthetic provider rate limit"),
      );
      const saved = state.statePath("media", "private.png");
      const originals = state.statePath("media", MANAGED_OUTGOING_ORIGINALS_SUBDIR);
      await fs.mkdir(originals, { recursive: true });
      await fs.writeFile(
        saved,
        Buffer.from(
          "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l1sAAAAASUVORK5CYII=",
          "base64",
        ),
      );
      const handle = await imageGenerationTaskLifecycle.createTaskRun({
        sessionKey: key,
        requesterAgentId: "main",
        prompt: "private synthetic lighthouse",
        requesterOrigin: { channel: "webchat" },
      });
      assert(handle?.requesterTranscript);
      await scheduleCompletion({
        lifecycle: imageGenerationTaskLifecycle,
        handle,
        run: async () => ({
          ...generated,
          attachments: [{ type: "image" as const, path: saved, mimeType: "image/png" }],
          savedMediaPaths: [saved],
        }),
      })();

      const { history } = await readSessionHistorySnapshotAsync({
        target: { ...scope, sessionKey: key, sessionId: entry.sessionId, sessionEntry: entry },
      });
      const message = history.messages.at(-1);
      assert(isRecord(message) && Array.isArray(message.content));
      expect(message.content.filter(isRecord).map((block) => block.type)).toEqual(["text"]);
      expect(JSON.stringify(message)).toContain("private.png");
      expect(await listManagedImageRecordEntries({})).toEqual([]);
      expect(await fs.readdir(originals)).toEqual([]);
    } finally {
      await actor.release();
      memorySessionActorOwners.closeDatabase(database);
    }
  });
});

it.each(["image", "music", "video"] as const)(
  "keeps the saved %s file in chat history when delivery fails",
  async (kind) => {
    await withOpenClawTestState({ prefix: "media-retention-tool-" }, async (state) => {
      const { scope, entry, config } = await requester(state);
      const cfg: OpenClawConfig = {
        ...config,
        agents: {
          ...config.agents,
          defaults: { mediaModels: { [kind]: { primary: "synthetic/fixture" } } },
        },
      };
      await configure(state, cfg);
      vi.spyOn(announceDelivery, "deliverSubagentAnnouncement").mockRejectedValue(
        new Error("synthetic provider rate limit"),
      );
      const provider = {
        id: "synthetic",
        defaultModel: "fixture",
        models: ["fixture"],
        isConfigured: () => true,
        capabilities: { generate: {}, edit: { enabled: false } },
      };
      const png = Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l1sAAAAASUVORK5CYII=",
        "base64",
      );
      const mp4 = Buffer.from("000000186674797069736f6d0000020069736f6d6d703431", "hex");
      const providers = {
        mediaUnderstandingProviders: [],
        imageGenerationProviders: [
          {
            ...provider,
            generateImage: async () => ({
              images: [{ buffer: png, mimeType: "image/png", fileName: "saved.png" }],
            }),
          },
        ],
        musicGenerationProviders: [
          {
            ...provider,
            generateMusic: async () => ({
              tracks: [
                { buffer: Buffer.from("ID3"), mimeType: "audio/mpeg", fileName: "saved.mp3" },
              ],
            }),
          },
        ],
        videoGenerationProviders: [
          {
            ...provider,
            generateVideo: async () => ({
              videos: [
                { buffer: mp4, mimeType: "video/mp4", fileName: "saved.mp4" },
                {
                  url: "https://example.invalid/linked.mp4",
                  mimeType: "video/mp4",
                  fileName: "linked.mp4",
                },
              ],
            }),
          },
        ],
      };
      const append = transcript.appendAssistantMessageToSessionTranscript;
      const retained = new Promise<void>((resolve, reject) => {
        vi.spyOn(transcript, "appendAssistantMessageToSessionTranscript").mockImplementation(
          async (params) => {
            const result = append(params);
            result.then(() => resolve(), reject);
            return await result;
          },
        );
      });
      const createTool = {
        image: createImageGenerateTool,
        music: createMusicGenerateTool,
        video: createVideoGenerateTool,
      }[kind];
      const tool = createTool({
        config: cfg,
        agentDir: state.agentDir(),
        workspaceDir: state.workspaceDir,
        agentSessionKey: sessionKey,
        requesterAgentId: "main",
        requesterOrigin: { channel: "webchat" },
        preparedModelRuntime: {
          ...createEmptyPreparedModelRuntimeFixture({
            agentDir: state.agentDir(),
            config: cfg,
            metadataSnapshot: createEmptyPluginMetadataSnapshot(),
            createStores: createEmptyAgentDiscoveryStores,
          }),
          mediaCapabilityProviders: providers,
        },
      });
      assert(tool);
      await tool.execute("call", { prompt: "synthetic lighthouse" });
      await retained;

      const { history } = await readSessionHistorySnapshotAsync({
        target: { ...scope, sessionId, sessionEntry: entry },
      });
      const message = history.messages.at(-1);
      assert(isRecord(message) && Array.isArray(message.content));
      const shown = message.content.filter((block) => isRecord(block) && block.type !== "text");
      expect(shown).toEqual([
        expect.objectContaining({
          type: kind === "music" ? "audio" : kind,
          url: expect.stringMatching(/^\/api\/chat\/media\/outgoing\//),
          [kind === "image" ? "alt" : "fileName"]: expect.stringContaining("saved"),
        }),
      ]);
    });
  },
);

it.each([
  "current",
  "replaced",
  "rotated",
  "deleted",
  "retired-during-append",
  "retired-at-commit",
] as const)("retains references in the live requester: %s", async (requesterState) => {
  await withOpenClawTestState({ prefix: "media-retention-" }, async (state) => {
    const { scope } = await requester(state);
    vi.useFakeTimers({ toFake: ["Date"] });
    const realPerformanceNow = performance.now.bind(performance);
    let performanceClockSkewMs = 0;
    const enqueue = vi
      .spyOn(sessionDelivery, "enqueueClaimedSessionDelivery")
      .mockImplementation(async () => {
        performanceClockSkewMs += 120_001;
        throw new Error("synthetic queue admission refused");
      });
    const append = transcript.appendAssistantMessageToSessionTranscript;
    const appendSpy = vi.spyOn(transcript, "appendAssistantMessageToSessionTranscript");
    let retaining = false;
    let revokedAtCommit = false;
    if (requesterState === "retired-at-commit") {
      appendSpy.mockImplementationOnce(async (params) => {
        retaining = true;
        try {
          return await append(params);
        } finally {
          retaining = false;
        }
      });
      probe.admission(admission, (request, grant, callback) => {
        if (retaining && request.stage === "commit") {
          revokedAtCommit = true;
          rotateAgentEventLifecycleGeneration();
        }
        callback(request, grant);
      });
    }
    if (requesterState === "retired-during-append") {
      appendSpy.mockImplementationOnce(async (params) => {
        await Promise.resolve();
        rotateAgentEventLifecycleGeneration();
        return append(params);
      });
    }
    const lifecycle = createMediaGenerationTaskLifecycle("image");
    if (requesterState === "current") {
      await cleanupSessionStateForTest({ stateDir: state.stateDir });
    }
    vi.spyOn(performance, "now").mockImplementation(
      () => realPerformanceNow() + performanceClockSkewMs,
    );
    const creationSql = requesterState === "current" ? observeMainThreadSql() : undefined;
    let handle;
    try {
      handle = await lifecycle.createTaskRun({
        sessionKey,
        requesterAgentId: "main",
        prompt: "a synthetic lighthouse",
        requesterOrigin: { channel: "webchat" },
      });
      creationSql?.expectIdle();
    } finally {
      creationSql?.restore();
    }
    assert(handle);
    const mediaPath = state.statePath("media", "synthetic-lighthouse.png");
    const complete = scheduleCompletion({
      lifecycle,
      handle,
      run: async () => {
        if (requesterState === "replaced" || requesterState === "rotated") {
          await replaceSessionEntry(scope, {
            sessionId: requesterState === "replaced" ? "replacement-requester" : sessionId,
            lifecycleRevision: "replacement-lifecycle",
            updatedAt: Date.now(),
          });
        } else if (requesterState === "deleted") {
          await deleteRequester(scope);
        }
        return {
          ...generated,
          attachments: [{ type: "image" as const, path: mediaPath, mimeType: "image/png" }],
        };
      },
    });
    await complete();
    expect(hasPending(sessionKey, "main")).toBe(false);
    const admitsDelivery = requesterState === "current" || requesterState.startsWith("retired-");
    expect(enqueue).toHaveBeenCalledTimes(admitsDelivery ? 1 : 0);
    expect(appendSpy).toHaveBeenCalledOnce();
    if (requesterState === "retired-at-commit") {
      expect(revokedAtCommit).toBe(true);
    }
    if (requesterState === "current") {
      expect(complete.onWakeFailure.mock.calls.map(([message]) => message)).not.toContain(
        "image_generate blocked completion retention failed",
      );
      await complete();
    }
    vi.restoreAllMocks();
    resetGeneratedMediaTaskActivityForTests();
    await cleanupSessionStateForTest({ stateDir: state.stateDir });
    const events = await loadTranscriptEvents({ ...scope, sessionId });
    if (requesterState === "current") {
      const messages = events.filter((event) => isRecord(event) && event.type === "message");
      expect(messages).toHaveLength(1);
      expect(JSON.stringify(messages)).toContain(mediaPath);
      expect(JSON.stringify(messages)).toContain("delivery");
    } else {
      expect(events).toEqual([]);
      if (requesterState === "replaced") {
        expect(
          await loadTranscriptEvents({ ...scope, sessionId: "replacement-requester" }),
        ).toEqual([]);
      }
    }
  });
});
it("preserves peer ownership through the durable transcript", async () => {
  await withOpenClawTestState({ prefix: "media-shared-main-" }, async (state) => {
    const runKey = "agent:main:main";
    const firstKey = "agent:main:discord:default:direct:peer-a";
    const secondKey = "agent:main:discord:default:direct:peer-b";
    await requester(state, runKey, sessionId);
    const prompt = "a synthetic lighthouse";
    const firstOrigin = { channel: "discord", accountId: "default", to: "user:peer-a" };
    const lifecycle = imageGenerationTaskLifecycle;
    const create = (key: string, requesterOrigin = firstOrigin) =>
      lifecycle.createTaskRun({
        sessionKey: key,
        requesterRunSessionKey: runKey,
        requesterAgentId: "main",
        requesterOrigin,
        prompt,
      });
    const duplicate = (key: string) => findDuplicate(key, { prompt, agentId: "main" });
    const first = await create(firstKey);
    expect(first).toMatchObject({
      detach: true,
      requesterSessionKey: firstKey,
      requesterOrigin: firstOrigin,
      requesterTranscript: {
        sessionKey: runKey,
        sessionId,
        lifecycleRevision: "original",
      },
    });
    expect(await duplicate(firstKey)).toMatchObject({
      taskId: first?.taskId,
      requesterSessionKey: firstKey,
    });
    expect(await duplicate(secondKey)).toBeUndefined();
    const second = await create(secondKey, { ...firstOrigin, to: "user:peer-b" });
    expect(second).toMatchObject({ detach: true, requesterSessionKey: secondKey });
    expect(second?.taskId).not.toBe(first?.taskId);
    for (const [key, handle] of [
      [firstKey, first],
      [secondKey, second],
    ] as const) {
      expect(await duplicate(key)).toMatchObject({
        taskId: handle?.taskId,
        requesterSessionKey: key,
      });
    }
    const deliver = successfulDelivery();
    await expect(
      lifecycle.wakeTaskCompletion({
        handle: first,
        status: "ok",
        statusLabel: "completed successfully",
        result: "generated",
      }),
    ).resolves.toEqual({ status: "delivered" });
    expect(deliver.mock.lastCall?.[0]).toMatchObject({
      requesterSessionKey: firstKey,
      targetRequesterSessionKey: runKey,
      preparedRequester: { binding: { sessionKey: runKey, sessionId } },
      requesterSessionOrigin: firstOrigin,
      completionDirectOrigin: firstOrigin,
      directOrigin: firstOrigin,
    });
  });
});

it("tracks a missing requester inline", async () => {
  await withOpenClawTestState({ prefix: "media-missing-requester-" }, async (state) => {
    const cfg: OpenClawConfig = { agents: { ownership: "explicit", entries: { main: {} } } };
    await configure(state, cfg);
    const schedule = vi.fn();
    const run = vi.fn(async (handle) => {
      expect(handle).toMatchObject({ detach: false, requesterTranscript: undefined });
      expect(hasPending(sessionKey, "main")).toBe(true);
      return { ...generated, contentText: "inline result", details: { generated: true } };
    });
    const result = await runTask({ scheduleBackgroundWork: schedule, run });
    expect(run).toHaveBeenCalledOnce();
    expect(schedule).not.toHaveBeenCalled();
    expect(result).toMatchObject({ content: [{ type: "text", text: "inline result" }] });
    expect(hasPending(sessionKey, "main")).toBe(false);
    expect(listMediaGenerationOperations(sessionKey, "main")).toEqual([
      expect.objectContaining({ status: "succeeded" }),
    ]);
  });
});

it.each(["cancellation", "generation"] as const)(
  "refuses provider work after lookup %s revocation",
  async (revocation) => {
    await withOpenClawTestState({ prefix: "media-admission-" }, async (state) => {
      await requester(state, sessionKey, sessionId, null);
      const lookup = createEnteredGate();
      const read = entryReader.withSessionEntryReadOnlyInWorker;
      vi.spyOn(entryReader, "readSessionEntryReadOnlyInWorker").mockImplementation(
        (scope, assertCurrent = () => {}) =>
          read(scope, assertCurrent, async (result) => {
            await lookup.wait();
            if (!result.ok) {
              throw result.error;
            }
            return result.value;
          }),
      );
      const controller = new AbortController();
      const revoke = () => {
        if (revocation === "cancellation") {
          controller.abort(new Error("request cancelled"));
        } else {
          rotateAgentEventLifecycleGeneration();
        }
      };
      const run = vi.fn();
      const schedule = vi.fn();
      const release = vi.fn(async () => {});
      const pending = withGatewayToolCallerIdentity(
        {
          agentId: "main",
          sessionKey,
          operationalRunInstance: { runId: "run", instanceId: "instance" },
          receiptAuthority: () => true,
          approvalSignals: [controller.signal],
        },
        () =>
          runTask({
            scheduleBackgroundWork: schedule,
            resources: { run: async (work) => work(), release },
            run,
          }),
      ).catch((error: unknown) => error);
      await lookup.entered;
      revoke();
      lookup.release();
      expect(await pending).toBeInstanceOf(Error);
      expect(run).not.toHaveBeenCalled();
      expect(schedule).not.toHaveBeenCalled();
      expect(release).toHaveBeenCalledOnce();
      expect(listMediaGenerationOperations(sessionKey, "main")).toEqual([]);
      expect(hasPending(sessionKey, "main")).toBe(false);
    });
  },
);
it.each([
  ["current", 3, 2],
  ["reset-before-staging", 0, undefined],
  ["recreate-before-staging", 0, undefined],
  ["reset-during-acquisition", 0, undefined],
  ["reset-after-gitignore", 1, undefined],
  ["reset-after-first-output", 2, 1],
] as const)(
  "binds detached staging to the admitted session: %s",
  async (transition, writes, staged) => {
    await withOpenClawTestState({ prefix: "media-staging-" }, async (state) => {
      const workspace = state.workspaceDir;
      await fs.mkdir(workspace, { recursive: true });
      const outputBytes = Buffer.from("synthetic generated media");
      const attachments = ["image.png", "second.png"].map((name) => ({
        type: "image" as const,
        path: state.path(name),
      }));
      await Promise.all(
        attachments.map((attachment) => fs.writeFile(attachment.path, outputBytes)),
      );
      const sandbox = { root: workspace, bridge: createHostSandboxFsBridge(workspace) };
      const { scope, entry } = await requester(state);
      const lifecycle = createMediaGenerationTaskLifecycle("image");
      const handle = await lifecycle.createTaskRun({
        sessionKey,
        requesterAgentId: "main",
        prompt: "synthetic images",
      });
      assert(handle?.detach, "Expected an admitted detached generation");
      const invalidate = async () => {
        if (transition === "recreate-before-staging") {
          await deleteRequester(scope);
          await replaceSessionEntry(scope, {
            sessionId: "successor",
            lifecycleRevision: "successor",
            updatedAt: 2,
          });
        } else {
          await resetSessionEntryLifecycle({
            ...scope,
            target: { canonicalKey: sessionKey, storeKeys: [sessionKey] },
            resetBoundary: { context: "clear", reason: "reset", cwd: workspace },
            buildNextEntry: () => ({ ...entry, lifecycleRevision: "successor", updatedAt: 2 }),
          });
        }
      };
      const createFile = sandbox.bridge.createFileExclusive!.bind(sandbox.bridge);
      const written = vi
        .spyOn(sandbox.bridge, "createFileExclusive")
        .mockImplementation(async (request) => {
          const result = await createFile(request);
          if (
            (transition === "reset-after-gitignore" && request.filePath.endsWith(".gitignore")) ||
            (transition === "reset-after-first-output" && request.filePath.endsWith("/image.png"))
          ) {
            await invalidate();
          }
          return result;
        });
      const acquire = vi.fn(async () => {
        if (transition === "reset-during-acquisition") {
          await invalidate();
        }
        return { ...sandbox, [Symbol.dispose]() {} };
      });
      if (transition.endsWith("before-staging")) {
        await invalidate();
      }
      const result = await buildResult({
        kind: "image",
        result: { provider: "test", model: "test", attempts: [] },
        maxBytes: 1024,
        details: {},
        attachments,
        mediaUrls: attachments.map((attachment) => attachment.path),
        savedMediaPaths: attachments.map((attachment) => attachment.path),
        sandbox: acquire,
        taskHandle: handle,
      });
      expect(result.attachments).toEqual(attachments);
      for (const attachment of attachments) {
        await expect(fs.readFile(attachment.path)).resolves.toEqual(outputBytes);
      }
      expect(written).toHaveBeenCalledTimes(writes);
      if (staged === undefined) {
        expect(result.details.sandboxPaths).toBeUndefined();
      } else {
        expect(result.details.sandboxPaths).toHaveLength(staged);
      }
      if (transition === "current") {
        const paths = result.details.sandboxPaths as string[];
        for (const relativePath of paths) {
          await expect(fs.readFile(path.join(workspace, relativePath))).resolves.toEqual(
            outputBytes,
          );
        }
      } else {
        expect(result.wakeResult).toContain(
          "Sandbox copy unavailable: Error: The requesting session is no longer current",
        );
        if (transition.endsWith("before-staging")) {
          expect(acquire).not.toHaveBeenCalled();
        }
        if (writes === 0) {
          await expect(fs.readdir(workspace)).resolves.toEqual([]);
        }
      }
    });
  },
);
