import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { afterEach, expect, it, vi } from "vitest";
import { createSolidPngBuffer } from "../../../test/helpers/image-fixtures.js";
import { setRuntimeConfigSnapshot } from "../../config/runtime-snapshot.js";
import {
  deleteSessionEntryLifecycle,
  loadTranscriptEvents,
  replaceSessionEntry,
  resetSessionEntryLifecycle,
} from "../../config/sessions/session-accessor.js";
import * as entryReader from "../../config/sessions/session-entry-read-runtime.js";
import * as transcript from "../../config/sessions/transcript.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { projectChatDisplayMessages } from "../../gateway/chat-display-projection.core.js";
import { listManagedImageRecordEntries } from "../../gateway/managed-image-record-store.js";
import { rotateAgentEventLifecycleGeneration } from "../../infra/agent-events.js";
import * as sessionDelivery from "../../infra/session-delivery-queue-storage.js";
import { SqliteWorkerError } from "../../infra/sqlite-worker-contract.js";
import * as admission from "../../infra/sqlite-worker-operation-admission.js";
import { sqliteWorkerOwnerProbe as probe } from "../../infra/sqlite-worker-owner-probe.test-support.js";
import { observeMainThreadSql } from "../../test-utils/main-thread-sql-spies.test-support.js";
import {
  type OpenClawTestState,
  withOpenClawTestState,
} from "../../test-utils/openclaw-test-state.js";
import { cleanupSessionStateForTest } from "../../test-utils/session-state-cleanup.js";
import { createEnteredGate } from "../entered-gate.test-support.js";
import type { AgentGeneratedAttachment } from "../generated-attachments.js";
import {
  hasPendingGeneratedMediaTaskForSessionKey as hasPending,
  listMediaGenerationOperations,
} from "../media-generation-activity.js";
import { resetGeneratedMediaTaskActivityForTests } from "../media-generation-activity.test-support.js";
import { findDuplicateGuardImageGenerationTaskForSession as findDuplicate } from "../media-generation-task-status.js";
import * as announceDelivery from "../subagents/announce/subagent-announce-delivery.js";
import { createHostSandboxFsBridge } from "../test-helpers/host-sandbox-fs-bridge.js";
import { withGatewayToolCallerIdentity } from "./gateway-caller-context.js";
import { retainBlockedMediaCompletion } from "./media-generate-background-completion.js";
import {
  createMediaGenerationTaskLifecycle,
  scheduleMediaGenerationTaskCompletion,
} from "./media-generate-background-shared.js";
import {
  imageGenerationTaskLifecycle,
  runMediaGenerationTask,
} from "./media-generate-background.js";
import { buildMediaGenerateToolExecutionResult as buildResult } from "./media-generate-result-shared.js";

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
  scheduleMediaGenerationTaskCompletion({
    ...params,
    scheduleBackgroundWork: (work) => scheduled.push(work),
    progressSummary: "Generating image",
    toolName: "image_generate",
    onWakeFailure: vi.fn(),
  });
  expect(scheduled).toHaveLength(1);
  return scheduled[0]!;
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

it("retains blocked media as managed blocks with replay, rollback, and unknown-outcome safety", async () => {
  await withOpenClawTestState({ prefix: "media-retention-blocks-" }, async (state) => {
    const { scope } = await requester(state);
    const { stateDir } = state;
    const managedMedia = await import("../../gateway/managed-image-attachments.js");
    const mediaDir = state.statePath("media");
    const imagePath = path.join(mediaDir, "lighthouse.png");
    const audioPath = path.join(mediaDir, "theme.wav");
    const outsidePath = state.path("outside-secret.png");
    const png = createSolidPngBuffer(24, 16, { r: 32, g: 120, b: 210 });
    const wavB64 = "UklGRigAAABXQVZFZm10IBAAAAABAAEAQB8AAIA+AAACABAAZGF0YQQAAAAAAAAA";
    await fs.mkdir(mediaDir, { recursive: true });
    await fs.writeFile(imagePath, png);
    await fs.writeFile(outsidePath, png);
    await fs.writeFile(audioPath, Buffer.from(wavB64, "base64"));
    const listRecords = () => listManagedImageRecordEntries({ stateDir, sessionKey });
    const loadEvents = () => loadTranscriptEvents({ ...scope, sessionId });
    const blocked = { terminalOutcome: "blocked" as const };
    const image = { type: "image" as const, path: imagePath, name: "lighthouse.png" };
    const retain = async (attachments: AgentGeneratedAttachment[], mediaUrls?: string[]) => {
      const task = { sessionKey, requesterAgentId: "main", prompt: "retained media" };
      const handle = await imageGenerationTaskLifecycle.createTaskRun(task);
      assert(handle);
      const req = { handle, terminalResult: blocked, attachments, mediaUrls };
      await retainBlockedMediaCompletion(req);
      return req;
    };
    const removeSpy = vi.spyOn(managedMedia, "removeManagedOutgoingMediaBlocks");
    const revoke = vi.fn(rotateAgentEventLifecycleGeneration);
    const admissionSpy = probe.admission(admission, (req, grant, callback) => {
      const pub = isRecord(req.facts) ? req.facts.publication : undefined;
      if (req.stage === "commit" && isRecord(pub) && pub.kind === "session-entry-patch-committed") {
        revoke();
      }
      callback(req, grant);
    });
    await expect(retain([image])).rejects.toThrow();
    expect(revoke).toHaveBeenCalledOnce();
    expect(removeSpy).toHaveBeenCalledOnce();
    admissionSpy.mockRestore();
    await cleanupSessionStateForTest({ stateDir });
    expect([await loadEvents(), await listRecords()]).toEqual([[], []]);
    await retain([{ type: "image", path: outsidePath, mimeType: "image/png" }]);
    expect(await listRecords()).toEqual([]);
    const createSpy = vi.spyOn(managedMedia, "createManagedOutgoingMediaBlocks");
    const appendSpy = vi.spyOn(transcript, "appendAssistantMessageToSessionTranscript");
    const retained = await retain(
      [image, { type: "audio", path: audioPath, mimeType: "audio/wav", durationMs: 1200 }],
      [` ${imagePath} `, path.join(mediaDir, "missing.png"), ""],
    );
    await retainBlockedMediaCompletion(retained);
    expect(appendSpy).toHaveBeenCalledTimes(2);
    expect(createSpy).toHaveBeenCalledOnce();
    await cleanupSessionStateForTest({ stateDir });
    const messages = (await loadEvents()).filter(isRecord).filter((ev) => ev.type === "message");
    expect(messages).toHaveLength(2);
    assert(typeof messages[1]?.id === "string");
    const projected = projectChatDisplayMessages(messages.map((entry) => entry.message));
    const url = expect.stringMatching(/^\/api\/chat\/media\/outgoing\/.+\/full$/);
    const links = { url, openUrl: url };
    const artifactId = expect.stringMatching(/^artifact_managed_image_/);
    const retainedText =
      "Generated media is ready, but completion delivery was not confirmed. The saved media is retained here.";
    expect(JSON.stringify(projected[0])).not.toContain("/api/chat/media/outgoing/");
    expect(JSON.stringify(projected[1])).not.toContain(mediaDir);
    expect(projected[1]?.content).toEqual([
      { type: "text", text: retainedText },
      expect.objectContaining({ type: "image", mimeType: "image/png", ...links, artifactId }),
      expect.objectContaining({ type: "attachment_error" }),
      expect.objectContaining({ type: "audio", mimeType: "audio/wav", durationMs: 1200, ...links }),
    ]);
    const records = (await listRecords()).map((entry) => entry.record);
    const history = { sessionKey, messageId: messages[1].id, retentionClass: "history" };
    expect(records).toEqual([expect.objectContaining(history), expect.objectContaining(history)]);
    appendSpy.mockImplementationOnce(async (params) => {
      await params.prepareDisplayContent?.();
      throw new SqliteWorkerError("commit outcome unknown", "outcome-unknown");
    });
    await expect(retain([image])).rejects.toThrow("commit outcome unknown");
    expect(removeSpy).toHaveBeenCalledOnce();
    expect(await listRecords()).toHaveLength(3);
  });
});

it("retains only the unsent generated media after a partial message-tool delivery", async () => {
  await withOpenClawTestState({ prefix: "media-retention-unsent-" }, async (state) => {
    const { scope } = await requester(state);
    const { stateDir } = state;
    const mediaDir = state.statePath("media");
    const coverPath = path.join(mediaDir, "cover.png");
    const trackPath = path.join(mediaDir, "track.mp3");
    const png = createSolidPngBuffer(24, 16, { r: 32, g: 120, b: 210 });
    const mp3 = Buffer.from("ID3-synthetic-track");
    await fs.mkdir(mediaDir, { recursive: true });
    await fs.writeFile(coverPath, png);
    await fs.writeFile(trackPath, mp3);
    const cover = { type: "image" as const, path: coverPath, name: "cover.png" };
    const track = { type: "audio" as const, path: trackPath, mimeType: "audio/mpeg" };
    const remoteUrl = "https://provider.example/generated.mp4";
    const remoteVideo = {
      type: "video" as const,
      url: remoteUrl,
      mimeType: "video/mp4",
      name: "generated.mp4",
    };
    const remoteStore = await import("../../media/store.remote.runtime.js");
    const remoteFetch = vi
      .spyOn(remoteStore, "saveRemoteMediaForStore")
      .mockRejectedValue(new Error("provider media must not be staged for retention"));
    const appendSent = await transcript.appendAssistantMessageToSessionTranscript({
      ...scope,
      expectedSessionId: sessionId,
      text: "Sent the track.",
      mediaUrls: [`file://${trackPath}`],
      deliveryMirror: { kind: "message-tool-source-reply", final: true },
    });
    if (!appendSent.ok) {
      assert.fail(`Expected the sent track to be recorded: ${appendSent.reason}`);
    }
    const lifecycle = createMediaGenerationTaskLifecycle("music");
    const handle = await lifecycle.createTaskRun({
      sessionKey,
      requesterAgentId: "main",
      prompt: "partial delivery",
    });
    assert(handle);
    vi.spyOn(lifecycle, "wakeTaskCompletion").mockResolvedValue({ status: "permanent_failure" });
    const complete = scheduleCompletion({
      lifecycle,
      handle,
      run: async () => ({
        ...generated,
        count: 3,
        attachments: [cover, track, remoteVideo],
        mediaUrls: [coverPath, trackPath, remoteUrl],
      }),
    });
    await complete();
    expect(remoteFetch).not.toHaveBeenCalled();
    const listRecords = () => listManagedImageRecordEntries({ stateDir, sessionKey });
    const events = (await loadTranscriptEvents({ ...scope, sessionId }))
      .filter(isRecord)
      .filter((event) => event.type === "message");
    expect(events).toHaveLength(2);
    const retainedMessage = events[1];
    expect(JSON.stringify(retainedMessage)).toContain(coverPath);
    expect(JSON.stringify(retainedMessage)).toContain(remoteUrl);
    expect(JSON.stringify(retainedMessage)).not.toContain(trackPath);
    const records = await listRecords();
    expect(records).toHaveLength(1);
    expect(records[0]?.record).toMatchObject({ sessionKey, retentionClass: "history" });
    await complete();
    expect(await listRecords()).toHaveLength(1);
    expect(remoteFetch).not.toHaveBeenCalled();
    const remoteHandle = await lifecycle.createTaskRun({
      sessionKey,
      requesterAgentId: "main",
      prompt: "remote-only delivery",
    });
    assert(remoteHandle);
    const hostFilePath = path.join(mediaDir, "provider-host-file.bin");
    await fs.writeFile(hostFilePath, Buffer.from("synthetic-provider-host-file"));
    const relativeRef = "provider-host-file.bin";
    const relativeVideo = {
      type: "video" as const,
      url: relativeRef,
      mimeType: "video/mp4",
      name: "provider-relative.mp4",
    };
    const originalCwd = process.cwd();
    process.chdir(mediaDir);
    try {
      await retainBlockedMediaCompletion({
        handle: remoteHandle,
        terminalResult: { terminalOutcome: "blocked" },
        attachments: [remoteVideo, relativeVideo],
        mediaUrls: [remoteUrl, relativeRef],
      });
    } finally {
      process.chdir(originalCwd);
    }
    const finalEvents = (await loadTranscriptEvents({ ...scope, sessionId }))
      .filter(isRecord)
      .filter((event) => event.type === "message");
    expect(finalEvents).toHaveLength(3);
    expect(await listRecords()).toHaveLength(1);
    const projected = projectChatDisplayMessages(finalEvents.map((entry) => entry.message));
    const retainedText =
      "Generated media is ready, but completion delivery was not confirmed. The saved media is retained here.";
    expect(JSON.stringify(projected[1])).not.toContain(remoteUrl);
    expect(JSON.stringify(projected[2])).not.toContain(remoteUrl);
    expect(JSON.stringify(projected[2])).not.toContain(relativeRef);
    expect(JSON.stringify(projected[2])).not.toContain("/api/chat/media/outgoing/");
    expect(projected[2]?.content).toEqual([{ type: "text", text: retainedText }]);
    expect(remoteFetch).not.toHaveBeenCalled();
  });
});
