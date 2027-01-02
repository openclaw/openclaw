// @vitest-environment node
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { createDeferred } from "../../../../test/helpers/promise.js";
import { GatewayRequestError } from "../../api/gateway-connect-errors.ts";
import {
  captureChatOutboxAdmission,
  storedChatOutboxScopeKey,
} from "../../lib/chat/outbox-store.ts";
import { sessionsResult } from "../../lib/sessions/session-capability.test-support.ts";
import { sessionMutationGatewayHello } from "../../test-helpers/gateway-methods.ts";
import { getChatAttachmentDataUrl } from "./attachment-payload-store.ts";
import { createStagedAttachment } from "./chat-delivery-attachments.test-support.ts";
import { findChatSendPayload, makeChatHost } from "./chat-host.test-support.ts";
import { row } from "./chat-outbox-recovery.test-support.ts";
import { applyChatPendingInputs } from "./chat-pending-inputs.ts";
import { handleSendChat } from "./chat-send-submit.ts";
import { groupsOf, messagesOf, nativeMessage } from "./chat-thread-fixtures.test-support.ts";
import { readPendingSendStatus } from "./chat-thread-items.ts";
import { buildItems } from "./chat-thread.test-support.ts";
import { splitUnreadSteers } from "./chat-unread-steers.ts";
import { reconcileChatInputCustody, reduceChatSessionProjection } from "./history-merge.ts";
import { handleChatInputHistoryKey, recordNonTranscriptInputHistory } from "./input-history.ts";
import { useChatSendBrowserFixture } from "./outbox-browser.test-support.ts";
import { adoptStartedChatRun } from "./run-lifecycle.ts";

const attachmentDataUrl = "data:application/pdf;base64,JVBERi0xLjQK";

useChatSendBrowserFixture();

it.each([
  "/help x",
  " /HELP x ",
  "/help: x",
  "/help\u00a0x",
  "/help x\n",
  "\n/help x",
  "/help x\ny",
])("sends the task after inline help to the Gateway: %s", async (input) => {
  const host = makeChatHost({
    chatMessage: input,
    requestHandlers: { "chat.send": () => ({ runId: "help-task", status: "started" }) },
  });
  await handleSendChat(host);
  expect(findChatSendPayload(host)).toMatchObject({ message: input.trim() });
  expect(host.request.mock.calls.filter(([method]) => method === "chat.send")).toHaveLength(1);
});

it("sends attached files with an inline-help task and clears them from the composer", async () => {
  const attachment = createStagedAttachment("help-screenshot");
  const host = makeChatHost({
    chatMessage: "/help x",
    chatAttachments: [attachment],
    requestHandlers: { "chat.send": () => ({ runId: "help-task", status: "started" }) },
  });
  await handleSendChat(host);
  expect(findChatSendPayload(host)).toMatchObject({
    message: "/help x",
    attachments: [{ fileName: "brief.pdf" }],
  });
  expect(host).toMatchObject({ chatMessage: "", chatAttachments: [] });
});

it("resends a recalled inline-help question with its pasted text to the Gateway", async () => {
  const forwarded = "/help What do these notes mean?\n\nBudget notes";
  const host = makeChatHost({
    chatMessage: "/help What do these notes mean?",
    chatAttachments: [
      { id: "notes", origin: "paste", mimeType: "text/plain", dataUrl: "data:,Budget notes" },
    ],
    requestHandlers: {
      "chat.send": (params: unknown) => ({
        runId: (params as { idempotencyKey: string }).idempotencyKey,
        status: "ok",
      }),
    },
  });
  await handleSendChat(host);
  expect(findChatSendPayload(host).message).toBe(forwarded);
  await handleChatInputHistoryKey(host, { key: "ArrowUp", selectionStart: 0, selectionEnd: 0 });
  expect(host.chatMessage).toBe(forwarded);
  host.request.mockClear();
  await handleSendChat(host);
  expect(findChatSendPayload(host).message).toBe(forwarded);
});

it.each(["/help", " /HELP ", "/help: ", "/help\nx"])(
  "keeps existing local help behavior for %s",
  async (input) => {
    const host = makeChatHost({ chatMessage: input, requestHandlers: {} });
    await handleSendChat(host);
    expect(host.request).not.toHaveBeenCalledWith("chat.send", expect.anything());
    expect(host.chatMessages).toHaveLength(1);
  },
);

it("keeps an inline-help task recoverable when session sending is disabled", async () => {
  const host = makeChatHost({
    chatMessage: "/help x",
    requestHandlers: {},
    sessionsResult: sessionsResult(
      [row("agent:main", { sendDisabledReason: "Session sending is disabled." })],
      0,
    ),
  });
  await handleSendChat(host);
  expect(host.request).not.toHaveBeenCalledWith("chat.send", expect.anything());
  expect(host.chatMessage).toBe("/help x");
});

it.each([
  "local",
  "history first",
  "unknown target",
  "late steer",
  "consumed first",
  "idle",
  "opaque thread",
])("hands off a %s correction to its Gateway message", async (mode) => {
  const sessionKey = mode === "opaque thread" ? "agent:main:main:thread:$Ab" : "main";
  const runId = "steer-input";
  const input = {
    id: "correction",
    runId,
    acceptedAt: 1,
    state: "queued" as const,
    message: { role: "user", content: "correction" },
  };
  const steer = {
    items: [{ ...input, steerNow: { status: "blocked" as const, tools: [] } }],
    total: 1,
  };
  const host = makeChatHost({
    chatMessage: "/steer correction",
    selfUser: { id: "viewer", name: "Viewer" },
    sessionKey,
    hello: {
      ...sessionMutationGatewayHello(),
      snapshot: {
        sessionDefaults: {
          defaultAgentId: "main",
          mainKey: "main",
          mainSessionKey: "agent:main:main",
        },
      },
    },
    chatRunId: mode === "local" || mode === "history first" ? "original" : null,
    sessionsResult:
      mode === "unknown target"
        ? {
            ...sessionsResult([row("main", { hasActiveRun: true, status: "running" })], 0),
            path: "",
          }
        : null,
    requestHandlers: {
      "chat.send": () => {
        if (mode === "history first") {
          applyChatPendingInputs(host, steer);
        }
        return { runId, status: "started" };
      },
    },
  });
  await handleSendChat(host);
  const cached = host.chatMessages;
  if (mode === "unknown target") {
    host.chatRunId = "original";
    const prompt = nativeMessage("user", "Prompt", 1, {
      idempotencyKey: "original:user",
      seq: 1,
    });
    reduceChatSessionProjection(host, { type: "runDelta", runId: "original", seq: 1 });
    reduceChatSessionProjection(host, { type: "messagePersisted", message: prompt });
    expect(host.chatMessages).toEqual([prompt, ...cached]);
    reduceChatSessionProjection(host, { type: "snapshotLoaded", messages: [prompt] });
    expect(host.chatMessages).toEqual([prompt, ...cached]);
    const reply = nativeMessage("assistant", "Draft complete", 2, {
      id: "answer",
      runId: "original",
      seq: 2,
    });
    reduceChatSessionProjection(host, { type: "messagePersisted", message: reply });
    expect(host.chatMessages).toEqual([prompt, reply, ...cached]);
  }
  if (mode === "history first") {
    expect(messagesOf(groupsOf(buildItems({ messages: cached })))).toEqual(cached);
    const earlier = {
      ...steer.items[0]!,
      id: "previous",
      runId: "other",
      acceptedAt: 0,
      message: { role: "user", content: "earlier" },
    };
    const items = buildItems({
      messages: splitUnreadSteers(cached, {}).read,
      pendingInputs: [earlier, ...steer.items],
    });
    expect(messagesOf(groupsOf(items))).toEqual([earlier.message, input.message]);
  }
  const reopen = () => {
    const pane = makeChatHost({
      client: host.client,
      chatSubmissions: host.chatSubmissions,
      sessionKey: mode === "opaque thread" ? sessionKey : "agent:main:main",
      hello: host.hello,
    });
    reduceChatSessionProjection(pane, { type: "snapshotLoaded", messages: cached });
    return pane;
  };
  const reopened = reopen();
  if (mode === "idle" || mode === "local" || mode === "late steer") {
    reconcileChatInputCustody(reopened, { items: [input], total: 1 });
    const items = buildItems({
      messages: reopened.chatMessages,
      pendingInputs: [input],
      workerSetupPending: true,
    });
    expect(items.filter((item) => item.kind === "notice").map((item) => item.text)).toEqual([
      "Received · setting up device",
    ]);
    expect(items.filter((item) => item.kind === "group")).toHaveLength(1);
  }
  if (mode === "local") {
    expect(cached[0]).toMatchObject({ __openclaw: { senderId: "viewer" } });
    const fresh = makeChatHost({ sessionKey: host.sessionKey, hello: host.hello });
    reduceChatSessionProjection(fresh, { type: "snapshotLoaded", messages: cached });
    applyChatPendingInputs(fresh, { items: [{ ...input, queued: true }], total: 1 });
    expect(fresh.chatMessages).toEqual([]);
    const original = {
      role: "user",
      content: "original",
      __openclaw: { id: "first", seq: 1, idempotencyKey: "original:user" },
    };
    reduceChatSessionProjection(host, { type: "messagePersisted", message: original });
    expect(host.chatMessages).toHaveLength(2);
    expect(host.chatMessages).toEqual(expect.arrayContaining([original, ...reopened.chatMessages]));
  }
  if (mode !== "consumed first") {
    reconcileChatInputCustody(reopened, undefined, [{ runId, state: "pending" }]);
    expect(readPendingSendStatus(reopened.chatMessages[0])?.state).toBe("sending");
  }
  if (mode === "late steer") {
    applyChatPendingInputs(reopened, steer);
  }
  reconcileChatInputCustody(reopened, undefined, [
    { runId, state: "consumed", consumedByEventId: "saved" },
  ]);
  expect(reopened.chatMessages).toHaveLength(1);
  expect(readPendingSendStatus(reopened.chatMessages[0])).toBeNull();
  if (mode === "consumed first") {
    const next = nativeMessage("user", "Next", 3, { idempotencyKey: "next:user", seq: 3 });
    const older = nativeMessage("user", "Older", 1, { idempotencyKey: "older:user", seq: 1 });
    for (const delivery of ["live", "snapshot", "late run"]) {
      const pane = reopen();
      if (delivery !== "late run") {
        adoptStartedChatRun(pane, "next", 3);
      }
      if (delivery === "live") {
        reduceChatSessionProjection(pane, { type: "messagePersisted", message: next });
      } else {
        reduceChatSessionProjection(pane, {
          type: "snapshotLoaded",
          messages: delivery === "snapshot" ? [next] : [older, next],
        });
      }
      if (delivery === "late run") {
        adoptStartedChatRun(pane, "next", 3);
      }
      const expected = [
        ...(delivery === "late run" ? [older] : []),
        ...reopened.chatMessages,
        next,
      ];
      expect(pane.chatMessages).toHaveLength(expected.length);
      expect(pane.chatMessages).toEqual(expect.arrayContaining(expected));
      pane.sessions.dispose();
    }
  }
  if (mode === "local") {
    const items = buildItems({
      messages: reopened.chatMessages,
      runId: "original",
      stream: "Draft so far",
    });
    expect(items[0]).toMatchObject({ kind: "stream", text: "Draft so far" });
  }
  expect(reopen().chatMessages).toEqual(reopened.chatMessages);
  const saved = {
    role: "user",
    content: "correction",
    __openclaw: { id: "saved", seq: 2, idempotencyKey: runId + ":user" },
  };
  reduceChatSessionProjection(reopened, { type: "messagePersisted", message: saved });
  expect(reopened.chatMessages).toEqual([saved]);
});

it.each(["/steer Change", "Change"])(
  "keeps a consumed %s after its visible prompt when the run ID arrives",
  async (chatMessage) => {
    const prompt = nativeMessage("user", "Prompt", 1, { idempotencyKey: "run:user", seq: 1 });
    const host = makeChatHost({
      sessionKey: "main",
      chatMessages: [prompt],
      chatMessage,
      chatRunId: null,
      sessionsResult: {
        ...sessionsResult([row("main", { hasActiveRun: true, status: "running" })], 0),
        path: "",
      },
      requestHandlers: {
        "chat.send": ({ idempotencyKey }: { idempotencyKey: string }) => ({
          runId: idempotencyKey,
          status: "started",
        }),
      },
    });
    await handleSendChat(host, undefined, { followUpMode: "steer" });
    const runId = String(findChatSendPayload(host).idempotencyKey);
    reconcileChatInputCustody(host, undefined, [
      { runId, state: "consumed", consumedByEventId: "saved" },
    ]);
    adoptStartedChatRun(host, "run", 1);
    expect(host.chatMessages).toMatchObject([prompt, { content: [{ text: "Change" }] }]);
    expect(readPendingSendStatus(host.chatMessages[1])).toBeNull();
  },
);

describe.each(["steer", "redirect"] as const)("handleSendChat /%s recovery", (command) => {
  const draft = `/${command} correction`;
  const commandHost = (response: unknown, overrides: Parameters<typeof makeChatHost>[0] = {}) =>
    makeChatHost({ chatMessage: draft, requestHandlers: { "chat.send": response }, ...overrides });

  it.each(
    command === "steer"
      ? (["error", "rejected", "started", "ok"] as const)
      : (["timeout", "rejected", "in_flight", "ok"] as const),
  )("settles a %s command ACK", async (status) => {
    const failed = ["timeout", "error", "rejected"].includes(status);
    const attachment = createStagedAttachment(`${command}-${status}`);
    const host = commandHost(
      () => {
        if (status === "rejected") {
          throw new GatewayRequestError({ code: "UNAVAILABLE", message: "Request rejected" });
        }
        return { runId: "command-run", status };
      },
      { chatAttachments: [attachment], ...(failed ? {} : { chatRunId: "active-run" }) },
    );
    if (status === "rejected") {
      host.chatMessages = [{ role: "user", content: draft }];
      host.chatMessage = "Unsent draft";
      await handleChatInputHistoryKey(host, { key: "ArrowUp", selectionStart: 0, selectionEnd: 0 });
    }
    await handleSendChat(host);
    expect(findChatSendPayload(host).attachments).toMatchObject([{ fileName: "brief.pdf" }]);
    expect(host).toMatchObject({
      chatMessage: failed ? draft : "",
      chatAttachments: failed ? [{ id: attachment.id }] : [],
    });
    expect(getChatAttachmentDataUrl(failed ? host.chatAttachments[0]! : attachment)).toBe(
      failed ? attachmentDataUrl : null,
    );
    if (status === "rejected") {
      const end = draft.length;
      await handleChatInputHistoryKey(host, {
        key: "ArrowDown",
        selectionStart: end,
        selectionEnd: end,
      });
      expect(host.chatMessage).toBe("Unsent draft");
    }
    if (failed) {
      expect(host.chatQueue).toEqual([]);
      expect(host.chatError).toBeTruthy();
    } else {
      expect(host.chatRunId).toBe(
        command === "redirect" && status !== "ok" ? "command-run" : "active-run",
      );
      expect(host.chatComposerFallbackByScope).toEqual({});
      expect(host.chatError).toBeFalsy();
      if (command === "steer" && status === "started") {
        expect(host.chatMessages).toMatchObject([
          { role: "user", __openclaw: { idempotencyKey: "command-run:user" } },
        ]);
      } else {
        const content =
          command === "steer" ? "Steered." : status === "ok" ? "Redirected." : "Redirecting…";
        expect(host.chatMessages).toContainEqual(
          expect.objectContaining({ role: "system", content }),
        );
      }
    }
  });

  it.each([false, true])("preserves edits (navigated: %s)", async (navigated) => {
    const acknowledgment = createDeferred<{ runId: string; status: "timeout" }>();
    const attachment = createStagedAttachment("submitted-file");
    const host = commandHost(
      () => acknowledgment.promise,
      navigated ? { sessionKey: "agent:main:first", chatAttachments: [attachment] } : {},
    );
    const submittedScopeKey = storedChatOutboxScopeKey(
      captureChatOutboxAdmission(host, host.sessionKey).scope,
    );

    const send = handleSendChat(host);
    await vi.waitFor(() => expect(findChatSendPayload(host)).toBeDefined());
    if (navigated) {
      host.sessionKey = "agent:main:second";
      host.chatMessage = "Other draft";
      host.chatError = "Other error";
    } else {
      host.chatMessage = "Newer draft";
      host.chatAttachments = [attachment];
    }
    acknowledgment.resolve({ runId: "command-run", status: "timeout" });
    await send;

    if (navigated) {
      expect(host).toMatchObject({ chatMessage: "Other draft", chatError: "Other error" });
      const fallbacks = host.chatComposerFallbackByScope;
      expect(Object.keys(fallbacks)).toEqual([submittedScopeKey]);
      const fallback = fallbacks[submittedScopeKey]!;
      expect(fallback.message).toBe(draft);
      expect(getChatAttachmentDataUrl(fallback.attachments[0]!)).toBe(attachmentDataUrl);
    } else {
      expect(host).toMatchObject({ chatMessage: "Newer draft", chatAttachments: [attachment] });
      expect(getChatAttachmentDataUrl(attachment)).toBe(attachmentDataUrl);
    }
  });

  if (command === "redirect") {
    it("does not send files after navigation", async () => {
      const attachment = createStagedAttachment("redirect-route");
      const host = commandHost({ status: "ok" }, { chatAttachments: [attachment] });
      const send = handleSendChat(host);
      host.sessionKey = "agent:main:other";
      await send;
      expect(host.request.mock.calls.filter(([method]) => method === "chat.send")).toEqual([]);
      expect(host).toMatchObject({ chatMessage: draft, chatAttachments: [attachment] });
      expect(getChatAttachmentDataUrl(attachment)).toBe(attachmentDataUrl);
    });
  }
  it("keeps an opaque sibling out of rejected command recovery", async () => {
    const first = "agent:main:main:thread:$Ab";
    const second = "agent:main:main:thread:$ab";
    const acknowledgement = createDeferred<{ runId: string; status: "timeout" }>();
    const attachment = createStagedAttachment(`matrix-${command}`);
    const host = commandHost(() => acknowledgement.promise, {
      sessionKey: first,
      chatAttachments: [attachment],
    });
    const captured = storedChatOutboxScopeKey(captureChatOutboxAdmission(host, first).scope);
    const send = handleSendChat(host);
    onTestFinished(async () => {
      acknowledgement.resolve({ runId: "matrix-command", status: "timeout" });
      await send;
    });
    await vi.waitFor(() => expect(findChatSendPayload(host)).toBeDefined());
    host.sessionKey = second;
    host.chatMessage = "";
    host.chatAttachments = [];
    host.chatError = "Sibling error";
    acknowledgement.resolve({ runId: "matrix-command", status: "timeout" });
    await send;
    expect(host).toMatchObject({
      chatMessage: "",
      chatAttachments: [],
      chatError: "Sibling error",
    });
    expect(Object.keys(host.chatComposerFallbackByScope)).toEqual([captured]);
    expect(host.chatComposerFallbackByScope[captured]?.message).toBe(draft);
  });
});

it("keeps a run command's captured recovery scope when defaults change during its reply", async () => {
  const pending = createDeferred<{ runId: string; status: "timeout" }>();
  const attachment = createStagedAttachment("captured-scope-file");
  const host = makeChatHost({
    sessionKey: "main",
    chatMessage: "/redirect correction",
    chatAttachments: [attachment],
    agentsList: { defaultId: "main", mainKey: "main", scope: "per-sender", agents: [] },
    requestHandlers: { "chat.send": () => pending.promise },
  });
  const captured = storedChatOutboxScopeKey(
    captureChatOutboxAdmission(host, host.sessionKey).scope,
  );
  const send = handleSendChat(host);
  await vi.waitFor(() => expect(findChatSendPayload(host)).toBeDefined());
  host.agentsList = { defaultId: "work", mainKey: "workspace", scope: "per-sender", agents: [] };
  host.chatMessage = "New owner's draft";
  pending.resolve({ runId: "held-command", status: "timeout" });
  await send;
  expect(host.chatMessage).toBe("New owner's draft");
  expect(Object.keys(host.chatComposerFallbackByScope)).toEqual([captured]);
  expect(host.chatComposerFallbackByScope[captured]?.message).toBe("/redirect correction");
  expect(
    getChatAttachmentDataUrl(host.chatComposerFallbackByScope[captured]!.attachments[0]!),
  ).toBe(attachmentDataUrl);
});

describe("sending a recalled prompt over a reply draft", () => {
  const replyTarget = { messageId: "budget", text: "Budget review" };
  const draft = {
    chatMessage: "Draft about the budget",
    chatReplyTarget: replyTarget,
    chatAttachments: [
      {
        id: "notes",
        origin: "paste" as const,
        mimeType: "text/plain",
        dataUrl: "data:,Budget notes",
      },
    ],
  };
  const recallAndSend = async (recalled: string, requestHandlers: Record<string, unknown>) => {
    const host = makeChatHost({ ...draft, requestHandlers });
    recordNonTranscriptInputHistory(host, recalled);
    await handleChatInputHistoryKey(host, { key: "ArrowUp", selectionStart: 0, selectionEnd: 0 });
    expect(host.chatMessage).toBe(recalled);
    await handleSendChat(host);
    return host;
  };

  it.each(["/help", "/model"])(
    "keeps the reply and paste on the restored draft after %s",
    async (command) => {
      const host = await recallAndSend(command, {
        "sessions.describe": () => ({ session: row("main", { model: "example-model" }) }),
      });
      expect(host.request.mock.calls.filter(([method]) => method === "chat.send")).toHaveLength(0);
      expect(host).toMatchObject(draft);
      if (command === "/model") {
        expect(host.chatMessages).toContainEqual(
          expect.objectContaining({ content: "**Current model:** `example-model`" }),
        );
      }
      await handleChatInputHistoryKey(host, { key: "ArrowUp", selectionStart: 0, selectionEnd: 0 });
      expect(host.chatMessage).toBe(command);
    },
  );

  it("applies a recalled /usage mode and keeps the paste on the restored draft", async () => {
    const host = await recallAndSend("/usage tokens", {
      "sessions.patch": () => ({ ok: true }),
      "sessions.list": () => ({ sessions: [] }),
    });
    expect(host.request).toHaveBeenCalledWith(
      "sessions.patch",
      expect.objectContaining({ responseUsage: "tokens" }),
    );
    expect(host).toMatchObject(draft);
  });

  it.each([
    "/models",
    "/status",
    "/whoami",
    "/model list",
    "/model status",
    "/goal status",
    "/goal clear",
    "/loop status",
    "/loop STATUS",
    "/loop help",
    "/loop HeLp",
    "/acp doctor",
    "/acp DoCtOr",
    "/acp doctor unexpected",
    "/acp sessions",
    "/acp install",
  ])("sends only %s and keeps the reply and paste on the restored draft", async (command) => {
    const host = await recallAndSend(command, {
      "chat.send": (params: unknown) => ({
        runId: (params as { idempotencyKey: string }).idempotencyKey,
        status: "started",
      }),
    });
    expect(findChatSendPayload(host).message).toBe(command);
    expect(host).toMatchObject(draft);
  });

  it("keeps the whole draft, files included, when /models is recalled", async () => {
    const brief = {
      id: "brief",
      mimeType: "application/pdf",
      fileName: "brief.pdf",
      dataUrl: attachmentDataUrl,
    };
    const host = makeChatHost({
      ...draft,
      chatAttachments: [...draft.chatAttachments, brief],
      requestHandlers: {
        "chat.send": (params: unknown) => ({
          runId: (params as { idempotencyKey: string }).idempotencyKey,
          status: "started",
        }),
      },
    });
    recordNonTranscriptInputHistory(host, "/models");
    await handleChatInputHistoryKey(host, { key: "ArrowUp", selectionStart: 0, selectionEnd: 0 });
    await handleSendChat(host);
    const payload = findChatSendPayload(host);
    expect(payload.message).toBe("/models");
    expect(payload.attachments).toBeUndefined();
    expect(host.chatAttachments.map((attachment) => attachment.id)).toEqual(["notes", "brief"]);
  });

  it("keeps the reply link and the paste when /status is typed while replying", async () => {
    const host = makeChatHost({
      ...draft,
      chatMessage: "/status",
      chatReplyTarget: { messageId: "budget", sourceMessageId: "entry-budget", text: "Budget" },
      requestHandlers: {
        "chat.send": (params: unknown) => ({
          runId: (params as { idempotencyKey: string }).idempotencyKey,
          status: "started",
        }),
      },
    });
    await handleSendChat(host);
    const payload = findChatSendPayload(host);
    expect(payload.message).toBe("/status");
    expect(payload.replyToId).toBe("entry-budget");
    expect(host.chatAttachments).toEqual(draft.chatAttachments);
  });

  const started = (params: unknown) => ({
    runId: (params as { idempotencyKey: string }).idempotencyKey,
    status: "started",
  });
  const linkedReply = { messageId: "budget", sourceMessageId: "entry-budget", text: "Budget" };

  it.each([
    [
      "/model openai/gpt-4o-mini Summarize these notes:",
      "/model openai/gpt-4o-mini Summarize these notes:\n\nBudget notes",
    ],
    ["/skill review", "/skill review\n\nBudget notes"],
    ["/compact", "/compact Budget notes"],
    ["/whoami Summarize the notes below", "/whoami Summarize the notes below\n\nBudget notes"],
    ["/goal", "/goal\n\nBudget notes"],
    ["/goal start Review the budget", "/goal start Review the budget\n\nBudget notes"],
    ["/goal edit Review the budget", "/goal edit Review the budget\n\nBudget notes"],
    ["/goal pause", "/goal pause\n\nBudget notes"],
    ["/loop", "/loop\n\nBudget notes"],
    ["/loop 10m Review the budget", "/loop 10m Review the budget\n\nBudget notes"],
    ["/loop status of the budget", "/loop status of the budget\n\nBudget notes"],
    ["/loop help\n  Review the budget", "/loop help\n  Review the budget\n\nBudget notes"],
    ["/loop stop", "/loop stop\n\nBudget notes"],
    [
      "/acp steer Review the budget\n  Keep the details",
      "/acp steer Review the budget\n  Keep the details\n\nBudget notes",
    ],
    ["/acp set instructions", "/acp set instructions\n\nBudget notes"],
  ])("sends the paste with a recalled %s command", async (command, expected) => {
    const host = makeChatHost({
      ...draft,
      chatReplyTarget: linkedReply,
      requestHandlers: { "chat.send": started },
    });
    recordNonTranscriptInputHistory(host, command);
    await handleChatInputHistoryKey(host, { key: "ArrowUp", selectionStart: 0, selectionEnd: 0 });
    await handleSendChat(host);
    expect(findChatSendPayload(host).message).toBe(expected);
  });

  it("sends a reply chosen after recalling /status", async () => {
    const host = makeChatHost({ ...draft, requestHandlers: { "chat.send": started } });
    recordNonTranscriptInputHistory(host, "/status");
    await handleChatInputHistoryKey(host, { key: "ArrowUp", selectionStart: 0, selectionEnd: 0 });
    host.chatReplyTarget = linkedReply;
    await handleSendChat(host);
    const payload = findChatSendPayload(host);
    expect(payload.message).toBe("/status");
    expect(payload.replyToId).toBe("entry-budget");
    expect(host.chatAttachments).toEqual(draft.chatAttachments);
  });

  it("keeps the draft's reply when a rejected recalled /status is sent again", async () => {
    let attempts = 0;
    const host = makeChatHost({
      ...draft,
      chatReplyTarget: linkedReply,
      requestHandlers: {
        "chat.send": (params: unknown) => {
          attempts += 1;
          if (attempts === 1) {
            throw new GatewayRequestError({ code: "UNAVAILABLE", message: "Request rejected" });
          }
          return started(params);
        },
      },
    });
    recordNonTranscriptInputHistory(host, "/status");
    await handleChatInputHistoryKey(host, { key: "ArrowUp", selectionStart: 0, selectionEnd: 0 });
    await handleSendChat(host);
    expect(host.chatMessage).toBe("/status");
    await handleSendChat(host);
    const sends = host.request.mock.calls.filter(([method]) => method === "chat.send");
    expect(sends).toHaveLength(2);
    expect(sends[1]?.[1]).not.toHaveProperty("replyToId");
    expect(host.chatReplyTarget).toEqual(linkedReply);
  });

  it("sends the paste with /status from an invited participant", async () => {
    const host = makeChatHost({
      ...draft,
      chatMessage: "/status",
      chatReplyTarget: null,
      requestHandlers: { "chat.send": started },
    });
    host.sessionsResult = sessionsResult([
      row(host.sessionKey, { sharingRole: "member", invitedAccess: "send" }),
    ]);
    await handleSendChat(host);
    expect(findChatSendPayload(host).message).toBe("/status\n\nBudget notes");
  });

  it("restores the failed command and its reply", async () => {
    const host = await recallAndSend("/redirect correction", {
      "chat.send": () => {
        throw new GatewayRequestError({ code: "UNAVAILABLE", message: "Request rejected" });
      },
    });
    expect(host).toMatchObject({
      chatMessage: "/redirect correction",
      chatReplyTarget: replyTarget,
      chatAttachments: draft.chatAttachments,
    });
  });

  it("sends the reply with a recalled prompt", async () => {
    const host = await recallAndSend("Ship it", {
      "chat.send": (params: unknown) => ({
        runId: (params as { idempotencyKey: string }).idempotencyKey,
        status: "started",
      }),
    });
    expect(findChatSendPayload(host).message).toBe(
      "> **User:** Budget review\n\nShip it\n\nBudget notes",
    );
    expect(host).toMatchObject({
      chatMessage: draft.chatMessage,
      chatReplyTarget: null,
      chatAttachments: [],
    });
  });
});
