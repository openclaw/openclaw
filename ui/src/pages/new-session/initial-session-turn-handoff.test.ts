import { afterEach, describe, expect, it, vi } from "vitest";
import { createDraftFixture, resetSubmissionMocks } from "./draft-submission-flow.test-support.ts";
import { completeInitialSessionTurn } from "./initial-session-turn-handoff.ts";
import { InstantThreadHandoff } from "./instant-thread-handoff.ts";
import { createNewSessionRouteData } from "./location.test-support.ts";
import * as rejected from "./rejected-initial-turn.ts";
import { StartedSessionNavigation } from "./started-session-navigation.ts";

afterEach(resetSubmissionMocks);

function preview(key: string, ready = Promise.resolve()) {
  const { context } = createDraftFixture();
  const client = context.gateway.snapshot.client;
  if (!client) {
    throw new Error("fixture requires authenticated client");
  }
  const navigatePreview = vi.fn(() => ready);
  Object.defineProperty(context, "router", {
    value: {
      getState: () => ({ location: undefined }),
      subscribe: () => () => {},
      navigate: navigatePreview,
    },
  });
  const instant = new InstantThreadHandoff(
    context,
    key,
    "main",
    {
      data: createNewSessionRouteData(),
      page: document.createElement("div"),
      release: vi.fn(),
      synchronizeGateway: vi.fn(),
    },
    null,
  );
  const navigation = new StartedSessionNavigation();
  const navigate = vi.spyOn(navigation, "navigate").mockResolvedValue();
  const options = {
    context,
    client,
    agentId: "main",
    instant,
    navigation,
    isCurrent: () => true,
    clearDraft: vi.fn(async () => {}),
    completeInBackground: () => false,
    finishNavigation: vi.fn(),
  };
  return { key, options, navigate, navigatePreview };
}

describe("first-turn publication", () => {
  it("preserves widget-prompt provenance on a rejected initial turn retained for retry", async () => {
    const { key, options } = preview("agent:main:widget-rejected-turn");
    try {
      let widgetPromptAtCall: boolean | undefined;
      const retainRejected = vi
        .spyOn(rejected, "retainRejectedInitialTurn")
        .mockImplementation(({ widgetPrompt }) => {
          widgetPromptAtCall = widgetPrompt;
          return false;
        });
      await completeInitialSessionTurn({
        ...options,
        result: {
          key,
          initialRun: { status: "rejected", error: "model unavailable" },
        },
        // An agent-authored MCP App message sent as a new conversation: the
        // sessions.create request already claimed widgetPrompt provenance.
        turn: {
          text: "Summarize the weekly report",
          attachments: [],
          createdAt: 1,
          widgetPrompt: true,
        },
      });
      expect(retainRejected).toHaveBeenCalledOnce();
      expect(widgetPromptAtCall).toBe(true);
      expect(retainRejected.mock.calls[0]?.[0]).toMatchObject({
        widgetPrompt: true,
        message: "Summarize the weekly report",
      });
    } finally {
      options.instant.dispose();
    }
  });
  it("retires an accepted draft before a slow preview route is ready", async () => {
    const ready = Promise.withResolvers<void>();
    const { key, options, navigatePreview } = preview(
      "agent:main:accepted-before-preview",
      ready.promise,
    );
    const { context, client, clearDraft, instant } = options;
    const completion = completeInitialSessionTurn({
      ...options,
      result: { key, initialRun: { status: "started", runId: "accepted-run" } },
      turn: { text: "Accepted prompt", attachments: [], createdAt: 1 },
    });
    try {
      expect(navigatePreview).toHaveBeenCalled();
      // Acceptance, not lazy route readiness or storage completion, consumes input.
      expect(clearDraft).toHaveBeenCalledOnce();
      expect(context.chatSubmissions.readInitial(key, client)).toBeNull();
    } finally {
      ready.resolve();
      await completion;
      instant.dispose();
    }
  });

  it.each([
    { status: "started", change: "scope" },
    { status: "rejected", change: "request" },
    { status: "started", change: "unchanged" },
    { status: "rejected", change: "unchanged" },
  ] as const)(
    "rechecks $change authority before publishing a $status turn",
    async ({ status, change }) => {
      const { key, options, navigate } = preview("agent:main:dashboard:incognito-private");
      const { context, client, clearDraft, instant } = options;
      try {
        // Settle preview readiness, then invalidate ownership in the microtask
        // between checking readiness and publishing the first-turn result.
        await instant.waitForReady();
        expect(instant.isCurrent()).toBe(true);
        const auth = context.gateway.snapshot.hello?.auth;
        if (!auth) {
          throw new Error("fixture requires authenticated client");
        }
        const retainRejected = vi.spyOn(rejected, "retainRejectedInitialTurn");
        let current = true;
        const completion = completeInitialSessionTurn({
          ...options,
          result: {
            key,
            initialRun:
              status === "started"
                ? { status, runId: "private-run" }
                : { status, error: "synthetic denial" },
          },
          turn: { text: "private incognito first turn", attachments: [], createdAt: 1 },
          isCurrent: () => current,
        });
        queueMicrotask(() => {
          if (change === "scope") {
            auth.recoveryScope = "replacement-principal";
          } else if (change === "request") {
            current = false;
          }
        });
        await completion;
        if (change === "unchanged") {
          expect(navigate).toHaveBeenCalledOnce();
          expect(clearDraft).toHaveBeenCalledOnce();
          if (status === "started") {
            expect(
              context.chatSubmissions.readInitial(key, client)?.message?.content,
            ).toContainEqual({
              type: "text",
              text: "private incognito first turn",
            });
          } else {
            expect(retainRejected).toHaveBeenCalledOnce();
          }
        } else {
          expect(navigate).not.toHaveBeenCalled();
          expect(context.chatSubmissions.readInitial(key, client)).toBeNull();
          expect(retainRejected).not.toHaveBeenCalled();
          expect(JSON.stringify(localStorage)).not.toContain("private incognito first turn");
          if (status === "started") {
            expect(clearDraft).toHaveBeenCalledWith(true, undefined);
          } else {
            expect(clearDraft).not.toHaveBeenCalled();
          }
        }
      } finally {
        instant.dispose();
      }
    },
  );
});
