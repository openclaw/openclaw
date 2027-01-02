import assert from "node:assert/strict";
import fs from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { afterAll, afterEach, expect, it, vi } from "vitest";
import {
  closeHttpServer,
  listenLoopback,
} from "../../../test/helpers/gateway-integration-fixtures.js";
import { createSolidPngBuffer } from "../../../test/helpers/image-fixtures.js";
import { finishAgentCommandCleanup } from "../../agents/command/cleanup.js";
import { createEmbeddedAttemptTranscriptLifecycle } from "../../agents/embedded-agent-runner/run/attempt-transcript-lifecycle.js";
import { mergeAttemptToolMediaPayloads } from "../../agents/embedded-agent-runner/run/tool-media-payloads.js";
import { runAgentHarnessBeforeMessageWriteHook } from "../../agents/harness/hook-helpers.js";
import { makeAgentAssistantMessage } from "../../agents/test-helpers/agent-message-fixtures.js";
import { setReplyPayloadMetadata } from "../../auto-reply/reply-payload.js";
import { getRuntimeConfig, setRuntimeConfigSnapshot } from "../../config/io.js";
import {
  appendTranscriptMessage,
  appendTranscriptMessageSync,
  loadTranscriptEvents,
  loadTranscriptEventsSync,
  publishTranscriptUpdate,
  replaceSessionEntry,
} from "../../config/sessions/session-accessor.js";
import { memorySessionActorOwners } from "../../config/sessions/session-actor-memory-owner.js";
import { runWithSessionActorStorage } from "../../config/sessions/session-actor-storage-binding.js";
import { withOwnedSessionTranscriptWrites } from "../../config/sessions/transcript-write-context.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import * as mediaFetch from "../../media/fetch.js";
import {
  disposeStoreRemoteFixtures,
  withStoreRemoteFixture,
  wrapStoreSaveRemoteMedia,
} from "../../media/store-network.test-support.js";
import { testing } from "../../sessions/session-controller.test-support.js";
import {
  attachSessionTranscriptRunId,
  onInternalSessionTranscriptUpdate,
} from "../../sessions/transcript-events.js";
import { resolveIncognitoOpenClawAgentSqlitePath } from "../../state/openclaw-agent-db.paths.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { listManagedImageRecordEntries } from "../managed-image-record-store.js";
import { loadSessionEntryAsync } from "../session-entry-load.test-support.js";
import { createTalkClientAgentRuntime } from "./client-agent-runtime.js";

const model = vi.hoisted(() => ({ run: vi.fn() }));
type AttachManagedMedia =
  typeof import("../managed-image-attachments.js").attachManagedOutgoingMediaToMessage;
const managedRecords = vi.hoisted(() => ({
  fail: undefined as
    | ((
        params: Parameters<AttachManagedMedia>[0],
        attach: AttachManagedMedia,
      ) => ReturnType<AttachManagedMedia>)
    | undefined,
  databaseReplaced: false,
  resizeWarning: false,
}));
// mock-isolation: Simulate command transcript writes without starting a model, keeping real media custody and cleanup.
vi.mock("../../agents/agent-command.js", () => ({ agentCommandFromGatewayIngress: model.run }));
vi.mock("../managed-image-attachments.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../managed-image-attachments.js")>();
  return {
    ...actual,
    createManagedOutgoingMediaBlocks: async (
      params: Parameters<typeof actual.createManagedOutgoingMediaBlocks>[0],
    ) => {
      const blocks = await actual.createManagedOutgoingMediaBlocks(params);
      return managedRecords.resizeWarning
        ? blocks.flatMap((block) =>
            block.type === "image"
              ? [block, { type: "text", text: "[Image warning] wide.png was resized." }]
              : [block],
          )
        : blocks;
    },
    attachManagedOutgoingMediaToMessage: (
      params: Parameters<typeof actual.attachManagedOutgoingMediaToMessage>[0],
    ) =>
      managedRecords.fail?.(params, actual.attachManagedOutgoingMediaToMessage) ??
      actual.attachManagedOutgoingMediaToMessage(params),
  };
});

// mock-isolation: fault injection for a transcript database file replaced during settlement.
vi.mock("../../infra/sqlite-worker-identity.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../infra/sqlite-worker-identity.js")>();
  return {
    ...actual,
    assertExistingDatabaseIdentity: (
      ...args: Parameters<typeof actual.assertExistingDatabaseIdentity>
    ) => {
      if (managedRecords.databaseReplaced) {
        throw new Error("SQLite database file identity changed before existing-only open");
      }
      actual.assertExistingDatabaseIdentity(...args);
    },
  };
});

afterAll(disposeStoreRemoteFixtures);

afterEach(() => {
  testing.resetSessionControllerForTest();
  model.run.mockReset();
  managedRecords.fail = undefined;
  managedRecords.databaseReplaced = false;
  managedRecords.resizeWarning = false;
});

const listManagedOriginals = (stateDir: string) =>
  fs.readdir(path.join(stateDir, "media", "outgoing", "originals")).catch(() => []);

async function runMediaOnlyTalkConsult(
  state: Parameters<Parameters<typeof withOpenClawTestState>[1]>[0],
  media: ReadonlyArray<{ path: string; precedingInputAnswer?: true }>,
  caller: {
    tools?: OpenClawConfig["tools"];
    senderId?: string;
    senderName?: string;
    caption?: string;
    abortSignal?: AbortSignal;
    assertCurrent?: () => void;
    inspectedImageUrls?: string[];
    incognitoEntry?: true;
    store?: string;
    progressImagePath?: string;
    progressText?: string;
    toolSplit?: boolean;
    repeatProgress?: boolean;
    end?: "Stop" | "timeout" | "restart" | "message-free final" | "message-free final replay";
    sameRowCommentary?: string;
  } = {},
) {
  const cfg: OpenClawConfig = {
    agents: { entries: { main: { workspace: state.workspaceDir } } },
    plugins: { enabled: false },
    ...(caller.tools ? { tools: caller.tools } : {}),
    ...(caller.store ? { session: { store: caller.store } } : {}),
  };
  await state.writeConfig(cfg);
  setRuntimeConfigSnapshot(cfg);
  const agentId = "main";
  const sessionKey = "agent:main:main";
  const sessionId = "talk-media-session";
  const runId = "talk-realtime-relay-consult-media";
  const { storePath } = await loadSessionEntryAsync(sessionKey, { agentId });
  const scope = { agentId, sessionId, sessionKey, storePath };
  if (caller.store) {
    expect(storePath).toBe(caller.store);
  }
  const sessionEntry = {
    sessionId,
    lifecycleRevision: "initial",
    updatedAt: 1,
    ...(caller.incognitoEntry ? { incognito: true as const } : {}),
  };
  await replaceSessionEntry(scope, sessionEntry);
  expect(await listManagedImageRecordEntries({ sessionKey })).toEqual([]);

  let replayProgress: (() => Promise<unknown>) | undefined;
  model.run.mockImplementationOnce(async (options) => {
    const lifecycle = createEmbeddedAttemptTranscriptLifecycle({ runId, sessionId });
    try {
      await withOwnedSessionTranscriptWrites(
        {
          sessionTarget: scope,
          assertCommitAllowed: () => undefined,
          withTranscriptWrite: (operation) => lifecycle.withTranscriptWrite(operation),
        },
        async () => {
          if (caller.progressImagePath) {
            const progress = runAgentHarnessBeforeMessageWriteHook({
              message: attachSessionTranscriptRunId(
                makeAgentAssistantMessage({
                  content: [
                    {
                      type: "text",
                      text:
                        caller.progressText ?? `Drawing it now\nMEDIA:${caller.progressImagePath}`,
                      textSignature: JSON.stringify({ v: 1, id: "progress", phase: "commentary" }),
                    },
                    ...(caller.toolSplit
                      ? [
                          { type: "toolCall" as const, id: "draw", name: "draw", arguments: {} },
                          {
                            type: "text" as const,
                            text: `Drawing it now\nMEDIA:${caller.progressImagePath}\nDone`,
                            textSignature: JSON.stringify({
                              v: 1,
                              id: "continued",
                              phase: "commentary",
                            }),
                          },
                        ]
                      : []),
                  ],
                }),
                runId,
              ),
              prepareAssistantTranscriptMessage: options.prepareAssistantTranscriptMessage,
            });
            assert(progress, "Expected the consult progress message");
            expect(
              appendTranscriptMessageSync(scope, { eventId: "progress", message: progress }),
            ).toMatchObject({ ok: true });
            replayProgress = () =>
              publishTranscriptUpdate(scope, {
                message: progress,
                messageId: "progress",
                runId,
              });
            await replayProgress();
            if (caller.repeatProgress) {
              await replayProgress();
            }
          }
          if (caller.end) {
            return;
          }
          const message = runAgentHarnessBeforeMessageWriteHook({
            message: attachSessionTranscriptRunId(
              makeAgentAssistantMessage({
                content: [
                  ...(caller.sameRowCommentary
                    ? [
                        {
                          type: "text" as const,
                          text: caller.sameRowCommentary,
                          textSignature: JSON.stringify({ v: 1, id: "c1", phase: "commentary" }),
                        },
                      ]
                    : []),
                  {
                    type: "text",
                    text: [caller.caption, ...media.map((entry) => `MEDIA:${entry.path}`)]
                      .filter(Boolean)
                      .join("\n"),
                    ...(caller.sameRowCommentary
                      ? {
                          textSignature: JSON.stringify({ v: 1, id: "f1", phase: "final_answer" }),
                        }
                      : {}),
                  },
                ],
              }),
              runId,
            ),
            prepareAssistantTranscriptMessage: options.prepareAssistantTranscriptMessage,
          });
          assert(message, "Expected the consult final message");
          expect(appendTranscriptMessageSync(scope, { eventId: "final", message })).toMatchObject({
            ok: true,
          });
          await publishTranscriptUpdate(scope, { message, messageId: "final", runId });
        },
      );
    } finally {
      await lifecycle.dispose();
    }
    if (caller.end) {
      await options.beforeTerminalDelivery?.(undefined);
      if (caller.end === "Stop" || caller.end === "timeout" || caller.end === "restart") {
        throw new Error(caller.end);
      }
      return { payloads: [], meta: { durationMs: 0 } };
    }
    const built = media.map((entry, index) => {
      const payload = { text: index === 0 ? (caller.caption ?? "") : "", mediaUrls: [entry.path] };
      return entry.precedingInputAnswer
        ? setReplyPayloadMetadata(payload, { precedingInputAnswer: true })
        : payload;
    });
    const payloads = caller.inspectedImageUrls
      ? (mergeAttemptToolMediaPayloads({
          payloads: built,
          toolMediaUrls: caller.inspectedImageUrls,
          inspectedImageUrls: caller.inspectedImageUrls,
        }) ?? built)
      : built;
    await options.beforeTerminalDelivery?.({
      payloads,
      sessionId,
      lifecycleRevision: sessionEntry.lifecycleRevision,
      storePath,
    });
    await finishAgentCommandCleanup({
      prepared: { runId },
      lifecycleGeneration: "talk-media-generation",
      beforeTerminalDelivery: options.beforeTerminalDelivery,
      reportCommitted: () => undefined,
      preparedRunAdmission: undefined,
      sessionWorkAdmission: undefined,
      cleanupInternalModelRunTargets: async () => undefined,
      releaseForeground: undefined,
    });
    return { payloads, meta: { durationMs: 0, terminalReply: { disposition: "visible" } } };
  });

  const deliveries = new Map<string, string | undefined>();
  const runtime = createTalkClientAgentRuntime({
    config: cfg,
    getPreparedSessionEntry: () => sessionEntry,
    assertCurrent: caller.assertCurrent,
    onChatMediaFinalized: (deliveredRunId, delivery) => deliveries.set(deliveredRunId, delivery),
  });
  const run = runtime.runEmbeddedAgent({
    runId,
    sessionId,
    sessionKey,
    agentId,
    sessionTarget: scope,
    workspaceDir: state.workspaceDir,
    prompt: "Show me the chart here in the app",
    messageProvider: "webchat",
    senderId: caller.senderId,
    senderName: caller.senderName,
    senderUsername: caller.senderName,
    timeoutMs: 5_000,
    abortSignal: caller.abortSignal,
  });

  const result = await run.catch((error: unknown) => {
    if (caller.end && error instanceof Error && error.message === caller.end) {
      return { payloads: [] };
    }
    throw error;
  });
  if (caller.end && caller.end !== "message-free final") {
    assert(replayProgress);
    await replayProgress();
  }
  expect(model.run).toHaveBeenCalledOnce();
  const readMessage = (id: string) =>
    asOptionalRecord(
      loadTranscriptEventsSync(scope)
        .map(asOptionalRecord)
        .find((event) => event?.type === "message" && event.id === id)?.message,
    );
  return {
    result,
    finalized: deliveries.has(runId),
    chatMediaDelivery: deliveries.get(runId),
    displayContent: readMessage("final")?.openclawDisplayContent,
    progressDisplayContent: readMessage("progress")?.openclawDisplayContent,
    managedImages: await listManagedImageRecordEntries({ sessionKey }),
  };
}

it.each(["default", "custom"] as const)(
  "delivers a media-only Talk consult answer to the chat as a managed image (%s store)",
  (store) =>
    withOpenClawTestState({ label: "talk-consult-media" }, async (state) => {
      const imagePath = path.join(state.workspaceDir, "chart.png");
      await fs.mkdir(state.workspaceDir, { recursive: true });
      await fs.writeFile(imagePath, createSolidPngBuffer(1, 1, { r: 24, g: 64, b: 128 }));

      const { chatMediaDelivery, displayContent, managedImages } = await runMediaOnlyTalkConsult(
        state,
        [{ path: imagePath }],
        store === "custom" ? { store: path.join(state.stateDir, "custom-talk.sqlite") } : {},
      );

      expect(displayContent).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            type: "image",
            url: expect.stringContaining("/api/chat/media/outgoing/"),
          }),
        ]),
      );
      expect(JSON.stringify(displayContent)).not.toContain("MEDIA:");
      expect(managedImages).toHaveLength(1);
      expect(chatMediaDelivery).toBe("complete");
    }),
);

it.each([
  "saved first",
  "write failure",
  "custom store",
  "file URL",
  "empty",
  "blank",
  "tool split",
  "retry",
] as const)("manages only the final Talk image after progress (%s)", (scenario) =>
  withOpenClawTestState({ label: "talk-consult-media-progress" }, async (state) => {
    const imagePath = path.join(state.workspaceDir, "chart.png");
    const draft = path.join(state.workspaceDir, "draft.png");
    await fs.mkdir(state.workspaceDir, { recursive: true });
    await fs.writeFile(imagePath, createSolidPngBuffer(1, 1, { r: 24, g: 64, b: 128 }));
    await fs.writeFile(draft, createSolidPngBuffer(1, 1, { r: 200, g: 32, b: 32 }));
    const writes: string[] = [];
    managedRecords.fail = (params, attach) => {
      writes.push(params.messageId);
      if (scenario === "write failure" && params.messageId === "progress") {
        throw new Error("progress ownership write failed");
      }
      return attach(params);
    };
    const { chatMediaDelivery, progressDisplayContent, managedImages, displayContent } =
      await runMediaOnlyTalkConsult(state, [{ path: imagePath }], {
        progressImagePath:
          scenario === "file URL"
            ? `  ${pathToFileURL(draft).href}  `
            : scenario === "custom store"
              ? "./draft.png"
              : draft,
        progressText: scenario === "empty" ? "" : scenario === "blank" ? "   " : undefined,
        store:
          scenario === "custom store" ? path.join(state.stateDir, "custom-talk.sqlite") : undefined,
        toolSplit: scenario === "tool split",
        repeatProgress: scenario === "retry",
      });
    expect(progressDisplayContent).toBeUndefined();
    expect(writes).toEqual(["final"]);
    expect(managedImages.map((entry) => entry.record.messageId)).toEqual(["final"]);
    expect(await listManagedOriginals(state.stateDir)).toHaveLength(1);
    expect(displayContent).toContainEqual(
      expect.objectContaining({
        type: "image",
        url: expect.stringContaining("/api/chat/media/outgoing/"),
      }),
    );
    expect(chatMediaDelivery).toBe("complete");
  }),
);

it.each(["Stop", "timeout", "restart", "message-free final", "message-free final replay"] as const)(
  "leaves no managed Talk progress after %s",
  (end) =>
    withOpenClawTestState({ label: "talk-progress-end" }, async (state) => {
      const progressImagePath = path.join(state.workspaceDir, "draft.png");
      await fs.mkdir(state.workspaceDir, { recursive: true });
      await fs.writeFile(progressImagePath, createSolidPngBuffer(1, 1, { r: 200, g: 32, b: 32 }));
      const result = await runMediaOnlyTalkConsult(state, [], { progressImagePath, end });
      expect(result.finalized).toBe(false);
      expect(result.progressDisplayContent).toBeUndefined();
      expect(result.managedImages).toEqual([]);
      expect(result.chatMediaDelivery).toBeUndefined();
      expect(await listManagedOriginals(state.stateDir)).toEqual([]);
    }),
);

it("keeps progress and final images of a Talk consult on a chat marked incognito out of managed media storage", () =>
  withOpenClawTestState({ label: "talk-consult-media-incognito-entry" }, async (state) => {
    const imagePath = path.join(state.workspaceDir, "chart.png");
    await fs.mkdir(state.workspaceDir, { recursive: true });
    await fs.writeFile(imagePath, createSolidPngBuffer(1, 1, { r: 24, g: 64, b: 128 }));

    const progressImagePath = path.join(state.workspaceDir, "draft.png");
    await fs.writeFile(progressImagePath, createSolidPngBuffer(1, 1, { r: 200, g: 32, b: 32 }));

    const { result, chatMediaDelivery, displayContent, progressDisplayContent, managedImages } =
      await runMediaOnlyTalkConsult(state, [{ path: imagePath }], {
        caption: "Here is the chart.",
        incognitoEntry: true,
        progressImagePath,
      });

    expect(result.payloads?.[0]?.text).toBe("Here is the chart.");
    expect(chatMediaDelivery).toBeUndefined();
    expect(displayContent).toBeUndefined();
    expect(progressDisplayContent).toBeUndefined();
    expect(managedImages).toEqual([]);
    expect(await listManagedImageRecordEntries({})).toEqual([]);
    expect(await listManagedOriginals(state.stateDir)).toEqual([]);
  }));

it("does not report chat media delivery when the attachment fails", () =>
  withOpenClawTestState({ label: "talk-consult-media-missing" }, async (state) => {
    await fs.mkdir(state.workspaceDir, { recursive: true });
    const imagePath = path.join(state.workspaceDir, "missing.png");

    const { finalized, chatMediaDelivery, displayContent, managedImages } =
      await runMediaOnlyTalkConsult(state, [{ path: imagePath }]);

    expect(finalized).toBe(true);
    expect(displayContent).toEqual([expect.objectContaining({ type: "attachment_error" })]);
    expect(managedImages).toEqual([]);
    expect(chatMediaDelivery).toBeUndefined();
  }));

async function runSteeredTalkConsult(
  state: Parameters<Parameters<typeof withOpenClawTestState>[1]>[0],
  stored: "preceding" | "current",
) {
  await fs.mkdir(state.workspaceDir, { recursive: true });
  const storedPath = path.join(state.workspaceDir, "chart.png");
  await fs.writeFile(storedPath, createSolidPngBuffer(1, 1, { r: 24, g: 64, b: 128 }));
  const missingPath = path.join(state.workspaceDir, "missing.png");
  const [preceding, current] =
    stored === "preceding" ? [storedPath, missingPath] : [missingPath, storedPath];
  return await runMediaOnlyTalkConsult(state, [
    { path: preceding, precedingInputAnswer: true },
    { path: current },
  ]);
}

it("does not report chat media delivery when only an earlier steered input's image is stored", () =>
  withOpenClawTestState({ label: "talk-consult-media-steered-earlier" }, async (state) => {
    const { chatMediaDelivery, displayContent, managedImages } = await runSteeredTalkConsult(
      state,
      "preceding",
    );

    expect(managedImages).toHaveLength(1);
    expect(displayContent).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: "image" }),
        expect.objectContaining({ type: "attachment_error" }),
      ]),
    );
    expect(chatMediaDelivery).toBeUndefined();
  }));

it("reports chat media delivery when the current steered input's image is stored", () =>
  withOpenClawTestState({ label: "talk-consult-media-steered-current" }, async (state) => {
    const { chatMediaDelivery, displayContent, managedImages } = await runSteeredTalkConsult(
      state,
      "current",
    );

    expect(managedImages).toHaveLength(1);
    expect(displayContent).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: "attachment_error" }),
        expect.objectContaining({ type: "image" }),
      ]),
    );
    expect(chatMediaDelivery).toBe("complete");
  }));

it.each([
  ["id", "id:talk-device"],
  ["name", "name:Blocked Talker"],
  ["username", "username:Blocked Talker"],
])("keeps a sender %s read denial authoritative for Talk consult media", (_kind, sender) =>
  withOpenClawTestState({ label: "talk-consult-media-sender-denied" }, async (state) => {
    const imagePath = path.join(state.workspaceDir, "chart.png");
    await fs.mkdir(state.workspaceDir, { recursive: true });
    await fs.writeFile(imagePath, createSolidPngBuffer(1, 1, { r: 24, g: 64, b: 128 }));

    const { chatMediaDelivery, managedImages } = await runMediaOnlyTalkConsult(
      state,
      [{ path: imagePath }],
      {
        tools: { toolsBySender: { [sender]: { deny: ["read"] } } },
        senderId: "talk-device",
        senderName: "Blocked Talker",
      },
    );

    expect(managedImages).toEqual([]);
    expect(chatMediaDelivery).toBeUndefined();
  }),
);

it("keeps a captioned Talk reply when the managed media record cannot be written", () =>
  withOpenClawTestState({ label: "talk-consult-media-record-failed" }, async (state) => {
    const imagePath = path.join(state.workspaceDir, "chart.png");
    await fs.mkdir(state.workspaceDir, { recursive: true });
    await fs.writeFile(imagePath, createSolidPngBuffer(1, 1, { r: 24, g: 64, b: 128 }));
    const recordWrite = vi.fn((): never => {
      throw new Error("managed media record write failed");
    });
    managedRecords.fail = recordWrite;

    const { result, chatMediaDelivery, displayContent, managedImages } =
      await runMediaOnlyTalkConsult(state, [{ path: imagePath }], {
        caption: "Here is the chart.",
      });

    expect(recordWrite).toHaveBeenCalledOnce();
    expect(result.payloads?.[0]?.text).toBe("Here is the chart.");
    expect(chatMediaDelivery).toBeUndefined();
    expect(displayContent).toEqual([
      expect.objectContaining({ type: "text", text: "Here is the chart." }),
      expect.objectContaining({
        type: "attachment_error",
        attachment: expect.objectContaining({ code: "delivery-failed", kind: "image" }),
      }),
    ]);
    expect(JSON.stringify(displayContent)).not.toContain("/api/chat/media/outgoing/");
    expect(managedImages).toEqual([]);
  }));

it("keeps progress and final images of an incognito Talk consult out of managed media storage", () =>
  withOpenClawTestState({ label: "talk-consult-media-incognito" }, async (state) => {
    const imagePath = path.join(state.workspaceDir, "chart.png");
    await fs.mkdir(state.workspaceDir, { recursive: true });
    await fs.writeFile(imagePath, createSolidPngBuffer(1, 1, { r: 24, g: 64, b: 128 }));
    const progressImage = "https://media.example.test/22222222-2222-4222-8222-222222222222";
    const upstream = http.createServer((_request, response) => {
      response.writeHead(200, { "content-type": "image/png" });
      response.end(createSolidPngBuffer(1, 1, { r: 200, g: 32, b: 32 }));
    });
    const fixtureUrl = `${await listenLoopback(upstream)}/22222222-2222-4222-8222-222222222222`;
    const fetchedUrls: string[] = [];
    const saveRemoteMedia = wrapStoreSaveRemoteMedia(mediaFetch.saveRemoteMedia);
    using remoteMedia = vi.spyOn(mediaFetch, "saveRemoteMedia");
    remoteMedia.mockImplementation((options) => {
      fetchedUrls.push(options.url);
      return saveRemoteMedia({ ...options, url: fixtureUrl });
    });
    const agentId = "main";
    const actorAuthority = { assertCurrent() {}, authorize() {} };
    const owner = memorySessionActorOwners.get({
      agentId,
      path: resolveIncognitoOpenClawAgentSqlitePath({ agentId, env: state.env }),
    });
    const cfg: OpenClawConfig = {
      agents: { entries: { main: { workspace: state.workspaceDir } } },
      plugins: { enabled: false },
      session: { store: owner.path },
    };
    await state.writeConfig(cfg);
    setRuntimeConfigSnapshot(cfg);
    const sessionKey = "agent:main:dashboard:incognito-talk-media";
    const sessionId = "talk-media-incognito";
    const runId = "talk-realtime-relay-consult-incognito";
    const scope = { agentId, sessionId, sessionKey, storePath: owner.path };
    const actor = await owner.acquire(
      { database: owner.identity, sessionKey },
      { assertCurrent() {}, assertReadable() {} },
    );
    const sessionEntry = {
      sessionId,
      incognito: true as const,
      lifecycleRevision: "initial",
      updatedAt: Date.now(),
    };
    try {
      await actor.storage!.mutate(
        { type: "session.entry.create", input: { entry: sessionEntry } },
        actorAuthority,
      );
      const caption = "Here is the chart.";
      model.run.mockImplementationOnce(async (options) => {
        const progress = runAgentHarnessBeforeMessageWriteHook({
          message: attachSessionTranscriptRunId(
            makeAgentAssistantMessage({
              content: [
                {
                  type: "text",
                  text: `Drawing it now\nMEDIA:${progressImage}`,
                  textSignature: JSON.stringify({ v: 1, id: "progress", phase: "commentary" }),
                },
              ],
            }),
            runId,
          ),
          prepareAssistantTranscriptMessage: options.prepareAssistantTranscriptMessage,
        });
        assert(progress, "Expected the consult progress message");
        await appendTranscriptMessage(scope, { eventId: "progress", message: progress });
        await publishTranscriptUpdate(scope, { message: progress, messageId: "progress", runId });
        const message = runAgentHarnessBeforeMessageWriteHook({
          message: attachSessionTranscriptRunId(
            makeAgentAssistantMessage({
              content: [{ type: "text", text: `${caption}\nMEDIA:${imagePath}` }],
            }),
            runId,
          ),
          prepareAssistantTranscriptMessage: options.prepareAssistantTranscriptMessage,
        });
        assert(message, "Expected the consult final message");
        await appendTranscriptMessage(scope, { eventId: "final", message });
        const payloads = [{ text: caption, mediaUrls: [imagePath] }];
        await options.beforeTerminalDelivery?.({
          payloads,
          sessionId,
          lifecycleRevision: sessionEntry.lifecycleRevision,
          storePath: owner.path,
        });
        return { payloads, meta: { durationMs: 0, terminalReply: { disposition: "visible" } } };
      });
      const deliveries = new Map<string, string | undefined>();
      await withStoreRemoteFixture({ url: fixtureUrl }, () =>
        runWithSessionActorStorage(
          { actor, authority: actorAuthority, agentId, path: owner.path },
          async () => {
            const runtime = createTalkClientAgentRuntime({
              config: cfg,
              onChatMediaFinalized: (deliveredRunId, delivery) =>
                deliveries.set(deliveredRunId, delivery),
            });
            const result = await runtime.runEmbeddedAgent({
              runId,
              sessionId,
              sessionKey,
              agentId,
              sessionTarget: scope,
              workspaceDir: state.workspaceDir,
              prompt: "Show me the chart here in the app",
              messageProvider: "webchat",
              timeoutMs: 5_000,
            });

            expect(model.run).toHaveBeenCalledOnce();
            expect(result.payloads?.[0]?.text).toBe(caption);
            expect(deliveries.has(runId)).toBe(false);
            const events = await loadTranscriptEvents(scope);
            expect(JSON.stringify(events)).toContain("Drawing it now");
            expect(JSON.stringify(events)).not.toContain("/api/chat/media/outgoing/");
          },
        ),
      );
      expect(fetchedUrls).toEqual([]);
      expect(await listManagedImageRecordEntries({ sessionKey })).toEqual([]);
      expect(await listManagedImageRecordEntries({})).toEqual([]);
      expect(await listManagedOriginals(state.stateDir)).toEqual([]);
    } finally {
      await actor.release();
      memorySessionActorOwners.closeDatabase(owner);
      await closeHttpServer(upstream);
    }
  }));

it.each([
  ["an image-only final", undefined],
  ["a captioned final", "Here is the chart."],
])(
  "replaces the stored image with an error when ownership fails for same-row commentary and %s",
  (_kind, caption) =>
    withOpenClawTestState({ label: "talk-consult-media-same-row-failed" }, async (state) => {
      const imagePath = path.join(state.workspaceDir, "chart.png");
      await fs.mkdir(state.workspaceDir, { recursive: true });
      await fs.writeFile(imagePath, createSolidPngBuffer(1, 1, { r: 24, g: 64, b: 128 }));
      managedRecords.fail = (): never => {
        throw new Error("managed media record write failed");
      };

      const { chatMediaDelivery, displayContent, managedImages } = await runMediaOnlyTalkConsult(
        state,
        [{ path: imagePath }],
        { sameRowCommentary: "Drawing it now", caption },
      );

      expect(chatMediaDelivery).toBeUndefined();
      expect(managedImages).toEqual([]);
      const blocks = Array.isArray(displayContent) ? displayContent : [];
      expect(blocks.map((block) => asOptionalRecord(block)?.type)).toEqual([
        "text",
        ...(caption ? ["text"] : []),
        "attachment_error",
      ]);
      expect(asOptionalRecord(blocks[0])?.text).toBe("Drawing it now");
      expect(asOptionalRecord(blocks.at(-1))?.attachment).toEqual(
        expect.objectContaining({ code: "delivery-failed", kind: "image" }),
      );
      expect(JSON.stringify(displayContent)).not.toContain("/api/chat/media/outgoing/");
      expect(JSON.stringify(displayContent)).not.toContain("MEDIA:");
    }),
);

it("keeps the owned image and replaces the unowned one for same-row commentary when a later ownership write fails", () =>
  withOpenClawTestState({ label: "talk-consult-media-same-row-partial" }, async (state) => {
    const firstPath = path.join(state.workspaceDir, "first.png");
    const secondPath = path.join(state.workspaceDir, "second.png");
    await fs.mkdir(state.workspaceDir, { recursive: true });
    await fs.writeFile(firstPath, createSolidPngBuffer(1, 1, { r: 24, g: 64, b: 128 }));
    await fs.writeFile(secondPath, createSolidPngBuffer(1, 1, { r: 128, g: 64, b: 24 }));
    managedRecords.fail = async (params, attach) => {
      const blocks = params.blocks ?? [];
      const first = blocks.findIndex((block) => block.type === "image");
      expect(await attach({ ...params, blocks: blocks.slice(0, first + 1) })).toBe(true);
      throw new Error("managed media record write failed");
    };

    const { chatMediaDelivery, displayContent, managedImages } = await runMediaOnlyTalkConsult(
      state,
      [{ path: firstPath }, { path: secondPath }],
      { sameRowCommentary: "Drawing it now" },
    );

    expect(chatMediaDelivery).toBe("partial");
    expect(managedImages).toHaveLength(1);
    const [owned] = managedImages;
    const blocks = Array.isArray(displayContent) ? displayContent : [];
    expect(blocks.map((block) => asOptionalRecord(block)?.type)).toEqual([
      "text",
      "image",
      "attachment_error",
    ]);
    expect(asOptionalRecord(blocks[1])?.url).toEqual(
      expect.stringContaining(`/${owned?.record.attachmentId}/full`),
    );
    expect(JSON.stringify([blocks[0], blocks[2]])).not.toContain("/api/chat/media/outgoing/");
  }));

it("shows the image after same-row commentary when its ownership is stored", () =>
  withOpenClawTestState({ label: "talk-consult-media-same-row-ok" }, async (state) => {
    const imagePath = path.join(state.workspaceDir, "chart.png");
    await fs.mkdir(state.workspaceDir, { recursive: true });
    await fs.writeFile(imagePath, createSolidPngBuffer(1, 1, { r: 24, g: 64, b: 128 }));

    const { chatMediaDelivery, displayContent, managedImages } = await runMediaOnlyTalkConsult(
      state,
      [{ path: imagePath }],
      { sameRowCommentary: "Drawing it now" },
    );

    expect(chatMediaDelivery).toBe("complete");
    expect(managedImages).toHaveLength(1);
    const blocks = Array.isArray(displayContent) ? displayContent : [];
    expect(blocks.map((block) => asOptionalRecord(block)?.type)).toEqual(["text", "image"]);
  }));

it("keeps the attachment whose ownership committed when a later ownership write fails", () =>
  withOpenClawTestState({ label: "talk-consult-media-record-partial" }, async (state) => {
    const firstPath = path.join(state.workspaceDir, "first.png");
    const secondPath = path.join(state.workspaceDir, "second.png");
    await fs.mkdir(state.workspaceDir, { recursive: true });
    await fs.writeFile(firstPath, createSolidPngBuffer(1, 1, { r: 24, g: 64, b: 128 }));
    await fs.writeFile(secondPath, createSolidPngBuffer(1, 1, { r: 128, g: 64, b: 24 }));
    const recordWrite = vi.fn<NonNullable<typeof managedRecords.fail>>(async (params, attach) => {
      const blocks = params.blocks ?? [];
      const first = blocks.findIndex((block) => block.type === "image");
      expect(await attach({ ...params, blocks: blocks.slice(0, first + 1) })).toBe(true);
      throw new Error("managed media record write failed");
    });
    managedRecords.fail = recordWrite;

    const { result, chatMediaDelivery, displayContent, managedImages } =
      await runMediaOnlyTalkConsult(state, [{ path: firstPath }, { path: secondPath }], {
        caption: "Here are the charts.",
      });

    expect(recordWrite).toHaveBeenCalledOnce();
    expect(result.payloads?.[0]?.text).toBe("Here are the charts.");
    expect(chatMediaDelivery).toBe("partial");
    expect(managedImages).toHaveLength(1);
    const [owned] = managedImages;
    expect(owned?.record.messageId).toBe("final");
    const blocks = Array.isArray(displayContent) ? displayContent : [];
    expect(blocks.map((block) => asOptionalRecord(block)?.type)).toEqual([
      "text",
      "image",
      "attachment_error",
    ]);
    expect(asOptionalRecord(blocks[1])?.url).toEqual(
      expect.stringContaining(`/${owned?.record.attachmentId}/full`),
    );
    expect(asOptionalRecord(blocks[2])?.attachment).toEqual(
      expect.objectContaining({ code: "delivery-failed", kind: "image" }),
    );
  }));

it("reports a partial chat media delivery for a media-only reply when a later ownership write fails", () =>
  withOpenClawTestState(
    { label: "talk-consult-media-record-partial-media-only" },
    async (state) => {
      const firstPath = path.join(state.workspaceDir, "first.png");
      const secondPath = path.join(state.workspaceDir, "second.png");
      await fs.mkdir(state.workspaceDir, { recursive: true });
      await fs.writeFile(firstPath, createSolidPngBuffer(1, 1, { r: 24, g: 64, b: 128 }));
      await fs.writeFile(secondPath, createSolidPngBuffer(1, 1, { r: 128, g: 64, b: 24 }));
      const recordWrite = vi.fn<NonNullable<typeof managedRecords.fail>>(async (params, attach) => {
        const blocks = params.blocks ?? [];
        const first = blocks.findIndex((block) => block.type === "image");
        expect(await attach({ ...params, blocks: blocks.slice(0, first + 1) })).toBe(true);
        throw new Error("managed media record write failed");
      });
      managedRecords.fail = recordWrite;

      const { result, chatMediaDelivery, displayContent, managedImages } =
        await runMediaOnlyTalkConsult(state, [{ path: firstPath }, { path: secondPath }]);

      expect(recordWrite).toHaveBeenCalledOnce();
      expect(result.payloads?.map((payload) => payload.text)).toEqual(["", ""]);
      expect(chatMediaDelivery).toBe("partial");
      expect(managedImages).toHaveLength(1);
      const [owned] = managedImages;
      expect(owned?.record.messageId).toBe("final");
      const blocks = Array.isArray(displayContent) ? displayContent : [];
      expect(blocks.map((block) => asOptionalRecord(block)?.type)).toEqual([
        "image",
        "attachment_error",
      ]);
      expect(asOptionalRecord(blocks[0])?.url).toEqual(
        expect.stringContaining(`/${owned?.record.attachmentId}/full`),
      );
    },
  ));

it("reports a partial chat media delivery when the same image is sent twice and the second ownership write fails", () =>
  withOpenClawTestState({ label: "talk-consult-media-record-partial-duplicate" }, async (state) => {
    const imagePath = path.join(state.workspaceDir, "chart.png");
    await fs.mkdir(state.workspaceDir, { recursive: true });
    await fs.writeFile(imagePath, createSolidPngBuffer(1, 1, { r: 24, g: 64, b: 128 }));
    managedRecords.fail = async (params, attach) => {
      const blocks = params.blocks ?? [];
      const first = blocks.findIndex((block) => block.type === "image");
      expect(await attach({ ...params, blocks: blocks.slice(0, first + 1) })).toBe(true);
      throw new Error("managed media record write failed");
    };

    const { chatMediaDelivery, displayContent, managedImages } = await runMediaOnlyTalkConsult(
      state,
      [{ path: imagePath }, { path: imagePath }],
    );

    expect(managedImages).toHaveLength(1);
    const [owned] = managedImages;
    const blocks = Array.isArray(displayContent) ? displayContent : [];
    expect(
      blocks
        .map((block) => asOptionalRecord(block)?.type)
        .toSorted((a, b) => String(a).localeCompare(String(b))),
    ).toEqual(["attachment_error", "image"]);
    expect(
      asOptionalRecord(blocks.find((block) => asOptionalRecord(block)?.type === "image"))?.url,
    ).toEqual(expect.stringContaining(`/${owned?.record.attachmentId}/full`));
    expect(chatMediaDelivery).toBe("partial");
  }));

it("reports a complete chat media delivery when a delivered image carries a resize warning", () =>
  withOpenClawTestState({ label: "talk-consult-media-resized" }, async (state) => {
    const imagePath = path.join(state.workspaceDir, "wide.png");
    await fs.mkdir(state.workspaceDir, { recursive: true });
    await fs.writeFile(imagePath, createSolidPngBuffer(1, 1, { r: 24, g: 64, b: 128 }));
    managedRecords.resizeWarning = true;

    const { chatMediaDelivery, displayContent, managedImages } = await runMediaOnlyTalkConsult(
      state,
      [{ path: imagePath }],
    );

    expect(managedImages).toHaveLength(1);
    expect(displayContent).toEqual(
      expect.arrayContaining([expect.objectContaining({ type: "image" })]),
    );
    expect(chatMediaDelivery).toBe("complete");
  }));

it("fails the Talk consult when the transcript database is replaced while an ownership failure is withdrawn", () =>
  withOpenClawTestState({ label: "talk-consult-media-withdraw-db-replaced" }, async (state) => {
    const imagePath = path.join(state.workspaceDir, "chart.png");
    await fs.mkdir(state.workspaceDir, { recursive: true });
    await fs.writeFile(imagePath, createSolidPngBuffer(1, 1, { r: 24, g: 64, b: 128 }));
    managedRecords.fail = (): never => {
      managedRecords.databaseReplaced = true;
      throw new Error("managed media record write failed");
    };

    await expect(
      runMediaOnlyTalkConsult(state, [{ path: imagePath }], { caption: "Here is the chart." }),
    ).rejects.toMatchObject({
      errors: expect.arrayContaining([
        expect.objectContaining({ name: "SessionTranscriptWriterClaimReboundError" }),
      ]),
    });
  }));

it("reports a complete chat media delivery when an inspected copy of the sent image is dropped", () =>
  withOpenClawTestState({ label: "talk-consult-media-inspection-copy" }, async (state) => {
    const imagePath = path.join(state.workspaceDir, "chart.png");
    const inspectedPath = path.join(state.workspaceDir, "inspected.png");
    await fs.mkdir(state.workspaceDir, { recursive: true });
    const image = createSolidPngBuffer(2, 2, { r: 24, g: 64, b: 128 });
    await fs.writeFile(imagePath, image);
    await fs.writeFile(inspectedPath, image);

    const { result, chatMediaDelivery, displayContent, managedImages } =
      await runMediaOnlyTalkConsult(state, [{ path: imagePath }], {
        inspectedImageUrls: [inspectedPath],
      });

    expect(result.payloads?.flatMap((payload) => payload.mediaUrls ?? [])).toEqual([
      imagePath,
      inspectedPath,
    ]);
    expect(managedImages).toHaveLength(1);
    expect(displayContent).toEqual([expect.objectContaining({ type: "image" })]);
    expect(chatMediaDelivery).toBe("complete");
  }));

it("reports a partial chat media delivery when one current-input image cannot be prepared", () =>
  withOpenClawTestState({ label: "talk-consult-media-prepare-partial" }, async (state) => {
    const storedPath = path.join(state.workspaceDir, "chart.png");
    await fs.mkdir(state.workspaceDir, { recursive: true });
    await fs.writeFile(storedPath, createSolidPngBuffer(1, 1, { r: 24, g: 64, b: 128 }));

    const { chatMediaDelivery, displayContent, managedImages } = await runMediaOnlyTalkConsult(
      state,
      [{ path: storedPath }, { path: path.join(state.workspaceDir, "missing.png") }],
    );

    expect(managedImages).toHaveLength(1);
    const blocks = Array.isArray(displayContent) ? displayContent : [];
    expect(blocks.map((block) => asOptionalRecord(block)?.type)).toEqual([
      "image",
      "attachment_error",
    ]);
    expect(chatMediaDelivery).toBe("partial");
  }));

it("fails the Talk consult when media authority changes while an ownership failure is withdrawn", () =>
  withOpenClawTestState({ label: "talk-consult-media-withdraw-rebound" }, async (state) => {
    const imagePath = path.join(state.workspaceDir, "chart.png");
    await fs.mkdir(state.workspaceDir, { recursive: true });
    await fs.writeFile(imagePath, createSolidPngBuffer(1, 1, { r: 24, g: 64, b: 128 }));
    const recordWrite = vi.fn((): never => {
      setRuntimeConfigSnapshot({
        ...getRuntimeConfig(),
        agents: { entries: { main: { workspace: path.join(state.workspaceDir, "moved") } } },
      });
      throw new Error("managed media record write failed");
    });
    managedRecords.fail = recordWrite;

    await expect(
      runMediaOnlyTalkConsult(state, [{ path: imagePath }], {
        caption: "Here is the chart.",
      }),
    ).rejects.toMatchObject({
      errors: expect.arrayContaining([
        expect.objectContaining({ message: "managed media record write failed" }),
        expect.objectContaining({ name: "SessionTranscriptWriterClaimReboundError" }),
      ]),
    });
    expect(recordWrite).toHaveBeenCalledOnce();
  }));

it("does not report chat media delivery when only an earlier steered input's image keeps its ownership", () =>
  withOpenClawTestState({ label: "talk-consult-media-record-partial-steered" }, async (state) => {
    const firstPath = path.join(state.workspaceDir, "first.png");
    const secondPath = path.join(state.workspaceDir, "second.png");
    await fs.mkdir(state.workspaceDir, { recursive: true });
    await fs.writeFile(firstPath, createSolidPngBuffer(1, 1, { r: 24, g: 64, b: 128 }));
    await fs.writeFile(secondPath, createSolidPngBuffer(1, 1, { r: 128, g: 64, b: 24 }));
    managedRecords.fail = async (params, attach) => {
      const blocks = params.blocks ?? [];
      const first = blocks.findIndex((block) => block.type === "image");
      expect(await attach({ ...params, blocks: blocks.slice(0, first + 1) })).toBe(true);
      throw new Error("managed media record write failed");
    };

    const { chatMediaDelivery, managedImages } = await runMediaOnlyTalkConsult(state, [
      { path: firstPath, precedingInputAnswer: true },
      { path: secondPath },
    ]);

    expect(managedImages).toHaveLength(1);
    expect(chatMediaDelivery).toBeUndefined();
  }));

it("still fails the Talk consult when media settlement fails after cancellation", () =>
  withOpenClawTestState({ label: "talk-consult-media-cancelled" }, async (state) => {
    const imagePath = path.join(state.workspaceDir, "chart.png");
    await fs.mkdir(state.workspaceDir, { recursive: true });
    await fs.writeFile(imagePath, createSolidPngBuffer(1, 1, { r: 24, g: 64, b: 128 }));
    const controller = new AbortController();
    const recordWrite = vi.fn((): never => {
      controller.abort();
      throw new Error("managed media record write failed");
    });
    managedRecords.fail = recordWrite;

    await expect(
      runMediaOnlyTalkConsult(state, [{ path: imagePath }], {
        caption: "Here is the chart.",
        abortSignal: controller.signal,
      }),
    ).rejects.toMatchObject({
      cause: expect.objectContaining({ message: "managed media record write failed" }),
    });
    expect(recordWrite).toHaveBeenCalledOnce();
  }));

it.each([
  "active control",
  "activity Stop",
  "activity access loss",
  "queued Stop",
  "queued access loss",
  "committed Stop",
  "committed access loss",
  "between attachments",
] as const)("checks Talk authority during final image settlement (%s)", (phase) =>
  withOpenClawTestState({ label: "talk-settlement" }, async (state) => {
    await fs.mkdir(state.workspaceDir, { recursive: true });
    const file = path.join(state.workspaceDir, "chart.png");
    await fs.writeFile(file, createSolidPngBuffer(1, 1, { r: 24, g: 64, b: 128 }));
    const controller = new AbortController();
    let current = true;
    let started = false;
    let activityBefore: number | undefined;
    let revokeOnActivity = false;
    const updates: string[] = [];
    const unsubscribe = onInternalSessionTranscriptUpdate((update) => {
      if (started && update.messageId === "final") {
        updates.push(update.messageId);
      }
    });
    managedRecords.fail = async (params, attach) => {
      started = true;
      if (phase === "between attachments") {
        const blocks = params.blocks ?? [];
        const split = blocks.findIndex((block) => block.type === "image") + 1;
        expect(await attach({ ...params, blocks: blocks.slice(0, split) })).toBe(true);
        current = false;
        return attach({ ...params, blocks: blocks.slice(split) });
      }
      const write = attach(params);
      if (phase === "active control" || phase.startsWith("activity")) {
        await write;
        const { entry } = await loadSessionEntryAsync("agent:main:main", { agentId: "main" });
        assert(entry);
        activityBefore = entry.updatedAt;
        revokeOnActivity = phase !== "active control";
        return write;
      }
      if (phase.startsWith("committed")) {
        await write;
      }
      if (phase.endsWith("Stop")) {
        controller.abort();
      }
      if (phase.endsWith("access loss")) {
        current = false;
      }
      return write;
    };
    try {
      const media =
        phase === "between attachments" ? [{ path: file }, { path: file }] : [{ path: file }];
      const run = runMediaOnlyTalkConsult(state, media, {
        abortSignal: controller.signal,
        assertCurrent: () => {
          if (revokeOnActivity) {
            revokeOnActivity = false;
            queueMicrotask(() => {
              if (phase === "activity Stop") {
                controller.abort();
              } else {
                current = false;
              }
            });
          }
          if (!current) {
            throw new Error("Talk access withdrawn");
          }
        },
      });
      if (phase === "active control") {
        expect((await run).chatMediaDelivery).toBe("complete");
      } else {
        await expect(run).rejects.toBeDefined();
      }
      expect(started).toBe(true);
      const records = await listManagedImageRecordEntries({ sessionKey: "agent:main:main" });
      const owned = records.filter(({ record }) => record.messageId === "final");
      expect(owned).toHaveLength(phase.startsWith("queued") ? 0 : 1);
      expect(updates).toEqual(phase === "active control" ? ["final"] : []);
      const sessionKey = "agent:main:main";
      const { storePath, entry } = await loadSessionEntryAsync(sessionKey, { agentId: "main" });
      if (phase === "active control" || phase.startsWith("activity")) {
        assert(activityBefore !== undefined);
        expect(entry?.sessionId).toBe("talk-media-session");
        if (phase === "active control") {
          expect(entry?.updatedAt).toBeGreaterThan(activityBefore);
        } else {
          expect(entry?.updatedAt).toBe(activityBefore);
        }
      }
      const row = loadTranscriptEventsSync({
        sessionKey,
        storePath,
        agentId: "main",
        sessionId: "talk-media-session",
      })
        .map(asOptionalRecord)
        .find((event) => event?.id === "final");
      const display = asOptionalRecord(row?.message)?.openclawDisplayContent;
      expect(display).toHaveLength(media.length);
      for (const { record } of owned) {
        expect(display).toContainEqual(
          expect.objectContaining({
            type: "image",
            url: expect.stringContaining(`/${record.attachmentId}/full`),
          }),
        );
      }
      if (owned.length < media.length) {
        expect(display).toContainEqual(
          expect.objectContaining({
            type: "attachment_error",
            attachment: expect.objectContaining({ code: "delivery-failed" }),
          }),
        );
      }
    } finally {
      unsubscribe();
    }
  }),
);
