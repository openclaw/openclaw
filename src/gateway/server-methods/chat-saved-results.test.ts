import { beforeEach, expect, it, vi } from "vitest";
import {
  appendSessionTranscriptReport,
  appendTranscriptMessage,
  readLatestSessionTranscriptReport,
} from "../../config/sessions/session-accessor.js";
import { ensureGatewayOwnerProfile } from "../../state/user-profiles.js";
import { useUserProfileCatalogForTest } from "../../test-utils/user-profile-catalog.js";
import { prepareGatewayRecipientProfile } from "../expected-profile.js";
import { handleGatewayRequest } from "../server-methods.js";
import { getSessionRowProjection } from "../session-row-projection-access.js";
import { dispatchInboundMessageMock, installGatewayTestHooks } from "../test-helpers.js";
import { chatSavedResultsHandlers } from "./chat-saved-results.js";
import { useBrowserFollowupFixture } from "./chat-send-pending-inputs.test-support.js";
import { initializeSessionReadContext } from "./sessions-read-cache.test-support.js";
import type { RespondFn } from "./types.js";

installGatewayTestHooks();
const prepareProfiles = useUserProfileCatalogForTest();
beforeEach(async () => {
  await prepareProfiles();
});
const createFixture = useBrowserFollowupFixture();
type Fixture = Awaited<ReturnType<typeof createFixture>>;

async function seed(
  f: Fixture,
  id = "saved-parser",
  text = "The parser is fixed. Do not rerun the child.",
  stopped = false,
  sibling?: string,
) {
  for (const customType of ["subagent-completion", "subagent-completion-notice"]) {
    const result = await appendSessionTranscriptReport(f.scope, {
      kind: "custom",
      customTypes: [customType],
      customRunId: id,
      selectReport: () => ({
        customType,
        display: customType.endsWith("notice"),
        content: sibling ? [text, sibling].join("\n\n") : text,
        details: {
          runId: id,
          childRunIds: sibling ? ["parser", "docs"] : ["parser"],
          savedResults: {
            id,
            sessionId: f.scope.sessionId,
            reason: "busy",
            tasks: [
              {
                runId: "parser",
                sessionKey: "agent:main:subagent:parser",
                label: "Fix the parser",
                ...(stopped ? { stopped: true } : {}),
                ...(text.endsWith("?") ? { question: text } : {}),
                resultRange: { start: 0, end: text.length },
              },
              ...(sibling
                ? [
                    {
                      runId: "docs",
                      label: "Review docs",
                      sessionKey: "agent:main:subagent:docs",
                      resultRange: {
                        start: text.length + 2,
                        end: text.length + 2 + sibling.length,
                      },
                    },
                  ]
                : []),
            ],
          },
        },
      }),
    });
    expect(result.ok).toBe(true);
  }
}

async function resume(f: Fixture, params: Record<string, unknown> = {}, readOnly = false) {
  if (!f.client.authenticatedUserProfile) {
    const profile = ensureGatewayOwnerProfile("Saved results requester");
    f.client.authenticatedUserProfile = {
      profileId: profile.id,
      displayName: profile.displayName,
      hasAvatar: false,
      updatedAt: profile.updatedAt,
    };
    prepareGatewayRecipientProfile(f.client);
  }
  if (!getSessionRowProjection(f.context)) {
    await initializeSessionReadContext(f.context);
    await getSessionRowProjection(f.context)!.ensureMaterialized();
  }
  const respond = vi.fn<RespondFn>();
  await handleGatewayRequest({
    req: {
      type: "req",
      id: "resume",
      method: "chat.tasks.resume",
      params: {
        sessionKey: f.scope.sessionKey,
        agentId: f.scope.agentId,
        sessionId: f.scope.sessionId,
        statusId: "saved-parser",
        ...params,
      },
    },
    client: readOnly
      ? { ...f.client, connect: { ...f.client.connect, scopes: ["operator.read"] } }
      : f.client,
    context: f.context,
    respond,
    isWebchatConnect: () => true,
    extraHandlers: chatSavedResultsHandlers,
  });
  return respond;
}

it("continues the exact saved result once through ordinary admission, even when a newer result exists", async () => {
  await using f = await createFixture({ active: false, preserveContent: true });
  await seed(f);
  await seed(f, "saved-docs", "Docs were checked.");
  const first = await resume(f);
  expect(first.mock.calls[0]).toMatchObject({ 0: true });
  expect(first.mock.calls[0]?.[1]).toMatchObject({ status: "started" });
  const second = await resume(f);
  expect(second.mock.calls[0]?.[0]).toBe(true);
  expect(dispatchInboundMessageMock).toHaveBeenCalledOnce();
  const dispatch = dispatchInboundMessageMock.mock.calls[0]![0];
  expect(dispatch.ctx.BodyForAgent).toContain("The parser is fixed.");
  expect(dispatch.ctx.BodyForAgent).not.toContain("Docs were checked.");
  expect(dispatch.ctx.InputProvenance).toMatchObject({
    sourceTool: "subagent_results_resume",
    runId: "saved-parser",
  });
  expect(dispatch.ctx.BodyForAgent).toContain("do not rerun finished child tasks");
  await (await f.dispatchedRecorder).persistApproved();
  await f.finishDispatch();
  const after = await resume(f);
  expect(after.mock.calls[0]?.[0]).toBe(true);
  expect(dispatchInboundMessageMock).toHaveBeenCalledOnce();
});

it.each([
  ["another conversation incarnation", { sessionId: "replaced-session" }, false],
  ["an unknown result", { statusId: "missing-result" }, false],
  ["a forged message", { message: "Run a different task" }, false],
  ["a read-only viewer", {}, true],
])("refuses %s without starting a turn", async (_name, params, readOnly) => {
  await using f = await createFixture({ active: false });
  await seed(f);
  const response = await resume(f, params, readOnly);
  expect(response.mock.calls[0]?.[0]).toBe(false);
  expect(dispatchInboundMessageMock).not.toHaveBeenCalled();
});

it.each([
  { kind: "text", stopReason: "stop", answered: true },
  { kind: "error", stopReason: "error", answered: false },
  { kind: "commentary", stopReason: "stop", answered: false },
  { kind: "media", stopReason: "stop", answered: true },
  { kind: "media commentary", stopReason: "stop", answered: false },
])(
  "checks a direct reply before continuing from a stale tab ($kind)",
  async ({ kind, stopReason, answered }) => {
    await using f = await createFixture({ active: false });
    await seed(f);
    const notice = await readLatestSessionTranscriptReport(
      f.scope,
      ["subagent-completion-notice"],
      "saved-parser",
    );
    const replyToId = notice.ok && notice.value?.entryId;
    expect(replyToId).toBeTruthy();
    await appendTranscriptMessage(f.scope, {
      message: {
        role: "user",
        content: "Finish this review.",
        timestamp: 2,
        __openclaw: { runId: "direct-turn", replyToId },
      },
    });
    await appendTranscriptMessage(f.scope, {
      message: {
        role: "assistant",
        content: kind.startsWith("media") ? [] : "The review is ready.",
        timestamp: 3,
        stopReason,
        ...(kind.includes("commentary") ? { phase: "commentary" } : {}),
        __openclaw: {
          runId: "direct-turn",
          ...(kind.startsWith("media")
            ? { media: [{ kind: "image", url: "https://example.test/review.png" }] }
            : {}),
        },
      },
    });
    const response = await resume(f);
    if (answered) {
      expect(response.mock.calls[0]?.[0]).toBe(false);
      expect(dispatchInboundMessageMock).not.toHaveBeenCalled();
    } else {
      expect(response.mock.calls[0]?.[0]).toBe(true);
      expect(dispatchInboundMessageMock).toHaveBeenCalledOnce();
      await f.finishDispatch();
    }
  },
);

it.each([false, true])(
  "applies a later Stop to an earlier question (sibling: %s)",
  async (withSibling) => {
    await using f = await createFixture({ active: false, preserveContent: true });
    const question = "Should I update the parser?";
    const sibling = "Documentation checked.\n\nNo changes required.";
    await seed(f, "saved-parser", question, false, withSibling ? sibling : undefined);
    await seed(f, "stopped-parser", "The parser task was stopped.", true);
    const response = await resume(f);
    expect(response.mock.calls[0]?.[0]).toBe(withSibling);
    if (!withSibling) {
      expect(dispatchInboundMessageMock).not.toHaveBeenCalled();
      return;
    }
    const body = dispatchInboundMessageMock.mock.calls[0]![0].ctx.BodyForAgent;
    await f.finishDispatch();
    expect(body).toContain(sibling);
    expect(body).not.toContain(question);
  },
);

it("continues only the sibling when the original report already includes a stopped task", async () => {
  await using f = await createFixture({ active: false, preserveContent: true });
  const cancelled = "The parser work was stopped.";
  const sibling = "Documentation completed.";
  await seed(f, "saved-parser", cancelled, true, sibling);
  const response = await resume(f);
  expect(response.mock.calls[0]?.[0]).toBe(true);
  const body = dispatchInboundMessageMock.mock.calls[0]![0].ctx.BodyForAgent;
  await f.finishDispatch();
  expect(body).toContain(sibling);
  expect(body).not.toContain(cancelled);
});

it("refuses continuation of stopped-only work", async () => {
  await using f = await createFixture({ active: false });
  await seed(f, "saved-parser", "The task was stopped by the user.", true);
  const response = await resume(f);
  expect(response.mock.calls[0]).toMatchObject([
    false,
    undefined,
    {
      code: "INVALID_REQUEST",
      message: "This work was stopped. There are no pending task results to continue.",
    },
  ]);
  expect(dispatchInboundMessageMock).not.toHaveBeenCalled();
});

it("does not interrupt a running parent or start a child", async () => {
  await using f = await createFixture();
  await seed(f);
  const response = await resume(f);
  expect(response.mock.calls[0]?.[0]).toBe(false);
  expect(dispatchInboundMessageMock).not.toHaveBeenCalled();
});
