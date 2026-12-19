import { StatementSync } from "node:sqlite";
import { expect, it, vi } from "vitest";
import { observeSqliteReadSql } from "../../../test/helpers/sqlite-statement-execution-counter.js";
import { resolveSessionStorePathCore } from "../../config/sessions/paths.js";
import * as sessionAccessor from "../../config/sessions/session-accessor.js";
import {
  appendTranscriptMessage,
  loadSessionEntry,
  replaceSessionEntry,
} from "../../config/sessions/session-accessor.js";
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
import { createDirectChatContext } from "../server-chat.agent-events.test-helpers.js";
import { sessionTitleRequests } from "../session-title-state.js";
import { scheduleChatDashboardSessionTitle } from "./chat-send-background.js";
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
  const started = createDeferredCore();
  const generation = createDeferredCore<string>();
  generate.mockReset().mockImplementation(async () => {
    started.resolve();
    return await generation.promise;
  });
  const context = createDirectChatContext({ getRuntimeConfig: () => cfg });
  let title: Promise<boolean> | undefined;
  return {
    scope,
    context,
    generationStarted: started.promise,
    append: async (...contents: string[]) => {
      for (const content of contents) {
        await appendTranscriptMessage(scope, {
          cwd: state.workspaceDir,
          message: { role: "user", content, timestamp: 1 },
        });
      }
    },
    start: async (rawMessage: string, released?: Promise<void>, failOnWarn = false) => {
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
      );
      await Promise.race([started.promise, failed.promise]);
      title = sessionTitleRequests.get(scope);
      expect(title).toBeDefined();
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
    scheduleChatDashboardSessionTitle({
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
    scheduleChatDashboardSessionTitle({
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
        scheduleChatDashboardSessionTitle({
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
        scheduleChatDashboardSessionTitle({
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
    scheduleChatDashboardSessionTitle({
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
