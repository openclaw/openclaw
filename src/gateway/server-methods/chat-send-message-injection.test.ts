/** Covers the injection-start admission fence and steer finalize audit honesty. */
import fs from "node:fs/promises";
import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core";
import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { createPdfFixture } from "../../../extensions/document-extract/document-extractor.test-support.js";
import { createSolidPngBuffer } from "../../../test/helpers/image-fixtures.js";
import {
  awaitGateBeforeSettlement,
  createDeferred,
  withinTest,
} from "../../../test/helpers/promise.js";
import { createTestOperatorAuthority } from "../../agents/admitted-run-context.test-support.js";
import { materializeProviderContext } from "../../agents/embedded-agent-runner/run/images.js";
import { bindReplyInputChannel } from "../../agents/harness/host-private-capabilities.js";
import { resolveRequesterPrincipalKey } from "../../agents/requester-origin.js";
import { createTestSession } from "../../agents/sessions/agent-session-loop-correctness.test-support.js";
import { resolveCurrentTurnImages } from "../../auto-reply/reply/current-turn-images.js";
import { emitInboundMessageAuditTerminal } from "../../auto-reply/reply/dispatch-from-config.audit.js";
import { buildPersistedMediaImageLayout } from "../../auto-reply/reply/get-reply-run-helpers.js";
import { createQueueTestRun } from "../../auto-reply/reply/queue.test-helpers.js";
import { enqueueFollowupRun } from "../../auto-reply/reply/queue/enqueue.js";
import { resolveInboundReplyToolAuthorityOverlay } from "../../auto-reply/reply/reply-tool-authority.js";
import {
  bindRequesterProfile,
  transferRequesterProfile,
} from "../../auto-reply/requester-profile.js";
import type { RuntimeMsgContext } from "../../auto-reply/templating.js";
import {
  recordSessionParticipant,
  updateSessionEntry,
} from "../../config/sessions/session-accessor.js";
import { upsertSessionEntryCore } from "../../config/sessions/session-accessor.sqlite-entry.js";
import { logMessageProcessed } from "../../logging/diagnostic.js";
import { applyMediaUnderstanding } from "../../media-understanding/apply.js";
import {
  replyMessageInjectionTargetOwner,
  type ReplyBackendMessageInjectionV2,
} from "../../sessions/session-controller.contracts.js";
import {
  beginReplyMessageInjectionTarget,
  createReplyOperation,
  bindSessionControllerSourceTurnId,
  captureReplyMessageInjectionTarget,
  finalizeReplyMessageInjectionAttempt,
  type ReplyMessageInjectionAttempt,
  type ReplyMessageInjectionTarget,
} from "../../sessions/session-controller.js";
import { captureSessionTarget } from "../../sessions/session-controller.lifecycle.js";
import {
  bindSessionControllerSource,
  captureSessionControllerSourceSettlement,
  reserveSessionControllerSource,
  retireSessionControllerInput,
} from "../../sessions/session-controller.mailbox.js";
import { prepareReplyMessageContinuation } from "../../sessions/session-controller.message-join.js";
import type { RpcSourceRef } from "../../sessions/session-controller.rpc-sources.js";
import { sendSessionControllerSteer } from "../../sessions/session-controller.steer.js";
import { prepareSessionParticipantInput } from "../../sessions/session-participant-input.js";
import { createUserTurnTranscriptRecorder } from "../../sessions/user-turn-transcript.js";
import { createTestUserTurnTranscriptTarget } from "../../sessions/user-turn-transcript.test-support.js";
import { createDeferredCore } from "../../shared/deferred.js";
import { resolveOpenClawAgentSqlitePath } from "../../state/openclaw-agent-db.paths.js";
import { observeMainThreadSql } from "../../test-utils/main-thread-sql-spies.test-support.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { setGatewayDedupeEntry } from "../agent-turn/agent-job.js";
import type { ChatImageContent } from "../chat-attachments.js";
import { broadcastChatError, broadcastChatFinal } from "./chat-broadcast.js";
import {
  createChatSendMessageInjectionStarter,
  finalizeAcceptedChatSendMessageInjection,
  prepareChatSendSteerDocumentContext,
} from "./chat-send-message-injection.js";
import { prepareTurn } from "./chat-send-user-turn-family.test-support.js";
import { applyChatSendManagedMedia } from "./chat-send-user-turn.js";
import type { GatewayRequestContext } from "./types.js";

vi.mock("../../auto-reply/reply/dispatch-from-config.audit.js", () => ({
  emitInboundMessageAuditTerminal: vi.fn(),
}));
vi.mock(
  import("../../sessions/session-controller.message-injection.js"),
  async (importOriginal) => {
    const actual = await importOriginal();
    return {
      ...actual,
      beginReplyMessageInjectionTarget: vi.fn<typeof actual.beginReplyMessageInjectionTarget>(),
      finalizeReplyMessageInjectionAttempt:
        vi.fn<typeof actual.finalizeReplyMessageInjectionAttempt>(),
    };
  },
);
// mock-isolation: a prepared same-requester join needs a full continuation
// owner; the test supplies its result and keeps the real admission comparison.
vi.mock(import("../../sessions/session-controller.message-join.js"), async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    prepareReplyMessageContinuation: vi.fn(actual.prepareReplyMessageContinuation),
  };
});
vi.mock("../../auto-reply/reply/message-received-hooks.js", () => ({
  emitMessageReceivedHooks: vi.fn(),
}));
vi.mock("../../config/sessions/session-accessor.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../config/sessions/session-accessor.js")>()),
  updateSessionEntry: vi.fn(async () => undefined),
  recordSessionParticipant: vi.fn(async () => null),
}));
vi.mock("../../logging/diagnostic.js", () => ({
  logMessageProcessed: vi.fn(),
  logMessageReceived: vi.fn(),
}));
vi.mock("../../plugins/hook-runner-global.js", () => ({
  getGlobalHookRunner: vi.fn(() => undefined),
}));
vi.mock("./chat-broadcast.js", () => ({
  broadcastChatFinal: vi.fn(),
  broadcastChatError: vi.fn(),
}));
vi.mock(import("../agent-turn/agent-job.js"), async (importOriginal) => ({
  ...(await importOriginal()),
  setGatewayDedupeEntry: vi.fn(),
}));
vi.mock("../../auto-reply/reply/queue/settings-runtime.js", () => ({
  resolveQueueSettings: vi.fn(() => ({})),
}));
// mock-isolation: Injection fixtures provide owner authority without command-owner database admission.
vi.mock("../../auto-reply/command-auth.js", () => ({
  resolveCommandAuthorizationAsync: vi.fn(() => ({ senderIsOwner: true })),
}));
vi.mock("../../auto-reply/reply/reply-tool-authority.js", () => ({
  resolveInboundReplyToolAuthorityOverlay: vi.fn(() => ({})),
}));

const {
  beginReplyMessageInjectionTarget: beginActualReplyMessageInjectionTarget,
  finalizeReplyMessageInjectionAttempt: finalizeActualReplyMessageInjectionAttempt,
} = await vi.importActual<typeof import("../../sessions/session-controller.message-injection.js")>(
  "../../sessions/session-controller.message-injection.js",
);
const actualToolAuthority = await vi.importActual<
  typeof import("../../auto-reply/reply/reply-tool-authority.js")
>("../../auto-reply/reply/reply-tool-authority.js");

function makeParams() {
  const context = {
    logGateway: { warn: vi.fn() },
    chatRunState: { hasAbortMarker: () => true },
    dedupe: new Map(),
  } as unknown as GatewayRequestContext;
  return {
    context,
    ctx: { Provider: "dashboard", From: "user", To: "user", Body: "steer" },
    attempt: {},
    persistUserTurnTranscriptBestEffort: vi.fn(async () => undefined),
    session: {
      agentId: "main",
      cfg: {},
      clientRunId: "run-1",
      entry: undefined,
      sessionKey: "agent:main:dashboard:s",
      storePath: "",
    },
    startedAt: Date.now(),
    target: {} as ReplyMessageInjectionTarget,
  } as unknown as Parameters<typeof finalizeAcceptedChatSendMessageInjection>[0];
}

function reserveTestSource(
  sessionKey: string,
  sessionId: string,
  storeScope = "/synthetic/chat-injection",
): RpcSourceRef {
  const adapter = { scope: storeScope };
  const input = reserveSessionControllerSource(sessionKey, {
    adapter,
    policy: { mode: "steer" },
    target: captureSessionTarget({
      storeScope,
      agentId: "main",
      sessionKey,
      incarnation: sessionId,
    }),
  });
  onTestFinished(() => retireSessionControllerInput(input));
  return { input, adapter };
}

function makeStarterParams(params?: { entry?: unknown; sessionKey?: string; storePath?: string }) {
  const sessionKey = params?.sessionKey ?? "agent:main:dashboard:s";
  return {
    sourceRef: reserveTestSource(sessionKey, "session-1", params?.storePath),
    // These terminal/custody fixtures exercise the legacy path without prepared authority.
    target: {
      runId: "run-1",
      [replyMessageInjectionTargetOwner]: { toolAuthorityFingerprint: undefined },
    },
    request: {
      p: {},
      rawMessage: "steer",
      supportsTaskSuggestions: false,
    },
    session: {
      agentId: "main",
      cfg: {},
      clientRunId: "run-1",
      entry: params?.entry as never,
      resolvedSessionModel: { provider: "openai", model: "test-model" },
      sessionKey,
      storePath: params?.storePath ?? "",
    },
    turn: {
      ctx: { Provider: "dashboard", From: "user", To: "user", Body: "steer" },
      isInternalTextSlashCommandTurn: false,
      replyOptionImages: [],
      replyOptionMedia: [],
    },
    imageOrder: [],
    abortSignal: new AbortController().signal,
    userTurnTranscriptRecorder: {},
    logGateway: { warn: vi.fn() },
  } as unknown as Parameters<typeof createChatSendMessageInjectionStarter>[0];
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(beginReplyMessageInjectionTarget).mockImplementation(async (target, _text, options) => {
    const admitted = options?.canAdmit?.() !== false;
    return {
      targetRunId: target.runId,
      acceptance: Promise.resolve(admitted),
      outcome: Promise.resolve(
        admitted ? { status: "accepted" } : { status: "rejected", reason: "injection_unavailable" },
      ),
    };
  });
});

describe("finalizeAcceptedChatSendMessageInjection", () => {
  it("audits a confirmed steer as completed active_run_injected", async () => {
    vi.mocked(finalizeReplyMessageInjectionAttempt).mockResolvedValueOnce({
      status: "accepted",
      outcome: { status: "accepted" },
      targetRunId: "run-1",
      aborted: false,
    });
    const params = makeParams();
    const entry = Object.freeze({ sessionId: "session-1", updatedAt: 1 });
    params.session.entry = entry;
    prepareSessionParticipantInput(params.ctx, { type: "profile", id: "profile-steerer" }, 42);
    await finalizeAcceptedChatSendMessageInjection(params);
    expect(recordSessionParticipant).toHaveBeenCalledOnce();
    expect(recordSessionParticipant).toHaveBeenCalledWith(expect.anything(), {
      identity: { type: "profile", id: "profile-steerer" },
      promptedAt: 42,
      sessionAgentId: "main",
    });

    expect(logMessageProcessed).toHaveBeenCalledWith(
      expect.objectContaining({ outcome: "completed", reason: "active_run_injected" }),
    );
    expect(emitInboundMessageAuditTerminal).toHaveBeenCalledWith(
      expect.objectContaining({
        terminal: { outcome: "completed", options: { reason: "active_run_injected" } },
      }),
    );
    expect(updateSessionEntry).toHaveBeenCalledOnce();
    expect(entry.updatedAt).toBe(1);
    expect(params.session.entry?.updatedAt).toBeGreaterThan(1);
  });

  it("reports indeterminate question input without claiming success or falling back", async () => {
    const errorMessage = "Could not confirm the question response; do not replay it.";
    vi.mocked(finalizeReplyMessageInjectionAttempt).mockResolvedValueOnce({
      status: "indeterminate",
      outcome: { status: "indeterminate", errorMessage },
      targetRunId: "backing-run",
      adoptionError: undefined,
    });
    const params = makeParams();
    params.context.chatRunState.hasAbortMarker = () => false;
    await expect(finalizeAcceptedChatSendMessageInjection(params)).resolves.toBe(true);
    expect(broadcastChatError).toHaveBeenCalledWith(
      expect.objectContaining({ runId: "run-1", errorMessage }),
    );
    expect(broadcastChatFinal).not.toHaveBeenCalled();
    expect(emitInboundMessageAuditTerminal).toHaveBeenCalledWith(
      expect.objectContaining({
        terminal: {
          outcome: "error",
          options: { reason: "question_response_indeterminate", error: errorMessage },
        },
      }),
    );
  });
});

describe("createChatSendMessageInjectionStarter admission fence", () => {
  it.for([
    { mode: "gateway", legacy: false, queued: false, document: false },
    { mode: undefined, legacy: false, queued: false, document: false },
    { mode: "gateway", legacy: true, queued: false, document: false },
    { mode: "gateway", legacy: false, queued: true, document: false },
    { mode: "gateway", legacy: false, queued: true, document: true },
  ] as const)(
    "retains the incumbent task surface ($mode, legacy=$legacy, queued=$queued, document=$document)",
    async ({ mode, legacy, queued, document }, { signal }) => {
      await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
        const entry = { sessionId: "session-1", updatedAt: 1 };
        const sessionKey = "agent:main:dashboard:task-surface";
        const storePath = resolveOpenClawAgentSqlitePath({ agentId: "main", env: state.env });
        await upsertSessionEntryCore({ agentId: "main", sessionKey, storePath }, entry);
        const operation = createReplyOperation({
          sessionKey,
          sessionId: entry.sessionId,
          resetTriggered: false,
          target: captureSessionTarget({
            storeScope: storePath,
            sessionKey,
            incarnation: entry.sessionId,
            agentId: "main",
          }),
        });
        onTestFinished(() => operation.complete());
        const params = makeStarterParams({ entry, sessionKey, storePath });
        params.request.supportsTaskSuggestions = mode !== "gateway";
        Object.assign(params.turn.ctx, {
          Provider: legacy || !mode ? "webchat" : "telegram",
          SessionKey: sessionKey,
          SenderId: "owner",
          ChatId: "owner-chat",
        });
        bindRequesterProfile(params.turn.ctx, {
          id: "task-owner",
          displayName: null,
          isCurrent: () => true,
        });
        const run = createQueueTestRun(
          { prompt: "original work" },
          {
            agentId: "main",
            agentDir: state.agentDir(),
            workspaceDir: state.workspaceDir,
            sessionKey,
            sessionId: entry.sessionId,
            messageProvider: mode ? "webchat" : "telegram",
            conversationId: "owner-chat",
            senderId: "owner",
            senderIsOwner: true,
            traceAuthorized: true,
            gitContributorProfileId: "task-owner",
            taskSuggestionDeliveryMode: mode,
          },
        );
        transferRequesterProfile(params.turn.ctx, run);
        bindReplyInputChannel(run.run, run.run.messageProvider);
        await operation.bindToolAuthoritySnapshotAsync(
          legacy
            ? actualToolAuthority.prepareReplyToolAuthority(run)
            : actualToolAuthority.prepareReplyRunToolAuthority(run, entry),
        );
        const fingerprint = await operation.bindToolAuthorityRouteAsync(run.run);
        params.session.resolvedSessionModel = { provider: run.run.provider, model: run.run.model };
        const requester = operation.requesterPrincipalKey;
        const input = params.sourceRef.input;
        let queuedMedia: typeof params.turn.ctx.media;
        const pending = queued
          ? {
              successor: reserveTestSource(sessionKey, entry.sessionId, storePath).input,
              release: createDeferred(),
              adopted: vi.fn(),
              dispatch: vi.fn(),
            }
          : undefined;
        if (pending) {
          onTestFinished(() => pending.release.resolve());
          operation.setPhase("running");
          params.target = undefined;
          params.turn.ctx.media = [{ kind: "audio" }];
          if (document) {
            const inbound = path.join(state.stateDir, "media", "inbound");
            await fs.mkdir(inbound, { recursive: true });
            const pdf = path.join(inbound, "correction.pdf");
            await fs.writeFile(
              pdf,
              createPdfFixture([
                "BT /F1 18 Tf 50 700 Td (Original document correction) Tj ET",
                "1 0 0 rg 50 50 300 500 re f",
              ]),
            );
            const prepared = prepareTurn({
              inputText: "steer",
              request: { inboundMessage: "steer" },
              session: params.session,
              attachments: {
                parsedMessage: "steer",
                imageOrder: ["inline"],
                parsedImages: [
                  {
                    type: "image",
                    mimeType: "image/png",
                    data: createSolidPngBuffer(24, 24, { r: 80, g: 130, b: 190 }).toString(
                      "base64",
                    ),
                  },
                ],
              },
            });
            params.turn.ctx.media = [];
            applyChatSendManagedMedia(
              params.turn.ctx,
              await prepared.pluginBoundMediaPromise,
              "append-missing",
            );
            params.turn.ctx.media.push(
              { path: pdf, contentType: "application/pdf", kind: "document", staged: true },
              { kind: "audio" },
            );
            params.turn.replyOptionImages = prepared.replyOptionImages;
            params.userTurnTranscriptRecorder = createUserTurnTranscriptRecorder({
              input: await prepared.readInput(),
              target: createTestUserTurnTranscriptTarget({
                agentId: "main",
                sessionKey,
                sessionId: entry.sessionId,
                storePath,
              }),
            });
            params.documentContext = await prepareChatSendSteerDocumentContext({
              steering: false,
              isInternalTextSlashCommandTurn: false,
              ctx: params.turn.ctx,
              cfg: params.session.cfg,
            });
            expect(params.documentContext).toBeUndefined();
          }
          expect(await createChatSendMessageInjectionStarter(params)()).toBeUndefined();
          const preparedMedia = document
            ? await applyMediaUnderstanding({
                ctx: params.turn.ctx,
                cfg: params.session.cfg,
                processingMode: "files-only",
              })
            : undefined;
          const preparedImages = document
            ? await resolveCurrentTurnImages({
                ctx: params.turn.ctx,
                cfg: params.session.cfg,
                images: params.turn.replyOptionImages,
                extractedFileImages: preparedMedia?.extractedFileImages,
              })
            : undefined;
          if (document) {
            expect(preparedMedia?.extractedFileImages).toHaveLength(2);
            expect(preparedImages?.images).toHaveLength(3);
          }
          for (const [source, prompt] of [
            [input, "steer"],
            [pending.successor, "later input"],
          ] as const) {
            const followup = createQueueTestRun(
              {
                prompt:
                  document && source === input
                    ? (params.turn.ctx.BodyForAgent ?? params.turn.ctx.Body ?? prompt)
                    : prompt,
                ...(document && source === input
                  ? {
                      images: preparedImages?.images,
                      imageOrder: preparedImages?.imageOrder,
                      media: params.turn.ctx.media,
                      mediaImageLayout: buildPersistedMediaImageLayout({
                        ctx: params.turn.ctx,
                        media: params.turn.ctx.media ?? [],
                        ctxMediaCount: params.turn.ctx.media?.length ?? 0,
                        imageOrder: preparedImages?.imageOrder,
                        imageSourceIndexes: preparedImages?.imageSourceIndexes,
                      }),
                    }
                  : {}),
                turnAdoptionLifecycle: { onAdopted: pending.adopted },
              },
              { agentId: "main", sessionKey, sessionId: entry.sessionId },
            );
            bindSessionControllerSource(source, followup);
            expect(
              enqueueFollowupRun(
                sessionKey,
                followup,
                { mode: "followup", debounceMs: 0 },
                "none",
                pending.dispatch,
                false,
                { storePath },
              ),
            ).toBe(true);
          }
          queuedMedia = structuredClone(input.source?.media);
          expect(await sendSessionControllerSteer(input, () => {})).toEqual({
            status: "queued",
            reason: "unavailable",
          });
          expect(input.mailbox.entries).toEqual([input, pending.successor]);
        }
        const cancel = vi.fn();
        const interrupt = vi.fn();
        const queueMessage = vi.fn<ReplyBackendMessageInjectionV2["queueMessage"]>(
          async (text, options, assertCurrent) => {
            assertCurrent();
            options?.onQueueAccepted?.(true);
            if (pending) {
              await withinTest(pending.release.promise, signal);
            }
          },
        );
        operation.attachBackend({
          kind: "embedded",
          runId: "task-owner-run",
          toolAuthorityFingerprint: fingerprint,
          taskSuggestionDeliveryMode: mode,
          supportsTranscriptCommitWait: true,
          ...(document ? { supportsQueueMessageImages: true } : {}),
          cancel,
          messageInjectionV2: {
            version: 2,
            isAvailable: () => true,
            queueMessage,
            steerNow: {
              read: () => ({ status: "available", tools: ["held_tool"] }),
              send: interrupt,
            },
          },
        });
        operation.setPhase("running");
        params.target = expectDefined(
          captureReplyMessageInjectionTarget(operation),
          "active target",
        );
        onTestFinished(() => {
          vi.mocked(resolveInboundReplyToolAuthorityOverlay).mockReset().mockReturnValue({
            senderIsOwner: true,
            disableTools: false,
            traceAuthorized: false,
          });
          vi.mocked(beginReplyMessageInjectionTarget).mockReset();
        });
        vi.mocked(resolveInboundReplyToolAuthorityOverlay).mockImplementationOnce(
          actualToolAuthority.resolveInboundReplyToolAuthorityOverlay,
        );
        vi.mocked(beginReplyMessageInjectionTarget).mockImplementationOnce(
          beginActualReplyMessageInjectionTarget,
        );
        if (pending) {
          vi.mocked(finalizeReplyMessageInjectionAttempt).mockImplementationOnce(
            finalizeActualReplyMessageInjectionAttempt,
          );
          operation.markSourceReplyDelivered();
          await expect(
            withinTest(
              Promise.all([
                sendSessionControllerSteer(input, () => {}),
                sendSessionControllerSteer(input, () => {}),
              ]),
              signal,
            ),
          ).resolves.toEqual([{ status: "accepted" }, { status: "accepted" }]);
          expect(await sendSessionControllerSteer(input, () => {})).toEqual({ status: "accepted" });
          expect(queueMessage).toHaveBeenCalledOnce();
          const [text, options] = expectDefined(queueMessage.mock.calls[0], "delivered input");
          if (document) {
            expect
              .soft(text.split("Original document correction"), "document text exactly once")
              .toHaveLength(2);
            expect.soft(options?.media, "original queued source media").toEqual(queuedMedia);
            expect
              .soft(options?.imageOrder, "inline image before extracted pages")
              .toEqual(["inline", "inline", "inline"]);
            expect
              .soft(text.indexOf("steer"))
              .toBeLessThan(text.indexOf("Original document correction"));
            expect
              .soft(options?.images?.[0], "original inline image")
              .toEqual(params.turn.replyOptionImages?.[0]);
            for (const image of options?.images?.slice(1) ?? []) {
              const png = Buffer.from(image.data, "base64");
              expect.soft(png.subarray(1, 4).toString()).toBe("PNG");
              expect.soft(png.readUInt32BE(16)).toBeGreaterThan(1);
            }
            const { session } = await createTestSession();
            onTestFinished(() => session.dispose());
            const admission = vi.spyOn(session.agent, "admitSteeringMessage");
            await session.steer(
              text,
              options?.images,
              options?.userTurnTranscriptRecorder,
              options?.media,
              options?.imageOrder,
            );
            const nativeMessage = expectDefined(
              admission.mock.calls[0]?.[0],
              "native queued message",
            );
            if (nativeMessage.role !== "user")
              throw new Error("Expected the original native user message");
            const provider = await materializeProviderContext({
              context: { messages: [nativeMessage] },
              workspaceDir: state.workspaceDir,
            });
            const content = provider.messages[0]?.content;
            expect
              .soft(
                Array.isArray(content) ? content.filter((part) => part.type === "image") : [],
                "native provider receives the original image and both PDF pages",
              )
              .toHaveLength(3);
          } else {
            expect(text).toBe("steer");
          }
          expect(options?.queueIdentity).toBe(input.instance.id);
          expect(options?.userTurnTranscriptRecorder).toBe(params.userTurnTranscriptRecorder);
          expect(cancel).not.toHaveBeenCalled();
          expect(interrupt).not.toHaveBeenCalled();
          expect(operation.abortSignal.aborted).toBe(false);
          expect(operation.sourceReplyDelivered).toBe(true);
          pending.release.resolve();
          await withinTest(input.settlement.promise, signal);
          expect(
            operation.acceptedSteeredInboundAudio,
            "queued audio must reach final delivery",
          ).toBe(true);
          expect(operation.sourceReplyDelivered).toBe(false);
          expect(pending.adopted).toHaveBeenCalledOnce();
          expect(pending.dispatch).not.toHaveBeenCalled();
          expect(input.mailbox.entries).toEqual([pending.successor]);
          expect(await sendSessionControllerSteer(input, () => {})).toEqual({ status: "settled" });
          expect(operation.requesterPrincipalKey).toBe(requester);
          expect(operation.toolAuthorityFingerprint).toBe(fingerprint);
          return;
        }
        const attempt = expectDefined(
          await createChatSendMessageInjectionStarter(params)(),
          "attempt",
        );
        await expect(attempt.outcome).resolves.toEqual(
          legacy
            ? { status: "rejected", reason: "task_suggestion_delivery_mode_mismatch" }
            : { status: "accepted" },
        );
        expect(queueMessage).toHaveBeenCalledTimes(legacy ? 0 : 1);
        expect(operation.requesterPrincipalKey).toBe(requester);
        expect(operation.toolAuthorityFingerprint).toBe(fingerprint);
      });
    },
  );

  it.for(["normal", "source canceled", "backend unavailable", "backend replaced"] as const)(
    "rechecks collaborative admission after awaited projection: %s",
    async (change, { signal }) => {
      await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
        const initial = { sessionId: "session-1", updatedAt: 1 };
        const sessionKey = `agent:main:dashboard:projection-${change.replaceAll(" ", "-")}`;
        const storePath = resolveOpenClawAgentSqlitePath({ agentId: "main", env: state.env });
        const scope = { agentId: "main", sessionKey, storePath };
        await upsertSessionEntryCore(scope, initial);
        const refusal = new Error("source canceled during projection");
        const source = new AbortController();
        let available = true;
        const entered = createDeferred();
        const resume = createDeferred();
        const operation = createReplyOperation({
          sessionKey,
          sessionId: initial.sessionId,
          target: captureSessionTarget({
            storeScope: storePath,
            sessionKey,
            incarnation: initial.sessionId,
            agentId: "main",
          }),
          resetTriggered: false,
        });
        const params = makeStarterParams({ entry: initial, sessionKey, storePath });
        params.session.cfg = { messages: { queue: { allowCollaborativeSteering: true } } };
        params.abortSignal = source.signal;
        const ownerAuthority = createTestOperatorAuthority({
          profileId: "projection-owner",
          scopes: ["operator.write"],
          gatewayAccessGrant: null,
        });
        params.operatorAuthority = createTestOperatorAuthority({
          ...ownerAuthority,
          profileId: "projection-participant",
        });
        vi.mocked(resolveInboundReplyToolAuthorityOverlay).mockReturnValueOnce({
          operatorAuthority: params.operatorAuthority,
          senderIsOwner: true,
          disableTools: false,
          traceAuthorized: false,
        });
        operation.bindToolAuthoritySnapshot({
          requesterPrincipalKey: resolveRequesterPrincipalKey({
            operatorAuthority: ownerAuthority,
          }),
          fingerprint: () => "authority",
          project: (caller) => (caller.allowCollaborativeSteering ? "authority" : "caller-policy"),
          projectAsync: async (caller) => {
            entered.resolve();
            await withinTest(resume.promise, signal);
            return caller.allowCollaborativeSteering ? "authority" : "caller-policy";
          },
        });
        operation.bindToolAuthorityRoute({ provider: "test", model: "test" });
        const queueMessage = vi.fn<ReplyBackendMessageInjectionV2["queueMessage"]>(
          async (_text, options, assertCurrent) => {
            assertCurrent();
            expect(options?.isInboundUserMessage).toBe(false);
          },
        );
        operation.attachBackend({
          kind: "embedded",
          runId: "active-run",
          supportsTranscriptCommitWait: true,
          toolAuthorityFingerprint: "authority",
          cancel() {},
          messageInjectionV2: { version: 2, isAvailable: () => available, queueMessage },
        });
        operation.setPhase("running");
        bindSessionControllerSourceTurnId(operation, "source-1");
        params.target = expectDefined(
          captureReplyMessageInjectionTarget(operation),
          "active injection target",
        );
        vi.mocked(beginReplyMessageInjectionTarget).mockImplementationOnce(
          beginActualReplyMessageInjectionTarget,
        );
        const sql = observeMainThreadSql();
        const starting = createChatSendMessageInjectionStarter(params)();
        const outcome = starting.then(
          (attempt) => ({ attempt }),
          (error: unknown) => ({ error }),
        );
        try {
          await withinTest(
            awaitGateBeforeSettlement(entered.promise, starting, "Projection did not await"),
            signal,
          );
          expect(queueMessage).not.toHaveBeenCalled();
          if (change === "source canceled") {
            source.abort(refusal);
          } else if (change === "backend unavailable") {
            available = false;
          } else if (change === "backend replaced") {
            operation.attachBackend({
              kind: "embedded",
              runId: "replacement-run",
              toolAuthorityFingerprint: "authority",
              cancel() {},
              messageInjectionV2: { version: 2, isAvailable: () => true, queueMessage },
            });
          }
          resume.resolve();
          const result = await outcome;
          sql.expectIdle();
          if (change === "source canceled") {
            expect(result).toEqual({ error: refusal });
            expect(queueMessage).not.toHaveBeenCalled();
          } else if (change === "normal") {
            if (!("attempt" in result) || !result.attempt) {
              throw new Error("Expected current authority to admit steering", {
                cause: result,
              });
            }
            await expect(result.attempt.outcome).resolves.toMatchObject({ status: "accepted" });
            expect(queueMessage).toHaveBeenCalledOnce();
          } else if (change === "backend unavailable" || change === "backend replaced") {
            if (!("attempt" in result) || !result.attempt) {
              throw new Error("Expected a rejected stale-target attempt", { cause: result });
            }
            await expect(result.attempt.acceptance).resolves.toBe(false);
            await expect(result.attempt.outcome).resolves.toEqual({
              status: "rejected",
              reason: change === "backend replaced" ? "no_active_run" : "injection_unavailable",
              ...(change === "backend unavailable" ? { runtimeReason: "turn_not_steerable" } : {}),
            });
            expect(queueMessage).not.toHaveBeenCalled();
          }
        } finally {
          resume.resolve();
          const result = await outcome;
          if ("attempt" in result) {
            await result.attempt?.outcome;
          }
          sql.restore();
          operation.complete();
        }
      });
    },
  );

  it("falls back without queuing when session execution metadata is unreadable", async () => {
    await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
      const storePath = await state.writeText(
        "agents/main/agent/openclaw-agent.sqlite",
        "unreadable session database",
      );
      const params = makeStarterParams({
        entry: { sessionId: "session-1", updatedAt: 1 },
        storePath,
      });

      await expect(createChatSendMessageInjectionStarter(params)()).resolves.toBeUndefined();
      expect(beginReplyMessageInjectionTarget).not.toHaveBeenCalled();
      expect(params.logGateway.warn).toHaveBeenCalledWith(
        "chat steering rejected; falling back to follow-up dispatch",
        expect.objectContaining({ reason: "terminal-delivery-unavailable" }),
      );
    });
  });
});

describe("gateway steer contract after the injection-start fence", () => {
  it.each([false, true, "prepared", "unsupported"] as const)(
    "keeps uncertain custody and the incumbent task-suggestion surface (%s)",
    async (statusOnly) => {
      const browser = typeof statusOnly === "string";
      const operation = createReplyOperation({
        sessionKey: "agent:main:dashboard:s",
        sessionId: "session-1",
        target: captureSessionTarget({
          storeScope: "/synthetic/chat-injection",
          sessionKey: "agent:main:dashboard:s",
          incarnation: "session-1",
          agentId: "main",
        }),
        resetTriggered: false,
      });
      onTestFinished(() => operation.complete());
      const starter = makeStarterParams();
      if (statusOnly === true) {
        starter.turn.ctx.InputProvenance = {
          kind: "internal_system",
          sourceTool: "progress_card_refresh",
        };
      }
      starter.request.supportsTaskSuggestions = browser;
      if (browser) {
        vi.mocked(prepareReplyMessageContinuation).mockResolvedValueOnce(
          statusOnly === "prepared"
            ? {
                kind: "prepared",
                fingerprint: "steer-authority",
                continuationKind: undefined,
                allowPendingUserInputAnswer: undefined,
                read: () => "steer-authority",
                prepareCurrent: async () => {},
                release() {},
              }
            : { kind: "unsupported" },
        );
      }
      const cancel = vi.fn();
      operation.bindToolAuthoritySnapshot({
        fingerprint: () => "steer-authority",
        project: () => "steer-authority",
      });
      operation.bindToolAuthorityRoute({ provider: "test", model: "test" });
      const errorMessage = "Steering receipt unavailable; do not replay this input.";
      const queueMessage = vi.fn<ReplyBackendMessageInjectionV2["queueMessage"]>(
        async (_text, options, assertCurrent) => {
          assertCurrent();
          options?.onQueueAccepted?.(true);
          return browser ? undefined : { transcriptCommit: "unconfirmed", errorMessage };
        },
      );
      operation.attachBackend({
        kind: "embedded",
        runId: "backing-run",
        supportsTranscriptCommitWait: true,
        toolAuthorityFingerprint: "steer-authority",
        cancel,
        messageInjectionV2: { version: 2, isAvailable: () => true, queueMessage },
      });
      operation.setPhase("running");
      starter.target = expectDefined(
        captureReplyMessageInjectionTarget(operation),
        "active steering target",
      );
      vi.mocked(beginReplyMessageInjectionTarget).mockImplementationOnce(
        beginActualReplyMessageInjectionTarget,
      );
      vi.mocked(finalizeReplyMessageInjectionAttempt).mockImplementationOnce(
        finalizeActualReplyMessageInjectionAttempt,
      );
      const attempt = expectDefined(
        await createChatSendMessageInjectionStarter(starter)(),
        "steering attempt",
      );
      if (browser) {
        await expect(attempt.outcome).resolves.toEqual(
          statusOnly === "prepared"
            ? { status: "accepted" }
            : { status: "rejected", reason: "task_suggestion_delivery_mode_mismatch" },
        );
        expect(queueMessage).toHaveBeenCalledTimes(statusOnly === "prepared" ? 1 : 0);
        return;
      }
      await expect(attempt.outcome).resolves.toMatchObject({
        status: "indeterminate",
        errorMessage,
      });
      await expect(attempt.acceptance).resolves.toBe(true);
      const params = makeParams();
      params.ctx = starter.turn.ctx;
      params.attempt = attempt;
      params.target = starter.target;
      params.context.chatRunState.hasAbortMarker = () => false;
      await expect(finalizeAcceptedChatSendMessageInjection(params)).resolves.toBe(true);
      expect(queueMessage).toHaveBeenCalledOnce();
      expect(cancel).not.toHaveBeenCalled();
      expect(operation.abortSignal.aborted).toBe(false);
      expect(operation.phase).toBe("running");
      expect(params.persistUserTurnTranscriptBestEffort).toHaveBeenCalledOnce();
      expect(broadcastChatError).toHaveBeenCalledWith(
        expect.objectContaining({ runId: "run-1", errorMessage }),
      );
      expect(broadcastChatFinal).not.toHaveBeenCalled();
      expect(params.context.logGateway.warn).not.toHaveBeenCalled();
      expect(setGatewayDedupeEntry).toHaveBeenCalledWith(
        expect.objectContaining({
          key: "chat:run-1",
          entry: expect.objectContaining({
            ok: statusOnly,
            payload: expect.objectContaining({ status: statusOnly ? "accepted" : "error" }),
          }),
        }),
      );
    },
  );
});

describe("createChatSendMessageInjectionStarter", () => {
  function makeSteerStarterParams(params?: {
    body?: string;
    rawMessage?: string;
    media?: RuntimeMsgContext["media"];
    documentContext?: Parameters<
      typeof createChatSendMessageInjectionStarter
    >[0]["documentContext"];
    replyOptionImages?: ChatImageContent[];
    isInternalTextSlashCommandTurn?: boolean;
  }): Parameters<typeof createChatSendMessageInjectionStarter>[0] {
    const starter = makeStarterParams();
    const rawMessage = params?.rawMessage ?? params?.body ?? "raw steer";
    starter.request = {
      p: {
        sessionKey: starter.session.sessionKey,
        message: rawMessage,
        idempotencyKey: "steer-input",
      },
      rawMessage,
      supportsTaskSuggestions: false,
    };
    starter.session.resolvedSessionModel = { provider: "openai", model: "test-model" };
    starter.turn = {
      ctx: { Provider: "dashboard", Body: params?.body, media: params?.media },
      isInternalTextSlashCommandTurn: params?.isInternalTextSlashCommandTurn ?? false,
      replyOptionImages: params?.replyOptionImages ?? [],
      replyOptionMedia: [],
    };
    starter.documentContext = params?.documentContext;
    starter.userTurnTranscriptRecorder = createUserTurnTranscriptRecorder({
      input: { text: params?.body ?? rawMessage, media: params?.media },
      target: createTestUserTurnTranscriptTarget({
        sessionKey: starter.session.sessionKey,
        sessionId: "session-1",
      }),
    });
    return starter;
  }

  async function expectSteer(
    params: Parameters<typeof createChatSendMessageInjectionStarter>[0],
    text: string,
    options: Record<string, unknown> = { isInboundUserMessage: true },
  ) {
    const originalContext = structuredClone(params.turn.ctx);
    const attempt = await createChatSendMessageInjectionStarter(params)();
    await expect(attempt?.acceptance).resolves.toBe(true);
    expect(beginReplyMessageInjectionTarget).toHaveBeenCalledOnce();
    expect(beginReplyMessageInjectionTarget).toHaveBeenCalledWith(
      params.target,
      text,
      expect.objectContaining(options),
    );
    expect(params.turn.ctx).toEqual(originalContext);
  }

  it.each([
    {
      caption: "see attached",
      label: "captioned",
      expectedText:
        '[media attached: media://inbound/note.txt (text/plain) "note.txt"]\n\nsee attached\n\n<file name="note.txt" mime="text/plain">doc body</file>',
    },
    {
      caption: "",
      label: "blank-caption",
      expectedText:
        '[media attached: media://inbound/note.txt (text/plain) "note.txt"]\n\n<file name="note.txt" mime="text/plain">doc body</file>',
    },
  ])("retains marker and document text for a $label steer", async ({ caption, expectedText }) => {
    const documentText = '<file name="note.txt" mime="text/plain">doc body</file>';
    const params = makeSteerStarterParams({
      body: caption,
      rawMessage: caption,
      media: [
        {
          path: "media://inbound/note.txt",
          contentType: "text/plain",
          kind: "document",
          fileName: "note.txt",
        },
      ],
      documentContext: { status: "rendered", text: documentText, images: [] },
    });
    await expectSteer(params, expectedText);
  });

  it("keeps the attachment note when document rendering fails", async () => {
    const params = makeSteerStarterParams({
      body: "read the attachment",
      media: [{ path: "media://inbound/note.txt", contentType: "text/plain" }],
      documentContext: { status: "failed" },
    });
    await expectSteer(
      params,
      "[media attached: media://inbound/note.txt (text/plain)]\n\nread the attachment",
    );
  });

  it("keeps the base text untouched when no document context was rendered", async () => {
    await createChatSendMessageInjectionStarter(makeSteerStarterParams({ body: "plain steer" }))();

    expect(beginReplyMessageInjectionTarget).toHaveBeenCalledWith(
      expect.anything(),
      "plain steer",
      expect.anything(),
    );
  });

  it("merges extracted page images after the prepared inbound images", async () => {
    const params = makeSteerStarterParams({
      body: "see attached",
      media: [
        { path: "media://inbound/photo.png", contentType: "image/png" },
        {
          path: "media://inbound/scan.pdf",
          contentType: "application/pdf",
          kind: "document",
        },
      ],
      replyOptionImages: [{ type: "image", data: "inbound-photo", mimeType: "image/png" }],
      documentContext: {
        status: "rendered",
        text: "[PDF content rendered to images]",
        images: [
          { type: "image", data: "page-1", mimeType: "image/png", attachmentIndex: 1 },
          { type: "image", data: "page-2", mimeType: "image/png", attachmentIndex: 1 },
        ],
      },
    });
    await expectSteer(
      params,
      "[media attached: 2 files]\n" +
        "[media attached 1/2: media://inbound/photo.png (image/png)]\n" +
        "[media attached 2/2: media://inbound/scan.pdf (application/pdf)]\n\n" +
        "see attached\n\n[PDF content rendered to images]",
      {
        images: [
          { type: "image", data: "inbound-photo", mimeType: "image/png" },
          { type: "image", data: "page-1", mimeType: "image/png" },
          { type: "image", data: "page-2", mimeType: "image/png" },
        ],
      },
    );
  });

  it("injects extracted page images when the steer carries no inbound images", async () => {
    await createChatSendMessageInjectionStarter(
      makeSteerStarterParams({
        body: "scan attached",
        documentContext: {
          status: "rendered",
          text: "[PDF content rendered to images]",
          images: [{ type: "image", data: "page-1", mimeType: "image/png", attachmentIndex: 0 }],
        },
      }),
    )();

    expect(beginReplyMessageInjectionTarget).toHaveBeenCalledWith(
      expect.anything(),
      "scan attached\n\n[PDF content rendered to images]",
      expect.objectContaining({
        images: [{ type: "image", data: "page-1", mimeType: "image/png" }],
      }),
    );
  });

  it("returns undefined for internal slash-command turns even with a target", async () => {
    expect(
      await createChatSendMessageInjectionStarter(
        makeSteerStarterParams({ isInternalTextSlashCommandTurn: true }),
      )(),
    ).toBeUndefined();
    expect(beginReplyMessageInjectionTarget).not.toHaveBeenCalled();
  });
});

it("retains failed-acknowledgment steering custody until its native outcome actually settles", async () => {
  const params = makeStarterParams();
  const acknowledgment = createDeferredCore<boolean>();
  const nativeOutcome = createDeferredCore<Awaited<ReplyMessageInjectionAttempt["outcome"]>>();
  vi.mocked(beginReplyMessageInjectionTarget).mockResolvedValueOnce({
    targetRunId: "target",
    acceptance: acknowledgment.promise,
    outcome: nativeOutcome.promise,
  });
  const attempt = await createChatSendMessageInjectionStarter(params)();
  expect(attempt).toBeDefined();
  const receipt = captureSessionControllerSourceSettlement(params.sourceRef.input);
  let settled = false;
  void receipt.then(() => {
    settled = true;
  });
  const failure = new Error("acknowledgment transport failed");
  acknowledgment.reject(failure);
  await expect(attempt!.acceptance).rejects.toBe(failure);
  await Promise.resolve();
  expect(settled).toBe(false);
  nativeOutcome.resolve({ status: "rejected", reason: "runtime_rejected" });
  await expect(attempt!.outcome).rejects.toBe(failure);
  await receipt;
  expect(settled).toBe(true);
});
