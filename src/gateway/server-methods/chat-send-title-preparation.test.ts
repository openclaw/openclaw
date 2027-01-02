import { StatementSync } from "node:sqlite";
import { expect, it, onTestFinished, vi } from "vitest";
import { observeSqliteReadSql } from "../../../test/helpers/sqlite-statement-execution-counter.js";
import { isCrustaceanSlug } from "../../agents/session-slug.js";
import { INTERNAL_WAKE_TRANSCRIPT_PROMPTS } from "../../auto-reply/heartbeat.js";
import {
  appendReplyMediaFailures,
  setReplyPayloadMetadata,
  type ReplyMediaFailure,
} from "../../auto-reply/reply-payload.js";
import { createReplyDispatcher } from "../../auto-reply/reply/reply-dispatcher.js";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../../config/runtime-snapshot.js";
import { resolveSessionStorePathCore } from "../../config/sessions/paths.js";
import * as sessionAccessor from "../../config/sessions/session-accessor.js";
import {
  appendTranscriptMessage,
  loadSessionEntry,
  replaceSessionEntry,
} from "../../config/sessions/session-accessor.js";
import * as entryReader from "../../config/sessions/session-entry-read-runtime.js";
import type { TranscriptEntryAnchor } from "../../config/sessions/transcript-entry-anchor.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { captureGatewayRootWorkReleaseObserver } from "../../process/gateway-work-admission.js";
import { beginSessionEffect } from "../../sessions/session-controller.lifecycle.js";
import { sessionChanges } from "../../sessions/session-row-changes.js";
import { AsyncWorkScope } from "../../shared/async-work-scope.js";
import { createDeferredCore } from "../../shared/deferred.js";
import * as skills from "../../skills/discovery/chat-commands.js";
import { resolveOpenClawAgentSqlitePath } from "../../state/openclaw-agent-db.paths.js";
import {
  withOpenClawTestState,
  type OpenClawTestState,
} from "../../test-utils/openclaw-test-state.js";
import { generateWorktreeSessionTitle } from "../dashboard-session-title.js";
import { createDirectChatContext } from "../server-chat.agent-events.test-helpers.js";
import { sessionTitleRequests } from "../session-title-state.js";
import * as transcript from "../session-transcript-title-reader.js";
import { scheduleChatDashboardSessionTitle } from "./chat-send-background.js";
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
    storePath: options.legacyPath
      ? resolveSessionStorePathCore(undefined, { agentId: "main" })
      : resolveOpenClawAgentSqlitePath({ agentId: "main" }),
  };
  await replaceSessionEntry(scope, {
    sessionId: scope.sessionId,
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
    followUp: async (rawMessage: string) => {
      const work: Promise<unknown>[] = [];
      scheduleChatDashboardSessionTitle(
        {
          ...scope,
          admittedSessionId: scope.sessionId,
          cfg,
          context,
          request: { rawMessage, normalizedAttachments: [] },
          trackTitle: (naming) => work.push(naming),
        },
        undefined,
        inputAnchor,
      );
      await Promise.all(work);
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

it("counts the recorded follow-ups towards the title review", async () => {
  const cfg = {
    agents: { defaults: { model: { primary: "openai/gpt-5.6-sol" } } },
    session: { refineTitles: true },
  };
  await withTitle({ cfg }, async ({ scope, append, start, fail, followUp }) => {
    setRuntimeConfigSnapshot(cfg);
    onTestFinished(clearRuntimeConfigSnapshot);
    const pending = () => loadSessionEntry(scope)?.$titleReviewPending;
    await append("Plan the next release");
    await start("Plan the next release");
    await fail();
    expect(loadSessionEntry(scope)?.displayName).toBeUndefined();

    generate.mockResolvedValue("Release planning");
    await append("Include the changelog");
    await followUp("Include the changelog");
    expect(loadSessionEntry(scope)?.displayName).toBe("Release planning");

    for (const text of ["Ask the docs team", "/status", "hi", "Check the links", "Add a date"]) {
      await append(text);
    }
    await followUp("Add a date");
    await followUp("/status");
    expect(pending()).toBe(true);

    await append("Publish it on Friday");
    await followUp("Publish it on Friday");
    expect(pending()).toBeUndefined();
  });
});

const titleOutcomes = ["persisted", "failed", "retried", "preview write failed"];
it.each(titleOutcomes)("publishes pending and %s title settlement", async (outcome) => {
  await withTitle({ legacyPath: true }, async ({ scope, context, start, finish, fail }) => {
    const retry = outcome === "retried" || outcome === "preview write failed";
    const states: Array<string | undefined> = [];
    const stop = sessionChanges.subscribe((change) => {
      if (
        "sessionKey" in change &&
        change.sessionKey === scope.sessionKey &&
        change.scope === "runtime"
      ) {
        states.push(
          sessionTitleRequests.get(scope) ? "owned" : loadSessionEntry(scope)?.displayName,
        );
      }
    });
    const warned = createDeferredCore();
    context.logGateway.warn = () => warned.resolve();
    const write =
      outcome === "failed" || outcome === "preview write failed"
        ? vi
            .spyOn(sessionAccessor, "patchSessionEntryCore")
            .mockRejectedValueOnce(new Error("title write failed"))
        : undefined;
    try {
      await start("Plan the next release", retry ? Promise.resolve() : undefined);
      expect(states).toEqual(["owned"]);
      if (retry) {
        generate.mockResolvedValueOnce("Release planning");
        await fail();
        expect(generate).toHaveBeenCalledTimes(2);
      } else {
        await finish("Release planning", true);
      }
      if (outcome === "failed") {
        await warned.promise;
      }
      const expected = outcome === "failed" ? undefined : "Release planning";
      expect(states).toEqual(
        outcome === "retried" ? ["owned", "owned", expected] : ["owned", expected],
      );
      expect(sessionTitleRequests.get(scope)).toBeUndefined();
      expect(loadSessionEntry(scope)?.displayName).toBe(expected);
    } finally {
      write?.mockRestore();
      stop();
    }
  });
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

it.each([
  { closes: "while it reads skills", stage: "skills", warnings: 0 },
  { closes: "before the model is asked", stage: "transcript", warnings: 0 },
  { closes: "while reading skills fails", stage: "failure", warnings: 1 },
])(
  "logs $warnings naming failures when the Gateway closes $closes",
  async ({ stage, warnings }) => {
    await withTitle({}, async ({ cfg, scope, context, append }) => {
      const inputAnchor = await append("Original release plan");
      const owner = new AsyncWorkScope();
      using discovery = vi.spyOn(skills, "prepareSkillCommandsForWorkspace");
      discovery.mockImplementation(async (_params, assertCurrent) => {
        if (stage !== "transcript") {
          await owner.drain();
        }
        if (stage === "failure") {
          throw new Error("skills unreadable");
        }
        assertCurrent?.();
        return [];
      });
      const read = transcript.readSessionTitleFieldsFromTranscriptAsync;
      using reader = vi.spyOn(transcript, "readSessionTitleFieldsFromTranscriptAsync");
      reader.mockImplementation(async (...args) => {
        const fields = await read(...args);
        await owner.drain();
        return fields;
      });
      const warn = vi.fn();
      context.logGateway.warn = warn;
      const settled = createDeferredCore<unknown>();
      owner.run(() =>
        scheduleChatDashboardSessionTitle(
          {
            ...scope,
            admittedSessionId: scope.sessionId,
            cfg,
            context,
            request: { rawMessage: "Original release plan", normalizedAttachments: [] },
            trackTitle: settled.resolve,
          },
          undefined,
          inputAnchor,
        ),
      );
      await settled.promise;
      expect(discovery).toHaveBeenCalledOnce();
      expect(reader).toHaveBeenCalledTimes(stage === "transcript" ? 1 : 0);
      expect(generate).not.toHaveBeenCalled();
      expect(warn).toHaveBeenCalledTimes(warnings);
    });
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

it("keeps the link excerpt when the model finishes at the scheduled opening title deadline", async () => {
  await withTitle(
    {
      cfg: {
        agents: { defaults: { model: "openai/gpt-5.6-sol" } },
        timeouts: { "session-title": 1_000 },
      },
    },
    async ({ scope, append, waiting, reply, start, finish }) => {
      const link = "https://example.test/release";
      await append(link);
      const delivered = await reply("The release checklist is ready");
      const turn = createDeferredCore<readonly DeliveredChatSendReply[]>();
      const prepared = createDeferredCore();
      const read = transcript.readSessionTitleFieldsFromTranscriptAsync;
      using reader = vi.spyOn(transcript, "readSessionTitleFieldsFromTranscriptAsync");
      reader.mockImplementation(async (...args) => {
        const result = await read(...args);
        prepared.resolve();
        return result;
      });
      vi.useFakeTimers({ toFake: ["performance", "setTimeout", "clearTimeout"] });
      const ready = waiting();
      const started = start(link, turn.promise);
      try {
        await ready;
        await prepared.promise;
        await vi.advanceTimersByTimeAsync(900);
        expect(loadSessionEntry(scope)?.titleFallbackReady).toBe(true);
        expect(generate).not.toHaveBeenCalled();
        turn.resolve(delivered);
        await started;
        await vi.advanceTimersByTimeAsync(100);
        await finish("Late model title");
        expect.soft(loadSessionEntry(scope)?.displayName).toBeUndefined();
        expect(generate).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({
            userMessage: `User: ${link}\nAssistant: The release checklist is ready`,
            timeoutMs: 100,
            deadline: 1_000,
          }),
        );
        expect(loadSessionEntry(scope)?.titleFallbackReady).toBe(true);
      } finally {
        turn.resolve(delivered);
        vi.useRealTimers();
      }
    },
  );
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
  await withTitle({}, async ({ cfg, context, scope, append, reply, finish }) => {
    const anchor = await append("");
    await append("Unrelated later question");
    const turn = createDeferredCore<readonly DeliveredChatSendReply[] | void>();
    scheduleChatDashboardSessionTitle(
      {
        ...scope,
        admittedSessionId: scope.sessionId,
        cfg,
        context,
        confirmedRecording: true,
        request: { rawMessage: "", normalizedAttachments: [] },
      },
      turn.promise,
      anchor,
    );
    expect(generate).not.toHaveBeenCalled();
    const pending = sessionTitleRequests.get(scope);
    turn.resolve(await reply("Local audio playback tools are available."));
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

const preparationStages = ["recording first row", "skill commands", "transcript"] as const;
it.each([
  ...preparationStages.flatMap((stage) =>
    ([999, 1_000, 1_001] as const).map((elapsed) => [stage, elapsed, "matched"] as const),
  ),
  ["recording first row", 999, "ID only"],
  ["recording first row", 999, "replaced"],
  ["recording first row", 999, "empty delivery"],
  ["transcript", 999, "empty delivery"],
] as const)(
  "names a native opening only for a timely visible reply (%s, %i ms, %s)",
  async (stage, elapsed, occurrence) => {
    const recording = stage === "recording first row";
    await withTitle(
      {
        sessionKey: "agent:main:ios-recording",
        cfg: {
          agents: { defaults: { model: "openai/gpt-5.6-sol" } },
          timeouts: { "session-title": 1_000 },
        },
        titleSource:
          recording || occurrence === "empty delivery" ? "Unrelated worktree request" : undefined,
      },
      async ({ cfg, context, scope, append, reply }) => {
        const rawMessage = recording ? "" : INTERNAL_WAKE_TRANSCRIPT_PROMPTS.cron;
        const anchor = await append(rawMessage);
        const admitted = loadSessionEntry(scope)!;
        const delivered = await reply(
          "The recording covers release planning.",
          occurrence === "empty delivery",
        );
        const turn = createDeferredCore<readonly DeliveredChatSendReply[]>();
        const paused = createDeferredCore();
        const resume = createDeferredCore();
        const released = createDeferredCore();
        const pause = async () => {
          const observe = captureGatewayRootWorkReleaseObserver();
          if (!observe) {
            throw new Error("Missing title work owner");
          }
          observe(() => released.resolve());
          paused.resolve();
          await resume.promise;
        };
        const read = entryReader.readSessionEntryReadOnlyInWorker;
        using first = vi.spyOn(entryReader, "readSessionEntryReadOnlyInWorker");
        using discovery = vi.spyOn(skills, "prepareSkillCommandsForWorkspace");
        using history = vi.spyOn(transcript, "readSessionTitleFieldsFromTranscriptAsync");
        using write = vi.spyOn(sessionAccessor, "patchSessionEntryCore");
        if (recording) {
          first.mockImplementationOnce(async (...args) => {
            await pause();
            return read(...args);
          });
        } else if (stage === "skill commands") {
          discovery.mockImplementationOnce(async () => {
            await pause();
            return [];
          });
        } else {
          history.mockImplementationOnce(async () => {
            await pause();
            return { firstUserMessage: "Late transcript", lastMessagePreview: null };
          });
        }
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        using clock = vi.spyOn(performance, "now").mockReturnValue(0);
        try {
          scheduleChatDashboardSessionTitle(
            {
              ...scope,
              cfg,
              context,
              admittedSessionId: scope.sessionId,
              admittedOccurrence: occurrence === "ID only" ? undefined : admitted,
              recordedInputStorePath: scope.storePath,
              confirmedRecording: true,
              request: { rawMessage, normalizedAttachments: [] },
            },
            turn.promise,
            anchor,
          );
          const pending = sessionTitleRequests.get(scope);
          expect(pending).toBeDefined();
          await paused.promise;
          clock.mockReturnValue(elapsed);
          turn.resolve(delivered);
          await vi.advanceTimersByTimeAsync(0);
          expect(generate).not.toHaveBeenCalled();
          expect(write).not.toHaveBeenCalled();
          clock.mockReturnValue(Math.max(1_000, elapsed));
          await vi.advanceTimersByTimeAsync(1_000);
          await pending;
          expect(sessionTitleRequests.get(scope)).toBeUndefined();
          if (occurrence === "replaced") {
            await replaceSessionEntry(scope, { ...admitted, lifecycleRevision: "new-opening" });
          }
          resume.resolve();
          await released.promise;
          const current = loadSessionEntry(scope);
          const eligible = elapsed < 1_000 && occurrence === "matched";
          expect(write).toHaveBeenCalledTimes(eligible ? 1 : 0);
          if (eligible) {
            expect(isCrustaceanSlug(current?.displayName ?? "")).toBe(true);
          } else {
            expect(current?.displayName).toBeUndefined();
          }
          expect(current?.titleFallbackReady).toBeUndefined();
          expect(current?.updatedAt).toBe(admitted.updatedAt);
          expect(first).toHaveBeenCalledOnce();
          expect(discovery).toHaveBeenCalledTimes(recording ? 0 : 1);
          expect(history).toHaveBeenCalledTimes(stage === "transcript" ? 1 : 0);
          expect(generate).not.toHaveBeenCalled();
        } finally {
          resume.resolve();
          turn.resolve(delivered);
          vi.useRealTimers();
        }
      },
    );
  },
);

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

it.each([
  ["ios-topic", "model response", 999],
  ["ios-topic", "model failure", 1_000],
  ["node-device", "model response", 1_250],
  ["node-device", "store read", 1_000],
] as const)("names a scheduled %s chat with a %s at %i ms", async (target, stage, elapsed) => {
  await withTitle(
    {
      sessionKey: `agent:main:${target}`,
      cfg: {
        agents: { defaults: { model: "openai/gpt-5.6-sol" } },
        timeouts: { "session-title": 1_000 },
      },
    },
    async ({ scope, start, fail, finish }) => {
      vi.useFakeTimers({ toFake: ["performance"] });
      const patch = sessionAccessor.patchSessionEntryCore;
      using write = vi.spyOn(sessionAccessor, "patchSessionEntryCore");
      write.mockImplementation((...args) => {
        if (stage === "store read") {
          vi.advanceTimersByTime(1);
        }
        return patch(...args);
      });
      try {
        await start("Plan the next release", Promise.resolve());
        vi.advanceTimersByTime(stage === "store read" ? elapsed - 1 : elapsed);
        if (stage === "model failure") {
          await fail();
        } else {
          await finish("Release planning");
        }
        const entry = loadSessionEntry(scope);
        if (elapsed < 1_000) {
          expect(entry?.displayName).toBe("Release planning");
        } else {
          expect(isCrustaceanSlug(entry?.displayName ?? "")).toBe(true);
        }
        expect(entry?.titleFallbackReady).toBeUndefined();
        expect(entry?.updatedAt).toBe(1);
        expect(generate).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ timeoutMs: 1_000, deadline: 1_000 }),
        );
        expect(write).toHaveBeenCalledOnce();
        expect(sessionTitleRequests.get(scope)).toBeUndefined();
      } finally {
        vi.useRealTimers();
      }
    },
  );
});

it.each(["reply", "transcript"])("names an iOS opening at %s expiry", async (stage) => {
  await withTitle(
    {
      sessionKey: "agent:main:ios-first-chat",
      cfg: {
        agents: { defaults: { model: "openai/gpt-5.6-sol" } },
        timeouts: { "session-title": 1_000 },
      },
    },
    async ({ scope, cfg, context, append, reply }) => {
      const message = "Review this";
      const anchor = await append(message);
      const delivered = await reply("The release checklist is ready");
      const turn = createDeferredCore<readonly DeliveredChatSendReply[]>();
      const prepared = createDeferredCore();
      const release = createDeferredCore();
      const read = transcript.readSessionTitleFieldsFromTranscriptAsync;
      using reader = vi.spyOn(transcript, "readSessionTitleFieldsFromTranscriptAsync");
      reader.mockImplementation(async (...args) => {
        const result = await read(...args);
        prepared.resolve();
        if (stage === "transcript") {
          await release.promise;
        }
        return result;
      });
      using write = vi.spyOn(sessionAccessor, "patchSessionEntryCore");
      vi.useFakeTimers({ toFake: ["performance", "setTimeout", "clearTimeout"] });
      try {
        scheduleChatDashboardSessionTitle(
          {
            ...scope,
            admittedSessionId: scope.sessionId,
            cfg,
            context,
            request: { rawMessage: message, normalizedAttachments: [] },
          },
          turn.promise,
          anchor,
        );
        const pending = sessionTitleRequests.get(scope);
        expect(pending).toBeDefined();
        await prepared.promise;
        await vi.advanceTimersByTimeAsync(999);
        expect(write).not.toHaveBeenCalled();
        expect(generate).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1);
        await pending;
        const name = loadSessionEntry(scope)?.displayName;
        expect.soft(isCrustaceanSlug(name ?? "")).toBe(true);
        await vi.advanceTimersByTimeAsync(250);
        release.resolve();
        turn.resolve(delivered);
        await vi.advanceTimersByTimeAsync(0);
        const current = loadSessionEntry(scope);
        expect(current?.displayName).toBe(name);
        expect(current?.titleFallbackReady).toBeUndefined();
        expect(current?.updatedAt).toBe(1);
        expect(generate).not.toHaveBeenCalled();
        expect(reader).toHaveBeenCalledOnce();
        expect(write).toHaveBeenCalledOnce();
      } finally {
        release.resolve();
        turn.resolve(delivered);
        vi.useRealTimers();
      }
    },
  );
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
    generate
      .mockImplementationOnce(async () => {
        throw new Error("utility still unavailable");
      })
      .mockResolvedValueOnce("Release review");
    const later = createDeferredCore<readonly DeliveredChatSendReply[] | void>();
    scheduleChatDashboardSessionTitle(
      {
        ...scope,
        admittedSessionId: scope.sessionId,
        cfg,
        context,
        request: { rawMessage: "Review this", normalizedAttachments: [] },
      },
      later.promise,
      inputAnchor,
    );
    try {
      await vi.waitFor(() => expect(generate).toHaveBeenCalledTimes(2));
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
