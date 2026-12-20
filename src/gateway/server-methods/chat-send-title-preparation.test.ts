import { StatementSync } from "node:sqlite";
import { expect, it, vi } from "vitest";
import { observeSqliteReadSql } from "../../../test/helpers/sqlite-statement-execution-counter.js";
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
import { createDeferredCore } from "../../shared/deferred.js";
import { resolveOpenClawAgentSqlitePath } from "../../state/openclaw-agent-db.paths.js";
import {
  withOpenClawTestState,
  type OpenClawTestState,
} from "../../test-utils/openclaw-test-state.js";
import { generateWorktreeSessionTitle } from "../dashboard-session-title.js";
import { createDirectChatContext } from "../server-chat.agent-events.test-helpers.js";
import { sessionTitleRequests } from "../session-title-state.js";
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
    sessionKey: "agent:main:dashboard:title-test",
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
  const pending = createDeferredCore();
  const dispose = sessionChanges.subscribe((change) => {
    if (
      "sessionKey" in change &&
      change.sessionKey === scope.sessionKey &&
      sessionTitleRequests.isPending(scope)
    ) {
      pending.resolve();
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
    pending: pending.promise,
    dispose,
    reply: async (text = "The release needs a staged rollout with monitoring.", noise = 0) => {
      for (let index = 0; index < noise; index++) {
        await appendTranscriptMessage(scope, {
          cwd: state.workspaceDir,
          message: { role: "toolResult", content: "Tool output" },
        });
      }
      for (const message of [
        { role: "toolResult", content: "Private tool output" },
        { role: "assistant", content: [{ type: "thinking", thinking: "Private reasoning" }] },
        { role: "assistant", content: text },
        { role: "assistant", content: "Hidden reply", display: false },
      ]) {
        await appendTranscriptMessage(scope, { cwd: state.workspaceDir, message });
      }
      const dispatch = createReplyDispatch("title-reply");
      const dispatcher = createReplyDispatcher(dispatch.dispatcherOptions);
      dispatcher.sendToolResult({ text: "Private tool output" });
      dispatcher.sendBlockReply({ text: "Private reasoning", isReasoning: true });
      dispatcher.sendFinalReply({ text });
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

it.each(["persisted", "failed"])("publishes pending and %s title settlement", async (outcome) => {
  await withTitle({ legacyPath: true }, async ({ scope, context, start, finish }) => {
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
  {
    message: `https://example.test/${"release".repeat(150)} review`,
    deferred: false,
  },
])("names $message at the opening turn's expected boundary", async ({ message, deferred }) => {
  await withTitle({}, async ({ scope, pending, append, reply, start, finish }) => {
    await append(message);
    const turn = createDeferredCore<readonly DeliveredChatSendReply[] | void>();
    const started = start(message, turn.promise);
    try {
      if (deferred) {
        await pending;
        expect(generate).not.toHaveBeenCalled();
        const replies = await reply();
        expect(generate).not.toHaveBeenCalled();
        turn.resolve(replies);
      } else {
        await vi.waitFor(() => expect(generate).toHaveBeenCalledOnce());
      }
      await started;
      expect(generate).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          userMessage: deferred
            ? `User: ${message}\nAssistant: The release needs a staged rollout with monitoring.`
            : message.length > 240
              ? `${message.slice(0, 237)}...`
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

it.each(["Opening reply", undefined])(
  "does not borrow a later turn's reply when the opening reply is %s",
  async (openingReply) => {
    await withTitle({}, async ({ pending, append, reply, start, finish }) => {
      await append("Review this");
      const turn = createDeferredCore<readonly DeliveredChatSendReply[] | void>();
      const started = start("Review this", turn.promise);
      try {
        await pending;
        const replies = openingReply ? await reply(openingReply, 45) : undefined;
        await append("A later unrelated request");
        await reply("A later unrelated answer");
        turn.resolve(replies);
        await started;
        expect(generate).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({
            userMessage: openingReply
              ? `User: Review this\nAssistant: ${openingReply}`
              : "Review this",
          }),
        );
        await finish();
      } finally {
        turn.resolve();
        await started;
      }
    });
  },
);

it("retries an identical later short input immediately and again after its turn", async () => {
  await withTitle({}, async ({ cfg, scope, context, pending, append, reply, start, fail }) => {
    await append("Review this");
    const opening = createDeferredCore<readonly DeliveredChatSendReply[] | void>();
    const first = start("Review this", opening.promise);
    await pending;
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
    async ({ cfg, scope, pending, append, reply, start, finish }) => {
      await append("Review this");
      const turn = createDeferredCore<readonly DeliveredChatSendReply[] | void>();
      const started = start("Review this", turn.promise);
      try {
        await pending;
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
