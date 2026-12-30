import fs from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import { expectDefined } from "@openclaw/normalization-core/expect";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { afterAll, expect, it, vi } from "vitest";
import { createFixtureLifetime } from "../../../test/helpers/fixture-lifetime.js";
import {
  closeHttpServer,
  listenLoopback,
} from "../../../test/helpers/gateway-integration-fixtures.js";
import { createDeferred } from "../../../test/helpers/promise.js";
import { createEmbeddedAttemptTranscriptLifecycle } from "../../agents/embedded-agent-runner/run/attempt-transcript-lifecycle.js";
import { runAgentHarnessBeforeMessageWriteHook } from "../../agents/harness/hook-helpers.js";
import { buildAssistantMessage, buildUsageWithNoCost } from "../../agents/stream-message-shared.js";
import { setReplyPayloadMetadata } from "../../auto-reply/reply-payload.js";
import { createReplyDispatcher } from "../../auto-reply/reply/reply-dispatcher.js";
import { setRuntimeConfigSnapshot } from "../../config/runtime-snapshot.js";
import {
  appendTranscriptMessageSync,
  loadTranscriptEventsSync,
  publishTranscriptUpdate,
  readActiveTranscriptEntryAnchor,
  replaceSessionEntry,
  rewriteTranscriptMessageAtAnchor,
} from "../../config/sessions/session-accessor.js";
import * as sessionEntryReadFacts from "../../config/sessions/session-entry-read-facts.js";
import * as messageRewrite from "../../config/sessions/session-message-rewrite.js";
import {
  SessionTranscriptWriterClaimReboundError,
  withOwnedSessionTranscriptWrites,
} from "../../config/sessions/transcript-write-context.js";
import { racePromiseWithAbortSignal } from "../../infra/abort-signal.js";
import { SqliteWorkerError } from "../../infra/sqlite-worker-contract.js";
import * as mediaFetch from "../../media/fetch.js";
import * as outbound from "../../media/outbound-attachment.js";
import {
  disposeStoreRemoteFixtures,
  withStoreRemoteFixture,
  wrapStoreSaveRemoteMedia,
} from "../../media/store-network.test-support.js";
import * as hookRunnerGlobal from "../../plugins/hook-runner-global.js";
import { createHookRunnerWithRegistry } from "../../plugins/hooks.test-fixtures.js";
import {
  attachSessionTranscriptRunId,
  onInternalSessionTranscriptUpdate,
  type InternalSessionTranscriptUpdate,
} from "../../sessions/transcript-events.js";
import {
  drainGlobalSingletonLifecycleState,
  readGlobalSingleton,
} from "../../shared/global-singleton.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { projectChatDisplayMessages } from "../chat-display-projection.js";
import { cleanupManagedOutgoingMediaRecords } from "../managed-image-attachments.js";
import { listManagedImageRecordEntries } from "../managed-image-record-store.js";
import { loadSessionEntryAsync } from "../session-entry-load.test-support.js";
import { projectTranscriptEntryMessage } from "../session-transcript-entry-message.js";
import { createReplyDispatch } from "./chat-send-reply-dispatch.test-support.js";
import * as chatTranscriptPersistence from "./chat-transcript-persistence.js";

const PNG_BYTES = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=",
  "base64",
);
const MEDIA_URL = "https://media.example.test/11111111-1111-4111-8111-111111111111";
const textBlock = (text: string) => ({ type: "text" as const, text });
const outgoingImage = (extra: Record<string, unknown> = {}) =>
  expect.objectContaining({
    type: "image",
    url: expect.stringContaining("/api/chat/media/outgoing/"),
    ...extra,
  });
const displayBlocks = (messages: ReturnType<typeof projectChatDisplayMessages>) =>
  messages.flatMap((row) => (Array.isArray(row.content) ? row.content : [])).map(asOptionalRecord);
const signedText = (text: string, id: string, phase: string) => ({
  ...textBlock(text),
  textSignature: JSON.stringify({ v: 1, id, phase }),
});

afterAll(disposeStoreRemoteFixtures);

it.for([
  "image",
  "cache-miss",
  "worktree",
  "hook-boundaries",
  "file-link",
  "sender-denied",
  "document",
  "revoked",
  "aborted",
  "completion",
  "mixed-text",
  "mixed-media",
  "unrelated-rewrite",
  "target-rewrite",
  "gc-during-preparation",
  "gc-with-publication-failure",
  "gc-with-revocation-after-commit",
  "gc-with-unknown-commit",
] as const)("materializes authored progress media with %s semantics", async (scenario, test) => {
  const fixture = createFixtureLifetime();
  test.onTestFinished(() => fixture.cleanup());
  const body = withOpenClawTestState({ label: "commentary-media" }, async (state) => {
    test.signal.throwIfAborted();
    const fetchedUrls: string[] = [];
    let requestCount = 0;
    const requestsStarted = createDeferred();
    const abortedResponseClosed = createDeferred<boolean>();
    const abortController = new AbortController();
    const imageResponse = createDeferred();
    const gcDuringPreparation = scenario.startsWith("gc-");
    const revoked = scenario === "revoked";
    const aborted = scenario === "aborted";
    const targetRewrite = scenario === "target-rewrite";
    const wait = <T>(promise: Promise<T>) => racePromiseWithAbortSignal(promise, test.signal);
    const upstream = http.createServer((_request, response) => {
      requestCount += 1;
      if (requestCount === mediaUrls.length) {
        requestsStarted.resolve();
      }
      const send = () => {
        response.writeHead(200, {
          "content-type": scenario === "document" ? "application/pdf" : "image/png",
        });
        response.end(scenario === "document" ? Buffer.from("%PDF-1.7\nfixture\n%%EOF") : PNG_BYTES);
      };
      if ((revoked || aborted || gcDuringPreparation) && requestCount === 1) {
        send();
      } else if (aborted) {
        response.writeHead(200, { "content-type": "image/png" });
        response.write(PNG_BYTES.subarray(0, 16));
        response.on("close", () => {
          abortedResponseClosed.resolve(!response.writableFinished);
        });
      } else {
        void imageResponse.promise.then(send);
      }
    });
    const fixtureUrl = `${await listenLoopback(upstream)}/11111111-1111-4111-8111-111111111111`;
    const mediaUrl = MEDIA_URL;
    const worktree = state.statePath("worktrees", "project");
    const relativeImage = "./proof/relative.png";
    const absoluteImage = path.join(worktree, "proof", "absolute.png");
    const siblingImage = state.statePath("worktrees", "other", "private.png");
    const fileLink = scenario === "file-link";
    const hookBoundaries = scenario === "hook-boundaries";
    using reads = hookBoundaries
      ? vi.spyOn(outbound, "resolveOutboundAttachmentFromUrl")
      : undefined;
    const localMedia = scenario === "worktree" || scenario === "sender-denied" || hookBoundaries;
    const remoteFree = localMedia || fileLink;
    if (localMedia) {
      const files = hookBoundaries
        ? [
            "art/cover",
            "other/detail.png",
            "art/cover other/detail.png",
            "hook/added.png",
            "private/cover",
            "private/detail.png",
            "first/cover",
            "last/detail.png",
            "progress/cover progress/extra.png",
            "progress/cover",
            "progress/extra.png",
            "joined/cover joined/detail.png",
            "joined/cover",
            "joined/detail.png",
            "retained/First Album/photo.png",
            "injected/extra.png",
            "art/one.png",
            "other/two.png",
            "album/one.png or album/two.png",
          ].map((file) => path.join(worktree, file))
        : [absoluteImage, path.join(worktree, relativeImage), siblingImage];
      for (const file of files) {
        await fs.mkdir(path.dirname(file), { recursive: true });
        await fs.writeFile(file, PNG_BYTES);
      }
    }
    const pageLink = `[Page](file://${path.join(state.workspaceDir, "hello.html")})`;
    if (fileLink) {
      await fs.mkdir(state.workspaceDir, { recursive: true });
      await fs.writeFile(path.join(state.workspaceDir, "hello.html"), "<h1>Hi</h1>\n");
    }
    const mediaUrls = localMedia
      ? [absoluteImage, relativeImage, siblingImage]
      : revoked || aborted || gcDuringPreparation
        ? [mediaUrl, `${mediaUrl}/second`]
        : [mediaUrl];
    const mixed = scenario === "mixed-text" || scenario === "mixed-media";
    const finalMediaUrl = scenario === "mixed-media" ? `${mediaUrl}/final` : undefined;
    const authoredUrls = [...mediaUrls, ...(finalMediaUrl ? [finalMediaUrl] : [])];
    const finalText = "Final result";
    const saveRemoteMedia = wrapStoreSaveRemoteMedia(mediaFetch.saveRemoteMedia);
    using remoteMedia = vi.spyOn(mediaFetch, "saveRemoteMedia");
    remoteMedia.mockImplementation((options) => {
      fetchedUrls.push(options.url);
      if (!authoredUrls.includes(options.url)) {
        throw new Error("Unexpected remote attachment in commentary fixture");
      }
      return saveRemoteMedia({ ...options, url: fixtureUrl });
    });
    const cfg = {
      agents: { entries: { main: { workspace: state.workspaceDir } } },
      ...(localMedia
        ? {
            tools: {
              fs: { workspaceOnly: true },
              ...(scenario === "sender-denied"
                ? { toolsBySender: { "id:cli": { deny: ["read"] } } }
                : {}),
            },
          }
        : {}),
    };
    setRuntimeConfigSnapshot(cfg);
    const scope = {
      agentId: "main",
      sessionId: "commentary-session",
      sessionKey: "agent:main:commentary",
      storePath: (await loadSessionEntryAsync("agent:main:commentary", { agentId: "main" }))
        .storePath,
    };
    await replaceSessionEntry(scope, {
      sessionId: scope.sessionId,
      lifecycleRevision: "initial",
      updatedAt: 1,
      ...(localMedia
        ? { spawnedCwd: worktree, spawnedBy: "agent:main:main", sessionRoot: worktree }
        : {}),
    });
    const readManaged = () => listManagedImageRecordEntries({ sessionKey: scope.sessionKey });
    expect(await readManaged()).toEqual([]);
    if (scenario === "unrelated-rewrite") {
      expect(
        appendTranscriptMessageSync(scope, {
          eventId: "unrelated-row",
          message: { role: "user", content: [{ type: "text", text: "Unrelated before" }] },
        }),
      ).toMatchObject({ ok: true });
    }
    const runId = "commentary-run";
    const commentarySettled = createDeferred();
    const warn = vi.fn(() => commentarySettled.resolve());
    let current = true;
    let admittedActive = true;
    const cleanupStarted = createDeferred();
    let cleanupSettled = false;
    const transcriptLifecycle = createEmbeddedAttemptTranscriptLifecycle({
      runId,
      sessionId: scope.sessionId,
    });
    const transcriptContext = {
      sessionTarget: scope,
      assertCommitAllowed: () => {
        if (!admittedActive) {
          throw new SessionTranscriptWriterClaimReboundError();
        }
      },
      withTranscriptWrite: transcriptLifecycle.withTranscriptWrite.bind(transcriptLifecycle),
    };
    const dispatch = createReplyDispatch(runId, {
      requesterContext: { SenderId: "cli" },
      isRunCurrent: () => current,
      abortSignal: AbortSignal.any([abortController.signal, test.signal]),
      logGateway: { warn } as never,
      session: {
        ...scope,
        backingSessionId: scope.sessionId,
        cfg,
        clientRunId: runId,
        sessionLoadOptions: { agentId: "main" },
      },
    });
    const progressText = hookBoundaries
      ? [
          "Before",
          "MEDIA:art/cover other/detail.png",
          'MEDIA:"private/cover private/detail.png"',
          'MEDIA:"first/cover" last/detail.png',
          "MEDIA:progress/cover progress/extra.png",
          'MEDIA:"joined/cover joined/detail.png"',
          'MEDIA:"retained/First Album/photo.png"',
          "MEDIA:art/one.png and other/two.png",
          "MEDIA:album/one.png or album/two.png",
          "After",
        ].join("\n")
      : fileLink
        ? `${pageLink} [Gone](file://${path.join(state.workspaceDir, "gone.pdf")})`
        : `Before\n${mediaUrls.map((url) => `MEDIA:${url}`).join("\n")}\nAfter`;
    const content = [
      signedText(progressText, "progress-image", "commentary"),
      {
        type: "toolCall" as const,
        id: "inspect-next",
        name: "read",
        arguments: { path: "next.ts" },
      },
      ...(mixed
        ? [
            signedText(
              finalMediaUrl ? `${finalText}\nMEDIA:${finalMediaUrl}` : finalText,
              "final-result",
              "final_answer",
            ),
          ]
        : []),
    ];
    const hookSpy =
      scenario === "image" || hookBoundaries
        ? vi.spyOn(hookRunnerGlobal, "getGlobalHookRunner").mockReturnValue(
            createHookRunnerWithRegistry([
              {
                hookName: "before_message_write",
                handler: (event: unknown) => {
                  const message = asOptionalRecord(asOptionalRecord(event)?.message);
                  if (message?.role === "assistant" && Array.isArray(message.content)) {
                    const first = asOptionalRecord(message.content[0]);
                    if (first?.type === "text" && typeof first.text === "string") {
                      first.text = hookBoundaries
                        ? first.text
                            .replace("art/cover ", "")
                            .replace("Album/photo.png", "Album/photo.png injected/extra.png")
                            .replaceAll('"', "")
                            .replace(
                              "MEDIA:progress/cover progress/extra.png",
                              'MEDIA:"progress/cover progress/extra.png"',
                            ) + "\nMEDIA:hook/added.png"
                        : first.text + "\nMEDIA:https://media.example.test/hook-added";
                    }
                  }
                },
              },
            ]).runner,
          )
        : undefined;
    const readMessages = () =>
      loadTranscriptEventsSync(scope)
        .map(asOptionalRecord)
        .filter((entry) => entry?.type === "message");
    const readEvent = (messageId = "progress-row") =>
      expectDefined(
        readMessages().find((entry) => entry?.id === messageId),
        "persisted commentary row",
      );
    const readMessage = () =>
      expectDefined(asOptionalRecord(readEvent().message), "assistant message");
    const readDisplayed = () => {
      const anchor = expectDefined(
        readActiveTranscriptEntryAnchor({ ...scope, entryId: "progress-row" }),
        "committed transcript anchor",
      );
      return projectChatDisplayMessages(
        [projectTranscriptEntryMessage(readEvent(), anchor.rawSeq)],
        { includeCommentaryFallbacks: true },
      );
    };
    let rewriteUpdate: InternalSessionTranscriptUpdate | undefined;
    const stopUpdates = onInternalSessionTranscriptUpdate((update) => {
      if (
        update.target?.sessionId === scope.sessionId &&
        update.messageId === "progress-row" &&
        update.message === undefined
      ) {
        rewriteUpdate = update;
        commentarySettled.resolve();
      }
    });
    const listeners = readGlobalSingleton(
      Symbol.for("openclaw.internalSessionTranscriptListeners"),
    );
    if (!(listeners instanceof Set)) {
      throw new Error("Transcript listener registry is unavailable");
    }
    const listenersBefore = listeners.size;
    let run: Promise<void> | undefined;
    let expectedContent: unknown;
    const expectMaterialized = () => {
      expect(readMessage()).toHaveProperty("openclawDisplayContent");
      expect(readMessage()).toMatchObject({ content: expectedContent, stopReason: "toolUse" });
    };
    const rewrite = messageRewrite.rewritePreparedTranscriptMessageAtAnchor;
    const rewriteSpy =
      scenario === "gc-with-revocation-after-commit" || scenario === "gc-with-unknown-commit"
        ? vi
            .spyOn(messageRewrite, "rewritePreparedTranscriptMessageAtAnchor")
            .mockImplementation(async (...args) => {
              const result = await rewrite(...args);
              if (scenario === "gc-with-unknown-commit") {
                throw new SqliteWorkerError(
                  "Synthetic uncertain commentary rewrite",
                  "outcome-unknown",
                );
              }
              current = false;
              return result;
            })
        : undefined;
    const publicationSpy =
      scenario === "gc-with-publication-failure"
        ? vi
            .spyOn(chatTranscriptPersistence, "publishAssistantTranscriptRewrite")
            .mockRejectedValueOnce(new Error("Synthetic commentary publication failure"))
        : undefined;
    const retainedFactsSpy =
      scenario === "cache-miss"
        ? vi
            .spyOn(sessionEntryReadFacts, "readRetainedSessionEntryFacts")
            .mockReturnValue(undefined)
        : undefined;
    const publishCommentary = async () => {
      try {
        dispatch.captureAgentTranscriptStart();
        const message = runAgentHarnessBeforeMessageWriteHook({
          message: attachSessionTranscriptRunId(
            buildAssistantMessage({
              model: { api: "openai-responses", provider: "openai", id: "gpt-5.6-luna" },
              content,
              stopReason: "toolUse",
              usage: buildUsageWithNoCost({}),
            }),
            runId,
          ),
          prepareAssistantTranscriptMessage: dispatch.prepareAssistantTranscriptMessage,
        });
        if (message?.role !== "assistant") {
          throw new Error("Expected prepared assistant");
        }
        expectedContent = structuredClone(message.content);
        appendTranscriptMessageSync(scope, { eventId: "progress-row", message });
        await publishTranscriptUpdate(scope, {
          message: hookBoundaries ? readMessage() : message,
          messageId: "progress-row",
          runId,
        });
        if (scenario === "cache-miss") {
          return;
        }
        if (!remoteFree) {
          await wait(Promise.race([requestsStarted.promise, commentarySettled.promise]));
        }
        expect(warn).not.toHaveBeenCalled();
        expect(requestCount).toBe(remoteFree ? 0 : mediaUrls.length);
        if (scenario === "completion") {
          return;
        }
        if (gcDuringPreparation) {
          expect(readMessage()).not.toHaveProperty("openclawDisplayContent");
          const preparedEntries = await readManaged();
          expect(preparedEntries).toHaveLength(1);
          await cleanupManagedOutgoingMediaRecords();
          expect(await readManaged()).toEqual(preparedEntries);
          for (const { record } of preparedEntries) {
            const { mediaRoot, mediaSubdir, mediaId } = record.original;
            expect(await fs.readFile(path.join(mediaRoot, mediaSubdir, mediaId))).toEqual(
              PNG_BYTES,
            );
          }
        }
        if (aborted) {
          current = false;
          abortController.abort();
          return;
        }
        if (revoked) {
          current = false;
        }
        if (scenario === "unrelated-rewrite" || targetRewrite) {
          const messageId = scenario === "unrelated-rewrite" ? "unrelated-row" : "progress-row";
          const anchor = expectDefined(
            readActiveTranscriptEntryAnchor({ ...scope, entryId: messageId }),
            "rewrite target",
          );
          const rewritten = await rewriteTranscriptMessageAtAnchor(anchor, (value) => {
            const targetMessage = expectDefined(asOptionalRecord(value), "rewrite message");
            return {
              ...targetMessage,
              content: [textBlock("Rewritten while loading")],
            };
          });
          expect(rewritten).not.toBeNull();
          expect(rewritten?.generation).not.toBe(anchor.generation);
        }
        imageResponse.resolve();
        if (revoked || targetRewrite || rewriteSpy) {
          return;
        }
        await wait(commentarySettled.promise);
        expectMaterialized();
        if (!publicationSpy) {
          expect(rewriteUpdate).toBeDefined();
        }
        const displayed = readDisplayed();
        const blocks = displayBlocks(displayed);
        const displayedMedia = blocks.filter(
          (block) => block?.type === "image" || block?.type === "attachment",
        );
        if (hookBoundaries) {
          expect(asOptionalRecord(readMessage().openclawDelivery)?.mediaUrls).toEqual([
            "art/cover other/detail.png",
            "private/cover private/detail.png",
            "first/cover",
            "last/detail.png",
            "progress/cover progress/extra.png",
            "joined/cover joined/detail.png",
            "retained/First Album/photo.png",
            "art/one.png and other/two.png",
            "album/one.png or album/two.png",
          ]);
          expect(reads?.mock.calls.map(([file]) => path.relative(worktree, file))).toEqual([
            "other/detail.png",
            "private/cover private/detail.png",
            "first/cover",
            "last/detail.png",
            "progress/cover",
            "progress/extra.png",
            "joined/cover joined/detail.png",
            "retained/First Album/photo.png",
            "art/one.png",
            "other/two.png",
            "album/one.png",
            "album/two.png",
            "album/one.png or album/two.png",
          ]);
          expect(blocks.filter((block) => block?.type !== "toolCall")).toEqual([
            textBlock("Before"),
            outgoingImage(),
            expect.objectContaining({ type: "attachment_error" }),
            outgoingImage(),
            outgoingImage(),
            outgoingImage(),
            outgoingImage(),
            outgoingImage(),
            outgoingImage(),
            textBlock("MEDIA:injected/extra.png"),
            outgoingImage(),
            outgoingImage(),
            textBlock("and"),
            outgoingImage(),
            textBlock("After"),
            textBlock("MEDIA:hook/added.png"),
          ]);
        } else {
          expect(displayedMedia).toHaveLength(
            scenario === "sender-denied" || fileLink
              ? 0
              : scenario === "worktree" || gcDuringPreparation
                ? 2
                : 1,
          );
        }
        if (fileLink) {
          expect(blocks.filter((block) => block?.type !== "toolCall")).toEqual([
            textBlock(pageLink),
            {
              type: "attachment_error",
              attachment: {
                code: "file-not-found",
                kind: "document",
                label: "gone.pdf",
                mimeType: "application/pdf",
              },
            },
          ]);
        }
        if (scenario === "sender-denied") {
          const failures = blocks.filter((block) => block?.type === "attachment_error");
          expect(failures).toHaveLength(3);
          expect(await readManaged()).toEqual([]);
        }
        if (scenario === "worktree") {
          expect(blocks).toContainEqual({
            type: "attachment_error",
            attachment: {
              code: "delivery-failed",
              kind: "image",
              label: "private.png",
              mimeType: "image/png",
            },
          });
          expect(displayedMedia).toEqual([outgoingImage(), outgoingImage()]);
          expect(await fs.readFile(absoluteImage)).toEqual(PNG_BYTES);
        }
        if (scenario === "image") {
          expect(displayed).toContainEqual(
            expect.objectContaining({
              content: [
                textBlock("Before"),
                outgoingImage({ mimeType: "image/png" }),
                textBlock("After"),
                textBlock("MEDIA:https://media.example.test/hook-added"),
              ],
            }),
          );
          expect(fetchedUrls).toEqual([mediaUrl]);
        }
        if (scenario === "document") {
          expect(displayedMedia[0]).toMatchObject({
            type: "attachment",
            attachment: { kind: "document", mimeType: "application/pdf" },
          });
        }
        if (mixed) {
          const replies = createReplyDispatcher(dispatch.dispatcherOptions);
          replies.sendFinalReply(
            setReplyPayloadMetadata(
              { text: finalText, ...(finalMediaUrl ? { mediaUrls: [finalMediaUrl] } : {}) },
              {
                assistantMessageIndex: 1,
                ...(finalMediaUrl ? { assistantTranscriptMediaUrls: [finalMediaUrl] } : {}),
              },
            ),
          );
          replies.markComplete();
          await replies.waitForIdle();
          expect(dispatch.deliveredReplies).toHaveLength(1);
        } else {
          expect(dispatch.deliveredReplies).toEqual([]);
        }
        expect(readMessages()).toHaveLength(scenario === "unrelated-rewrite" ? 2 : 1);
      } finally {
        if (scenario !== "completion") {
          imageResponse.resolve();
        }
        cleanupStarted.resolve();
        await transcriptLifecycle.beginCleanup();
        admittedActive = false;
        await transcriptLifecycle.dispose();
        cleanupSettled = true;
      }
    };
    try {
      run = withStoreRemoteFixture({ url: fixtureUrl }, () =>
        dispatch.runAgentMediaTranscript({ run: async (operation) => operation() }, () =>
          withOwnedSessionTranscriptWrites(transcriptContext, publishCommentary),
        ),
      );
      void run.catch(() => {});
      if (scenario === "completion") {
        await wait(Promise.race([cleanupStarted.promise, run]));
        await nextTurn();
        expect(cleanupSettled).toBe(false);
        imageResponse.resolve();
      }
      await run;
      if (gcDuringPreparation) {
        await cleanupManagedOutgoingMediaRecords({
          nowMs: Date.now() + 7 * 24 * 60 * 60 * 1000,
        });
        const entries = await readManaged();
        expect(entries).toHaveLength(2);
        for (const { record } of entries) {
          expect(record).toMatchObject({ messageId: "progress-row", retentionClass: "history" });
          const { mediaRoot, mediaSubdir, mediaId } = record.original;
          expect(await fs.readFile(path.join(mediaRoot, mediaSubdir, mediaId))).toEqual(PNG_BYTES);
        }
      }
      if (aborted) {
        expect(await wait(abortedResponseClosed.promise)).toBe(true);
        expect(cleanupSettled).toBe(true);
      }
      if (mixed) {
        expect(readMessage()).toMatchObject({ content: expectedContent });
        expect(readMessages()).toHaveLength(1);
        const finalContent = displayBlocks(readDisplayed());
        expect(finalContent.filter((block) => block?.type === "image")).toHaveLength(
          finalMediaUrl ? 2 : 1,
        );
        expect(
          finalContent.filter((block) => block?.type === "text").map((block) => block?.text),
        ).toEqual(["Before", "After", finalText]);
        expect(fetchedUrls).toEqual(authoredUrls);
      }
      if (scenario === "completion" || scenario === "cache-miss") {
        expect(cleanupSettled).toBe(true);
        expectMaterialized();
        expect(requestCount).toBe(1);
        expect(readDisplayed().flatMap((row) => row.content ?? [])).toContainEqual(
          expect.objectContaining({ type: "image" }),
        );
      }
      if (scenario === "unrelated-rewrite") {
        expect(readEvent("unrelated-row").message).toMatchObject({
          content: [textBlock("Rewritten while loading")],
        });
      }
      if (revoked || aborted || targetRewrite) {
        expect(readMessage()).not.toHaveProperty("openclawDisplayContent");
        expect(await fs.readdir(state.statePath("media", "outgoing", "originals"))).toEqual([]);
        expect(await readManaged()).toEqual([]);
        if (targetRewrite) {
          expect(readMessage().content).toEqual([textBlock("Rewritten while loading")]);
        }
      }
      if (scenario === "gc-with-unknown-commit") {
        expect(rewriteUpdate).toBeUndefined();
        expect(warn).toHaveBeenCalledExactlyOnceWith(
          expect.stringContaining("Synthetic uncertain commentary rewrite"),
        );
      } else if (publicationSpy) {
        expect(warn).toHaveBeenCalledExactlyOnceWith(
          expect.stringContaining("Synthetic commentary publication failure"),
        );
      } else {
        expect(warn).not.toHaveBeenCalled();
      }
    } finally {
      imageResponse.resolve();
      if (aborted || test.signal.aborted) {
        upstream.closeAllConnections();
      }
      await run?.catch(() => {});
      expect.soft(listeners.size).toBe(listenersBefore);
      stopUpdates();
      await closeHttpServer(upstream);
      hookSpy?.mockRestore();
      publicationSpy?.mockRestore();
      rewriteSpy?.mockRestore();
      retainedFactsSpy?.mockRestore();
      await drainGlobalSingletonLifecycleState();
    }
  });
  await fixture.track(body);
});
