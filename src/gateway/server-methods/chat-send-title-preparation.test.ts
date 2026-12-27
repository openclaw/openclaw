import { StatementSync } from "node:sqlite";
import { expect, it, vi } from "vitest";
import { awaitGateBeforeSettlement } from "../../../test/helpers/promise.js";
import { observeSqliteReadSql } from "../../../test/helpers/sqlite-statement-execution-counter.js";
import {
  appendReplyMediaFailures,
  setReplyPayloadMetadata,
  type ReplyMediaFailure,
} from "../../auto-reply/reply-payload.js";
import { createReplyDispatcher } from "../../auto-reply/reply/reply-dispatcher.js";
import { resolveSessionStorePathCore } from "../../config/sessions/paths.js";
import * as sessionAccessor from "../../config/sessions/session-accessor.js";
import {
  appendTranscriptMessage,
  loadSessionEntry,
  replaceSessionEntry,
} from "../../config/sessions/session-accessor.js";
import type { TranscriptEntryAnchor } from "../../config/sessions/transcript-entry-anchor.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { beginSessionEffect } from "../../sessions/session-controller.lifecycle.js";
import { sessionChanges } from "../../sessions/session-row-changes.js";
import { createUserTurnTranscriptRecorder } from "../../sessions/user-turn-transcript.js";
import { createTestUserTurnTranscriptTarget } from "../../sessions/user-turn-transcript.test-support.js";
import type { UserTurnOriginalInputCommit } from "../../sessions/user-turn-transcript.types.js";
import { createDeferredCore } from "../../shared/deferred.js";
import { resolveOpenClawAgentSqlitePath } from "../../state/openclaw-agent-db.paths.js";
import {
  withOpenClawTestState,
  type OpenClawTestState,
} from "../../test-utils/openclaw-test-state.js";
import { generateWorktreeSessionTitle } from "../dashboard-session-title.js";
import { createDirectChatContext } from "../server-chat.agent-events.test-helpers.js";
import { sessionTitleRequests } from "../session-title-state.js";
import {
  scheduleApprovedChatDashboardSessionTitle,
  scheduleChatDashboardSessionTitle,
} from "./chat-send-background.js";
import type { DeliveredChatSendReply } from "./chat-send-command-replies.js";
import { createReplyDispatch } from "./chat-send-reply-dispatch.test-support.js";
import { bindInProcessRequestMutationAuthority } from "./session-mutation-guards.js";
import { sessionCompactHandlers } from "./sessions-compact.js";

const generate = vi.hoisted(() =>
  vi.fn<
    typeof import("../../auto-reply/reply/conversation-label-generator.js").generateConversationLabelWithFallback
  >(),
);
vi.mock("../../auto-reply/reply/conversation-label-generator.js", () => ({
  generateConversationLabelWithFallback: generate,
}));

type TitleOptions = {
  sessionKey?: string;
  cfg?: OpenClawConfig;
  writeConfig?: boolean;
  legacyPath?: boolean;
  titleSource?: string;
};
async function createTitleFixture(state: OpenClawTestState, options: TitleOptions) {
  const cfg = options.cfg ?? { agents: { defaults: { model: { primary: "openai/gpt-5.6-sol" } } } };
  if (options.writeConfig) {
    await state.writeConfig(cfg);
  }
  const scope = {
    agentId: "main",
    sessionKey: options.sessionKey ?? "agent:main:dashboard:title-test",
    sessionId: "title-test",
    lifecycleRevision: "title-test-generation",
    storePath: options.legacyPath
      ? resolveSessionStorePathCore(undefined, { agentId: "main" })
      : resolveOpenClawAgentSqlitePath({ agentId: "main" }),
  };
  await replaceSessionEntry(scope, {
    sessionId: scope.sessionId,
    lifecycleRevision: scope.lifecycleRevision,
    updatedAt: 1,
    ...(options.titleSource ? { pendingWorktree: { titleSource: options.titleSource } } : {}),
  });
  const waiting = createDeferredCore();
  const dispose = sessionChanges.subscribe((change) => {
    if (
      "sessionKey" in change &&
      change.sessionKey === scope.sessionKey &&
      sessionTitleRequests.get(scope) &&
      !sessionTitleRequests.isPending(scope)
    ) {
      waiting.resolve();
    }
  });
  const started = createDeferredCore();
  const generation = createDeferredCore<string>();
  generate.mockReset().mockImplementation(async () => {
    started.resolve();
    return await generation.promise;
  });
  const context = createDirectChatContext({ getRuntimeConfig: () => cfg });
  let title: Promise<boolean> | undefined;
  let inputAnchor: TranscriptEntryAnchor | undefined;
  return {
    cfg,
    scope,
    context,
    generationStarted: started.promise,
    waiting: () => {
      sessionTitleRequests.holdCreation(scope);
      return waiting.promise;
    },
    dispose,
    reply: async (
      text = "The release needs a staged rollout with monitoring.",
      isError = false,
    ) => {
      const dispatch = createReplyDispatch("title-reply");
      const dispatcher = createReplyDispatcher(dispatch.dispatcherOptions);
      dispatcher.sendToolResult({ text: "Private tool output" });
      dispatcher.sendBlockReply({ text: "Private reasoning", isReasoning: true });
      const failures: ReplyMediaFailure[] = [
        { kind: "image", code: "file-not-found", label: "Missing image" },
      ];
      dispatcher.sendFinalReply(
        setReplyPayloadMetadata(
          {
            text: `Assistant: ${appendReplyMediaFailures(text, failures)}\nUsage: 10 tokens`,
            isError,
          },
          {
            assistantMediaFailures: failures,
            responsePrefix: "Assistant: ",
            responseUsageLine: "Usage: 10 tokens",
          },
        ),
      );
      dispatcher.sendFinalReply(
        setReplyPayloadMetadata(
          { text: "Rewritten failure" },
          { runFailureReply: true, rewrittenFailure: { runId: "test" } },
        ),
      );
      dispatcher.sendFinalReply(
        setReplyPayloadMetadata({ text: "Session notice" }, { hostNotice: true }),
      );
      dispatcher.sendFinalReply(
        setReplyPayloadMetadata({ text: "Still waiting" }, { continuationStatus: true }),
      );
      dispatcher.sendFinalReply(
        setReplyPayloadMetadata({ text: "Synthetic command output" }, { commandReply: true }),
      );
      dispatcher.sendFinalReply(
        setReplyPayloadMetadata({ text: "Starting review" }, { sourceReplyFinal: false }),
      );
      const hidden = { text: "Hidden reply", display: false };
      dispatcher.sendFinalReply(hidden);
      await dispatcher.waitForIdle();
      dispatcher.markComplete();
      return dispatch.deliveredReplies;
    },
    append: async (...contents: string[]) => {
      for (const content of contents) {
        inputAnchor = (
          await appendTranscriptMessage(scope, {
            cwd: state.workspaceDir,
            message: { role: "user", content, timestamp: 1 },
          })
        )?.anchor;
      }
      return inputAnchor;
    },
    start: async (
      rawMessage: string,
      released?: Promise<readonly DeliveredChatSendReply[] | void>,
      failOnWarn = false,
    ) => {
      const failed = createDeferredCore<never>();
      if (failOnWarn) {
        context.logGateway.warn = (message) => failed.reject(new Error(message));
      }
      scheduleChatDashboardSessionTitle(
        {
          ...scope,
          admittedSessionId: scope.sessionId,
          entry: scope,
          cfg,
          context,
          request: { rawMessage, normalizedAttachments: [] },
        },
        released,
        inputAnchor,
      );
      await Promise.race([started.promise, failed.promise]);
      title = sessionTitleRequests.get(scope);
      expect(title).toBeDefined();
    },
    fail: async () => {
      generation.reject(new Error("utility unavailable"));
      await title;
    },
    finish: async (label = "Original release plan", ignoreFailure = false) => {
      if (ignoreFailure) {
        title = title?.catch(() => false);
      }
      generation.resolve(label);
      await title;
    },
  };
}
async function withTitle(
  options: TitleOptions,
  run: (fixture: Awaited<ReturnType<typeof createTitleFixture>>) => Promise<void>,
) {
  await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    const fixture = await createTitleFixture(state, options);
    try {
      await run(fixture);
    } finally {
      await fixture.finish();
      fixture.dispose();
    }
  });
}

it("ignores a blocked input after the recorder settles", async () => {
  await withTitle({}, async ({ scope, context }) => {
    const input =
      createDeferredCore<
        import("../../sessions/user-turn-input.types.js").PersistedUserTurnMessage
      >();
    const finished = createDeferredCore();
    scheduleApprovedChatDashboardSessionTitle({
      ...scope,
      admittedSessionId: scope.sessionId,
      entry: scope,
      cfg: { agents: { defaults: { model: { primary: "openai/gpt-5.6-sol" } } } },
      context,
      request: { rawMessage: "private task", normalizedAttachments: [] },
      baseInput: {},
      approvedInput: input.promise,
      inputFinished: finished.promise,
    });
    input.resolve({
      role: "user",
      content: "Request blocked",
      timestamp: 1,
      __openclaw: { beforeAgentRunBlocked: true },
    });
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
    expect(generate).not.toHaveBeenCalled();
    expect(sessionTitleRequests.get(scope)).toBeUndefined();
    finished.resolve();
  });
});

it("does not read attachment contents from restored media facts", async () => {
  await withTitle({ writeConfig: true }, async ({ scope, context, finish, generationStarted }) => {
    const body = "Secret release plan";
    scheduleApprovedChatDashboardSessionTitle({
      ...scope,
      admittedSessionId: scope.sessionId,
      entry: scope,
      cfg: { agents: { defaults: { model: { primary: "openai/gpt-5.6-sol" } } } },
      context,
      request: {
        rawMessage: "Caption",
        normalizedAttachments: [
          {
            type: "file",
            fileName: "plan.txt",
            mimeType: "text/plain",
            content: Buffer.from(body).toString("base64"),
          },
        ],
      },
      baseInput: {},
      approvedInput: Promise.resolve({
        role: "user",
        content: "Caption",
        timestamp: 1,
        __openclaw: { media: [{ url: "media://inbound/test-plan" }] },
      }),
      inputFinished: new Promise(() => {}),
    });
    await generationStarted;
    expect(context.logGateway.warn).not.toHaveBeenCalled();
    expect(generate).toHaveBeenCalledOnce();
    expect(generate).toHaveBeenCalledWith(expect.objectContaining({ userMessage: "Caption" }));
    const pending = sessionTitleRequests.get(scope);
    await finish();
    await pending;
  });
});

it.each(["persisted", "failed"])("publishes pending and %s title settlement", async (outcome) => {
  await withTitle(
    { legacyPath: true, writeConfig: true },
    async ({ scope, context, start, finish }) => {
      const states: boolean[] = [];
      const stop = sessionChanges.subscribe((change) => {
        if (
          "sessionKey" in change &&
          change.sessionKey === scope.sessionKey &&
          change.scope === "runtime"
        ) {
          states.push(sessionTitleRequests.get(scope) !== undefined);
        }
      });
      const warned = createDeferredCore();
      context.logGateway.warn = () => warned.resolve();
      const write =
        outcome === "failed"
          ? vi
              .spyOn(sessionAccessor, "patchSessionEntryCore")
              .mockRejectedValueOnce(new Error("title write failed"))
          : undefined;
      try {
        await start("Plan the release");
        expect(states).toEqual([true]);
        await finish("Release planning", true);
        if (outcome === "failed") {
          await warned.promise;
        }
        expect(states).toEqual([true, false]);
        expect(sessionTitleRequests.get(scope)).toBeUndefined();
        expect(loadSessionEntry(scope)?.displayName).toBe(
          outcome === "persisted" ? "Release planning" : undefined,
        );
      } finally {
        write?.mockRestore();
        stop();
      }
    },
  );
});

it.each([
  { titleSource: undefined, expectedSource: "Original release plan" },
  { titleSource: "Accepted worktree intent", expectedSource: "Accepted worktree intent" },
])(
  "prepares one detached title entry from $expectedSource",
  async ({ titleSource, expectedSource }) => {
    await withTitle(
      { writeConfig: true, titleSource },
      async ({ scope, append, start, finish }) => {
        await append("Original release plan");
        const reads = observeSqliteReadSql(StatementSync.prototype);
        try {
          await start("A later follow-up", undefined, true);
          expect(
            reads.queries.filter((sql) => /\b(?:from|join)\s+"?session_nodes\b/u.test(sql)).length,
          ).toBeLessThanOrEqual(1);
          expect(generate).toHaveBeenCalledOnce();
          expect(generate.mock.calls[0]?.[0].userMessage).toBe(expectedSource);
        } finally {
          reads.restore();
          await finish();
        }
        expect(loadSessionEntry(scope)?.displayName).toBe("Original release plan");
      },
    );
  },
);

it("compacts after the reply releases its admission while its title is still generating", async () => {
  await withTitle(
    {
      cfg: {
        agents: {
          defaults: { model: { primary: "openai/gpt-5.6-sol" } },
          entries: { main: {} },
        },
      },
      writeConfig: true,
      legacyPath: true,
    },
    async ({ scope, context, append, start, finish }) => {
      await append("First question", "Follow-up question", "Final answer");
      const admission = await beginSessionEffect({
        scope: scope.storePath,
        identities: [scope.sessionKey, scope.sessionId],
        assertAllowed: () => {},
      });
      const compact = async () => {
        const respond = vi.fn();
        await sessionCompactHandlers["sessions.compact"]!(
          bindInProcessRequestMutationAuthority(
            {
              req: { type: "req", id: "compact", method: "sessions.compact" },
              params: { key: scope.sessionKey, maxLines: 2 },
              client: null,
              isWebchatConnect: () => false,
              respond,
              context,
            },
            undefined,
            undefined,
          ),
        );
        return respond;
      };
      try {
        await start("First question", admission.released);
        expect(await compact()).toHaveBeenCalledWith(
          false,
          undefined,
          expect.objectContaining({ message: expect.stringContaining("has an active run") }),
        );
        admission.release();
        expect(await compact()).toHaveBeenCalledWith(
          true,
          expect.objectContaining({ compacted: true }),
          undefined,
        );
      } finally {
        admission.release();
        await finish("First question");
      }
      expect(loadSessionEntry(scope)?.displayName).toBe("First question");
    },
  );
});

it.each(["", "Approved caption"])(
  "names the committed first session from a matched current upload with caption %j",
  async (caption) => {
    await withTitle(
      { writeConfig: true },
      async ({ scope, context, finish, generationStarted }) => {
        const mediaRef = "media://inbound/approved";
        const body = "Approved travel itinerary";
        const message = {
          role: "user" as const,
          content: caption,
          timestamp: 1,
          __openclaw: { media: [{ url: mediaRef, contentType: "text/plain" }] },
        };
        scheduleApprovedChatDashboardSessionTitle({
          ...scope,
          admittedSessionId: "temporary-run-id",
          entry: scope,
          cfg: { agents: { defaults: { model: { primary: "openai/gpt-5.6-sol" } } } },
          context,
          request: {
            rawMessage: "Unapproved draft",
            normalizedAttachments: ["Unmatched file", body].map((text) => ({
              type: "file",
              mimeType: "text/plain",
              content: Buffer.from(text).toString("base64"),
            })),
          },
          baseInput: {},
          currentUploads: [
            { mediaRef, sourceIndex: 1 },
            { mediaRef: "media://unmatched", sourceIndex: 0 },
          ],
          approvedInput: Promise.resolve({ ...message, content: "Wrong input" }),
          committedInput: Promise.resolve({
            message,
            anchor: {
              ...scope,
              generation: "gen",
              entryId: "entry",
              rawSeq: 1,
              effectiveParentId: null,
              activeMessagePosition: 0,
            },
          }),
          inputFinished: new Promise(() => {}),
        });
        await generationStarted;
        expect(generate).toHaveBeenCalledOnce();
        expect(generate).toHaveBeenCalledWith(
          expect.objectContaining({ userMessage: [caption, body].filter(Boolean).join("\n") }),
        );
        const pending = sessionTitleRequests.get(scope);
        await finish();
        await pending;
      },
    );
  },
);

it.each(["", "  \n  "])(
  "reassesses a reset title from a matched committed text upload with an empty body %j",
  async (caption) => {
    await withTitle(
      { writeConfig: true },
      async ({ scope, context, finish, generationStarted }) => {
        await replaceSessionEntry(scope, {
          sessionId: scope.sessionId,
          lifecycleRevision: scope.lifecycleRevision,
          updatedAt: 1,
          displayName: "Old release topic",
          conversationLabelRefinement: {
            sessionId: scope.sessionId,
            lifecycleRevision: "before-reset",
            remainingMessages: 0,
          },
        });
        const mediaRef = "media://inbound/approved-reset";
        const body = `Plan a travel itinerary ${"x".repeat(1_200)}`;
        const message = {
          role: "user" as const,
          content: caption,
          timestamp: 1,
          __openclaw: { media: [{ url: mediaRef, contentType: "text/plain" }] },
        };
        scheduleApprovedChatDashboardSessionTitle({
          ...scope,
          admittedSessionId: "temporary-run-id",
          entry: scope,
          cfg: { agents: { defaults: { model: { primary: "openai/gpt-5.6-sol" } } } },
          context,
          request: {
            rawMessage: "Unapproved draft",
            normalizedAttachments: ["Unmatched attachment", body].map((text) => ({
              type: "file",
              mimeType: "text/plain",
              content: Buffer.from(text).toString("base64"),
            })),
          },
          baseInput: {},
          currentUploads: [
            { mediaRef, sourceIndex: 1 },
            { mediaRef: "media://unmatched", sourceIndex: 0 },
          ],
          approvedInput: Promise.resolve({ ...message, content: "Wrong input" }),
          committedInput: Promise.resolve({
            message,
            anchor: {
              ...scope,
              generation: "gen",
              entryId: "entry",
              rawSeq: 1,
              effectiveParentId: null,
              activeMessagePosition: 0,
            },
          }),
          inputFinished: new Promise(() => {}),
        });
        await generationStarted;
        const approvedSource = body.slice(0, 1_000);
        expect(generate).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ userMessage: approvedSource }),
        );
        const pending = sessionTitleRequests.get(scope);
        expect(pending).toBeDefined();
        await finish("Travel itinerary");
        await expect(pending).resolves.toBe(true);
        expect(loadSessionEntry(scope)).toMatchObject({
          displayName: "Travel itinerary",
          conversationLabelRefinement: {
            sessionId: scope.sessionId,
            lifecycleRevision: scope.lifecycleRevision,
            inputMessages: [approvedSource],
          },
        });
      },
    );
  },
);

it("starts naming collected approved input only after the aggregate identity is committed", async () => {
  await withTitle({ writeConfig: true }, async ({ scope, context, finish, generationStarted }) => {
    const committed = createDeferredCore<UserTurnOriginalInputCommit>();
    const target = createTestUserTurnTranscriptTarget(scope);
    const source = createUserTurnTranscriptRecorder({
      input: { text: "Approved task" },
      target,
      onCollectedInputCommitted: committed.resolve,
    });
    await source.resolveMessage();
    const aggregate = createUserTurnTranscriptRecorder({
      input: { text: "Approved task" },
      pendingInputSources: [source],
      pendingInputSourcesAreLossless: true,
      target,
    });
    scheduleApprovedChatDashboardSessionTitle({
      ...scope,
      admittedSessionId: "temporary-run-id",
      entry: scope,
      cfg: { agents: { defaults: { model: { primary: "openai/gpt-5.6-sol" } } } },
      context,
      request: { rawMessage: "Unapproved draft", normalizedAttachments: [] },
      baseInput: {},
      approvedInput: Promise.resolve({ role: "user", content: "Unapproved draft", timestamp: 1 }),
      committedInput: committed.promise,
      inputFinished: new Promise(() => {}),
    });
    await Promise.resolve();
    expect(generate).not.toHaveBeenCalled();
    const persisted = await aggregate.persistApproved();
    expect((await committed.promise).anchor.entryId).toBe(persisted?.messageId);
    await generationStarted;
    expect(generate).toHaveBeenCalledWith(
      expect.objectContaining({ userMessage: "Approved task" }),
    );
    const pending = sessionTitleRequests.get(scope);
    await finish();
    await pending;
  });
});

it("names a rewritten collection using its committed lifecycle after rollover", async () => {
  await withTitle(
    { writeConfig: true },
    async ({ scope, cfg, context, finish, generationStarted }) => {
      const previousRevision = "before-rollover";
      await replaceSessionEntry(scope, {
        sessionId: scope.sessionId,
        lifecycleRevision: scope.lifecycleRevision,
        updatedAt: 2,
        displayName: "Previous topic",
        conversationLabelRefinement: {
          sessionId: scope.sessionId,
          lifecycleRevision: previousRevision,
          remainingMessages: 0,
        },
      });
      const committed = createDeferredCore<UserTurnOriginalInputCommit>();
      const target = createTestUserTurnTranscriptTarget(scope);
      const sources = ["First draft", "Second draft"].map((text) =>
        createUserTurnTranscriptRecorder({
          input: { text, workContext: { snapshot: { page: "Chat" }, text } },
          target,
          onCollectedInputCommitted: committed.resolve,
        }),
      );
      await Promise.all(sources.map((source) => source.resolveMessage()));
      const aggregate = createUserTurnTranscriptRecorder({
        input: { text: "First draft\nSecond draft" },
        pendingInputSources: sources,
        pendingInputSourcesAreLossless: true,
        target,
        beforeMessageWrite: ({ message }) => ({ ...message, content: "Approved summary" }),
      });
      const scheduled = createDeferredCore<{ work: Promise<unknown> }>();
      scheduleApprovedChatDashboardSessionTitle({
        ...scope,
        admittedSessionId: scope.sessionId,
        entry: { lifecycleRevision: previousRevision },
        cfg,
        context,
        request: { rawMessage: "First draft", normalizedAttachments: [] },
        baseInput: {},
        approvedInput: Promise.resolve({ role: "user", content: "First draft", timestamp: 1 }),
        committedInput: committed.promise,
        inputFinished: new Promise(() => {}),
        trackTitle: (work) => scheduled.resolve({ work }),
      });
      await Promise.resolve();
      expect(generate).not.toHaveBeenCalled();
      const persisted = await aggregate.persistApproved();
      const commit = await committed.promise;
      expect(commit.anchor.entryId).toBe(persisted?.messageId);
      expect(commit.sessionOccurrence).toEqual({ lifecycleRevision: scope.lifecycleRevision });
      expect(commit.message["__openclaw"]?.workContext).toBeUndefined();
      const { work } = await scheduled.promise;
      await awaitGateBeforeSettlement(
        generationStarted,
        work,
        "current title inference was skipped",
      );
      expect(generate).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ userMessage: "Approved summary" }),
      );
      await finish("Previous topic");
      await work;
    },
  );
});

it.each([
  { message: "Plan the release", deferred: true },
  { message: "Plan the next release", deferred: false },
  { message: `https://example.test/${"release".repeat(50)}`, deferred: true },
  {
    message: "[Release](https://example.test/release) <https://example.test/docs>",
    deferred: true,
  },
  { message: "Review https://example.test/release", deferred: false },
  { message: "请总结这篇论文", deferred: false },
])("names $message at the opening turn's expected boundary", async ({ message, deferred }) => {
  await withTitle({}, async ({ scope, waiting, append, reply, start, finish }) => {
    await append(message);
    const turn = createDeferredCore<readonly DeliveredChatSendReply[] | void>();
    const ready = deferred ? waiting() : undefined;
    const started = start(message, turn.promise);
    try {
      if (deferred) {
        await ready;
        const previewReady = loadSessionEntry(scope)?.titleFallbackReady;
        expect(generate).not.toHaveBeenCalled();
        const replies = await reply();
        expect(generate).not.toHaveBeenCalled();
        turn.resolve(replies);
        expect(previewReady).toBe(true);
      }
      await started;
      expect(generate).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          userMessage: deferred
            ? `User: ${message}\nAssistant: The release needs a staged rollout with monitoring.`
            : message,
        }),
      );
      await finish("Release rollout planning");
      expect(loadSessionEntry(scope)?.displayName).toBe("Release rollout planning");
    } finally {
      turn.resolve();
      await started;
    }
  });
});

it.each([undefined, "Review original"])(
  "uses the committed rewrite for a deferred title (worktree: %s)",
  async (titleSource) => {
    await withTitle({ titleSource }, async ({ append, start, reply, finish }) => {
      await append("Review release");
      await start("Review original", Promise.resolve(await reply("Deployment summary")));
      expect(generate).toHaveBeenCalledWith(
        expect.objectContaining({
          userMessage: "User: Review release\nAssistant: Deployment summary",
        }),
      );
      await finish();
    });
  },
);

it("does not save a deferred title across a reset that preserves the session id", async () => {
  await withTitle({}, async ({ scope, append, start, reply, finish }) => {
    await append("Review this");
    await start("Review this", Promise.resolve(await reply()));
    await replaceSessionEntry(scope, {
      sessionId: scope.sessionId,
      lifecycleRevision: "after-reset",
      updatedAt: 2,
    });
    await finish("Previous task");
    expect(loadSessionEntry(scope)?.displayName).toBeUndefined();
  });
});

it("names a confirmed audio-only opening from the visible reply", async () => {
  await withTitle({}, async ({ cfg, context, scope, append, reply, finish, generationStarted }) => {
    const anchor = await append("");
    await append("Unrelated later question");
    const turn = createDeferredCore<readonly DeliveredChatSendReply[] | void>();
    scheduleChatDashboardSessionTitle(
      {
        ...scope,
        admittedSessionId: scope.sessionId,
        entry: scope,
        cfg,
        context,
        confirmedRecording: true,
        request: { rawMessage: "", normalizedAttachments: [] },
      },
      turn.promise,
      anchor,
    );
    expect(generate).not.toHaveBeenCalled();
    turn.resolve(await reply("Local audio playback tools are available."));
    await generationStarted;
    const pending = sessionTitleRequests.get(scope);
    expect(pending).toBeDefined();
    await finish("Local audio playback");
    await pending;
    expect(generate).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        userMessage: "Assistant: Local audio playback tools are available.",
      }),
    );
    expect(loadSessionEntry(scope)?.displayName).toBe("Local audio playback");
  });
});

it("uses the start of a streamed answer when there is no final delivery", async () => {
  await withTitle({}, async ({ append, start, finish }) => {
    await append("Review this");
    const dispatch = createReplyDispatch("stream-title");
    const dispatcher = createReplyDispatcher(dispatch.dispatcherOptions);
    dispatcher.sendBlockReply(
      setReplyPayloadMetadata({ text: "Reading the change" }, { assistantMessageIndex: 0 }),
    );
    dispatcher.sendBlockReply(
      setReplyPayloadMetadata({ text: "Duplicate reminders" }, { assistantMessageIndex: 1 }),
    );
    dispatcher.sendBlockReply(
      setReplyPayloadMetadata({ text: "Tests passed" }, { assistantMessageIndex: 1 }),
    );
    await dispatcher.waitForIdle();
    dispatcher.markComplete();
    await start("Review this", Promise.resolve(dispatch.deliveredReplies));
    expect(generate).toHaveBeenCalledWith(
      expect.objectContaining({
        userMessage: "User: Review this\nAssistant: Duplicate reminders\nTests passed",
      }),
    );
    await finish();
  });
});

it("still infers a native title from the opening after a failed turn", async () => {
  await withTitle(
    { sessionKey: "agent:main:ios-first-chat" },
    async ({ scope, append, start, reply, finish }) => {
      await append("Plan the release");
      await start("Plan the release", Promise.resolve(await reply("Failed", true)));
      expect(generate).toHaveBeenCalledWith(
        expect.objectContaining({ userMessage: "Plan the release" }),
      );
      await finish("Release plan");
      expect(loadSessionEntry(scope)?.displayName).toBe("Release plan");
    },
  );
});

it("keeps a thin opening untitled when the turn only delivers an error", async () => {
  await withTitle({}, async ({ scope, waiting, append, reply, start }) => {
    await append("Review this");
    const turn = createDeferredCore<readonly DeliveredChatSendReply[] | void>();
    const ready = waiting();
    void start("Review this", turn.promise);
    await ready;
    const title = sessionTitleRequests.get(scope);
    turn.resolve(await reply("Agent failed before reply generation.", true));
    await expect(title).resolves.toBe(false);
    expect(generate).not.toHaveBeenCalled();
    expect(loadSessionEntry(scope)).toMatchObject({ titleFallbackReady: true });
    expect(loadSessionEntry(scope)?.displayName).toBeUndefined();
  });
});

it("retries an identical later short input immediately and again after its turn", async () => {
  await withTitle({}, async ({ cfg, scope, context, waiting, append, reply, start, fail }) => {
    await append("Review this");
    const opening = createDeferredCore<readonly DeliveredChatSendReply[] | void>();
    const ready = waiting();
    const first = start("Review this", opening.promise);
    await ready;
    expect(generate).not.toHaveBeenCalled();
    opening.resolve(await reply());
    await first;
    await fail();
    expect(loadSessionEntry(scope)?.titleFallbackReady).toBe(true);
    expect(loadSessionEntry(scope)?.displayName).toBeUndefined();

    const inputAnchor = await append("Review this");
    const retryStarted = createDeferredCore();
    generate
      .mockImplementationOnce(async () => {
        retryStarted.resolve();
        throw new Error("utility still unavailable");
      })
      .mockResolvedValueOnce("Release review");
    const later = createDeferredCore<readonly DeliveredChatSendReply[] | void>();
    scheduleChatDashboardSessionTitle(
      {
        ...scope,
        admittedSessionId: scope.sessionId,
        entry: scope,
        cfg,
        context,
        request: { rawMessage: "Review this", normalizedAttachments: [] },
      },
      later.promise,
      inputAnchor,
    );
    try {
      await retryStarted.promise;
      expect(generate).toHaveBeenCalledTimes(2);
      expect(generate.mock.calls[1]?.[0].userMessage).toBe("Review this");
    } finally {
      later.resolve();
      await sessionTitleRequests.get(scope);
    }
    expect(generate).toHaveBeenCalledTimes(3);
    expect(generate.mock.calls[2]?.[0].userMessage).toBe("Review this");
    expect(loadSessionEntry(scope)?.displayName).toBe("Release review");
  });
});

it("keeps a deferred worktree title bounded and preserves a manual rename during inference", async () => {
  const source = `Review this\nDeployment notes: ${"staged rollout ".repeat(100)}`;
  const replyText = `Use staged deployment with monitoring. ${"More details. ".repeat(3_000)}`;
  await withTitle(
    { titleSource: source },
    async ({ cfg, scope, waiting, append, reply, start, finish }) => {
      await append("Review this");
      const turn = createDeferredCore<readonly DeliveredChatSendReply[] | void>();
      const ready = waiting();
      const started = start("Review this", turn.promise);
      try {
        await ready;
        await expect(
          generateWorktreeSessionTitle({
            ...scope,
            cfg,
            currentUserMessage: "Review this",
            userMessage: source,
            onError: (error) => {
              throw error;
            },
          }),
        ).resolves.toBeUndefined();
        expect(generate).not.toHaveBeenCalled();
        turn.resolve(await reply(replyText));
        await started;
        expect(generate).toHaveBeenCalledOnce();
        expect(generate.mock.calls[0]?.[0].userMessage).toBe(
          `User: ${source.slice(0, 500)}\nAssistant: ${replyText}`.slice(0, 1_000),
        );
        await replaceSessionEntry(scope, {
          ...loadSessionEntry(scope)!,
          label: "My release review",
        });
        await finish("Generated release review");
        expect(loadSessionEntry(scope)?.label).toBe("My release review");
        expect(loadSessionEntry(scope)?.displayName).toBeUndefined();
      } finally {
        turn.resolve();
        await started;
      }
    },
  );
});
