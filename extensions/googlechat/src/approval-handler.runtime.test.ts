import type {
  ExecApprovalPendingView,
  ResolvedApprovalView,
} from "openclaw/plugin-sdk/approval-handler-runtime";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import { beforeEach, expect, it, vi } from "vitest";
import type { ResolvedGoogleChatAccount } from "./accounts.js";
import { GoogleChatApiError } from "./api.js";
import {
  shouldSuppressGoogleChatManualExecApprovalFollowupText,
  unregisterGoogleChatManualApprovalFollowupSuppression,
} from "./approval-card-actions.js";
import type { GoogleChatCardV2, GoogleChatSpace } from "./types.js";

const sendGoogleChatMessage = vi.hoisted(() => vi.fn());
const updateGoogleChatMessage = vi.hoisted(() => vi.fn());
const getGoogleChatSpace = vi.hoisted(() => vi.fn());

vi.mock("./api.js", async () => {
  const actual = await vi.importActual<typeof import("./api.js")>("./api.js");
  return {
    ...actual,
    sendGoogleChatMessage,
    updateGoogleChatMessage,
    getGoogleChatSpace,
  };
});

const { googleChatApprovalNativeRuntime } = await import("./approval-handler.runtime.js");
const { presentation, transport } = googleChatApprovalNativeRuntime;

beforeEach(() => {
  vi.clearAllMocks();
  getGoogleChatSpace.mockResolvedValue({
    name: "spaces/AAA",
    spaceType: "SPACE",
    spaceThreadingState: "THREADED_MESSAGES",
  });
  unregisterGoogleChatManualApprovalFollowupSuppression("approval-1");
});

const account = {
  accountId: "default",
  enabled: true,
  credentialSource: "inline",
  config: {
    audienceType: "app-url",
    audience: "https://chat-app.example.test/googlechat",
    appPrincipal: "123456789012345678901",
  },
} as ResolvedGoogleChatAccount;

const cfg: OpenClawConfig = {
  channels: {
    googlechat: { ...account.config, allowFrom: ["users/123"] },
  },
};

const handlerContext = { cfg, accountId: "default", context: { account } };

function createPendingView(): ExecApprovalPendingView {
  return {
    approvalId: "approval-1",
    approvalKind: "exec",
    phase: "pending",
    title: "Exec Approval Required",
    description: "A command needs your approval.",
    metadata: [{ label: "Agent", value: "main" }],
    ask: "on-miss",
    agentId: "main",
    warningText: null,
    commandAnalysis: null,
    commandText: `<tag> & &amp; "double" 'single'`,
    commandPreview: null,
    cwd: "/tmp",
    envKeys: [],
    host: "gateway",
    nodeId: null,
    sessionKey: "agent:main:googlechat:spaces/AAA",
    actions: (
      [
        ["allow-once", "Allow Once", "success"],
        ["deny", "Deny", "danger"],
      ] as const
    ).map(([decision, label, style]) => ({
      kind: "decision",
      decision,
      label,
      style,
      command: `/approve approval-1 ${decision}`,
      action: { type: "approval", approvalId: "approval-1", approvalKind: "exec", decision },
    })),
    expiresAtMs: Date.now() + 60_000,
  };
}

function getTextParagraphText(payload: { cardsV2: GoogleChatCardV2[] }, header: string): string {
  const widget = payload.cardsV2[0]?.card.sections?.find((section) => section.header === header)
    ?.widgets?.[0];
  const text = widget && "textParagraph" in widget ? widget.textParagraph.text : undefined;
  if (typeof text !== "string") {
    throw new Error(`Expected ${header} text paragraph`);
  }
  return text;
}

function getLiteralParagraphText(payload: { cardsV2: GoogleChatCardV2[] }, header: string): string {
  const text = getTextParagraphText(payload, header);
  const jsonLabel = "JSON string. Decode it to recover the exact text.<br>";
  const jsonString = text.startsWith(jsonLabel);
  const html = jsonString ? text.slice(jsonLabel.length) : text;
  expect(html).toMatch(/^<pre><code>[\s\S]*<\/code><\/pre>$/);
  const literal = html
    .slice("<pre><code>".length, -"</code></pre>".length)
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
  if (!jsonString) {
    return literal;
  }
  expect(literal).not.toContain("\r");
  const decoded: unknown = JSON.parse(literal);
  if (typeof decoded !== "string") {
    throw new Error(`Expected ${header} JSON string`);
  }
  return decoded;
}

function followupSuppressed(text = "Please reply with:\n`/approve approval-1 allow-once`") {
  return shouldSuppressGoogleChatManualExecApprovalFollowupText(text);
}

async function preparePendingDelivery(
  view = createPendingView(),
  context = handlerContext,
  threadId: string | null = "threads/T1",
) {
  const nowMs = Date.now();
  const request = {
    id: view.approvalId,
    request: { command: view.commandText },
    createdAtMs: nowMs,
    expiresAtMs: view.expiresAtMs,
  };
  const params = { ...context, request, approvalKind: "exec" as const, view };
  const pendingPayload = await presentation.buildPendingPayload({
    ...params,
    nowMs,
  });
  const plannedTarget = {
    surface: "origin" as const,
    target: { to: "spaces/AAA", threadId: threadId ?? undefined },
    reason: "preferred" as const,
  };
  const prepared = await transport.prepareTarget({
    ...params,
    plannedTarget,
    pendingPayload,
  });
  if (!prepared) {
    throw new Error("Expected prepared target");
  }
  const deliver = (onDeliveryUncertain?: () => void) =>
    transport.deliverPending({
      ...params,
      plannedTarget,
      preparedTarget: prepared.target,
      pendingPayload,
      onDeliveryUncertain,
    });
  return { pendingPayload, request, view, deliver };
}

it("keeps the complete ordinary command and its Allow action", async () => {
  const view = createPendingView();
  view.commandText = `${"a".repeat(3038)}😀; printf 'two  spaces\t<tag>&\ncomplete-tail'`;
  view.commandPreview = "preview  \t<&>\nnext line";
  const { pendingPayload } = await preparePendingDelivery(view);
  expect(getLiteralParagraphText(pendingPayload, "Command")).toBe(view.commandText);
  expect(getLiteralParagraphText(pendingPayload, "Preview")).toBe(view.commandPreview);
  expect(getTextParagraphText(pendingPayload, "Command")).toMatch(/^<pre><code>/);
  expect(getTextParagraphText(pendingPayload, "Preview")).toMatch(/^<pre><code>/);
  expect(pendingPayload.detailCards).toEqual([]);
  expect(pendingPayload.allowedDecisions).toContain("allow-once");
});

it.each([
  ["bare CR", "first\rsecond"],
  ["CRLF", "first\r\nsecond"],
  ["backslash CRLF", "printf first\\\r\nprintf second"],
  ["literal whitespace and metacharacters", "two  spaces\t<&>\\\"'\nnext\rfinal"],
])("preserves %s in ordinary command and preview evidence", async (_name, text) => {
  const view = createPendingView();
  view.commandText = text;
  view.commandPreview = `preview\r${text}`;
  const { pendingPayload } = await preparePendingDelivery(view);
  for (const [label, expected] of [
    ["Command", view.commandText],
    ["Preview", view.commandPreview],
  ] as const) {
    const rendered = getTextParagraphText(pendingPayload, label);
    expect(rendered).toMatch(/^JSON string\. Decode it to recover the exact text\.<br>/);
    expect(rendered).not.toContain("\r");
    expect(getLiteralParagraphText(pendingPayload, label)).toBe(expected);
  }
  expect(pendingPayload.detailCards).toEqual([]);
  expect(pendingPayload.allowedDecisions).toContain("allow-once");
  expect(JSON.stringify(pendingPayload.cardsV2)).toContain(view.approvalId);
});

it("preserves bounded lossless CR-containing overflow command and preview evidence", async () => {
  const view = createPendingView();
  view.commandText = `${'\u0000\r<&>\\"\t\n😀'.repeat(1200)}COMMAND-TAIL`;
  view.commandPreview = `${"preview\\\r\n\t<&>".repeat(1000)}PREVIEW-TAIL`;
  const { pendingPayload, deliver } = await preparePendingDelivery(view);
  expect(pendingPayload.detailCards.length).toBeGreaterThan(1);
  for (const [label, expected] of [
    ["Command", view.commandText],
    ["Preview", view.commandPreview],
  ] as const) {
    const literal = pendingPayload.detailCards
      .filter((cardsV2) => cardsV2[0]?.card.sections?.some((section) => section.header === label))
      .map((cardsV2) => getLiteralParagraphText({ cardsV2 }, label))
      .join("");
    expect(literal).toBe(expected);
  }
  for (const [index, cardsV2] of pendingPayload.detailCards.entries()) {
    expect(cardsV2[0]?.card.header).toMatchObject({
      title: `Exec Approval Detail ${index + 1}/${pendingPayload.detailCards.length}`,
      subtitle: view.approvalId,
    });
  }
  for (const cardsV2 of [...pendingPayload.detailCards, pendingPayload.cardsV2]) {
    expect(Buffer.byteLength(JSON.stringify(cardsV2))).toBeLessThanOrEqual(30_000);
    expect(JSON.stringify(cardsV2)).toContain("approve/approval-1");
    for (const section of cardsV2[0]?.card.sections ?? []) {
      for (const widget of section.widgets ?? []) {
        if ("textParagraph" in widget) {
          expect(widget.textParagraph.text).not.toContain("\r");
        }
      }
    }
  }
  sendGoogleChatMessage.mockImplementation(async () => ({
    messageName: `spaces/AAA/messages/${sendGoogleChatMessage.mock.calls.length}`,
    threadName: "spaces/AAA/threads/confirmed",
  }));
  const entry = await deliver();
  const sent = sendGoogleChatMessage.mock.calls.map(([payload]) => JSON.stringify(payload.cardsV2));
  expect(sent.slice(0, -1).every((payload) => !payload.includes("buttonList"))).toBe(true);
  expect(sent.at(-1)).toContain("buttonList");
  expect(sent.at(-1)).toContain(view.approvalId);
  expect(entry?.detailMessageNames).toHaveLength(pendingPayload.detailCards.length);
});

it("delivers complete encoded overflow details before the only actionable card", async () => {
  const view = createPendingView();
  view.commandText = `${"<&😀  \t\n".repeat(4000)}TAIL`;
  view.commandPreview = "preview  \t<&>\nend";
  const { pendingPayload, deliver } = await preparePendingDelivery(view);
  expect(pendingPayload.detailCards.length).toBeGreaterThan(1);
  for (const [label, expected] of [
    ["Command", view.commandText],
    ["Preview", view.commandPreview],
  ] as const) {
    const literal = pendingPayload.detailCards
      .filter((cardsV2) => cardsV2[0]?.card.sections?.some((section) => section.header === label))
      .map((cardsV2) => getLiteralParagraphText({ cardsV2 }, label))
      .join("");
    expect(literal).toBe(expected);
  }
  for (const [index, cardsV2] of pendingPayload.detailCards.entries()) {
    expect(cardsV2[0]?.card.header).toMatchObject({
      title: `Exec Approval Detail ${index + 1}/${pendingPayload.detailCards.length}`,
      subtitle: view.approvalId,
    });
  }
  for (const cardsV2 of [...pendingPayload.detailCards, pendingPayload.cardsV2]) {
    expect(Buffer.byteLength(JSON.stringify(cardsV2))).toBeLessThanOrEqual(30_000);
    expect(JSON.stringify(cardsV2)).toContain("approve/approval-1");
  }
  sendGoogleChatMessage.mockImplementation(async () => ({
    messageName: `spaces/AAA/messages/${sendGoogleChatMessage.mock.calls.length}`,
    threadName: "spaces/AAA/threads/confirmed",
  }));
  const entry = await deliver();
  const sent = sendGoogleChatMessage.mock.calls.map(([payload]) => JSON.stringify(payload.cardsV2));
  expect(sent.slice(0, -1).every((payload) => !payload.includes("buttonList"))).toBe(true);
  expect(sent.at(-1)).toContain("buttonList");
  expect(sent.at(-1)).toContain(view.approvalId);
  expect(entry?.detailMessageNames).toHaveLength(pendingPayload.detailCards.length);
});

it.each([
  { spaceType: "SPACE", spaceThreadingState: "THREADED_MESSAGES" },
  { spaceType: "DIRECT_MESSAGE", sessionState: "THREAD" },
])("pins the first confirmed overflow thread after a stale requested thread %o", async (space) => {
  getGoogleChatSpace.mockResolvedValue({ name: "spaces/AAA", ...space });
  const view = createPendingView();
  view.commandText = "&".repeat(16_384);
  sendGoogleChatMessage.mockImplementation(async () => ({
    messageName: `spaces/AAA/messages/${sendGoogleChatMessage.mock.calls.length}`,
    threadName: "spaces/AAA/threads/confirmed",
  }));
  const { deliver } = await preparePendingDelivery(view);
  const entry = await deliver();
  const sent = sendGoogleChatMessage.mock.calls.map(([payload]) => payload);
  expect(sent[0].thread).toBeUndefined();
  expect(sent[0].messageReplyOption).toBeUndefined();
  for (const payload of sent.slice(1)) {
    expect(payload.thread).toBe("spaces/AAA/threads/confirmed");
    expect(payload.messageReplyOption).toBe("REPLY_MESSAGE_OR_FAIL");
  }
  expect(entry?.threadName).toBe("spaces/AAA/threads/confirmed");
  expect(JSON.stringify(sent.at(-1).cardsV2)).toContain("buttonList");
});

it.each([undefined, "spaces/AAA/threads/wrong"])(
  "stops controls after inconsistent overflow confirmation %s",
  async (threadName) => {
    const view = createPendingView();
    view.commandText = "&".repeat(16_384);
    sendGoogleChatMessage
      .mockResolvedValueOnce({
        messageName: "spaces/AAA/messages/first",
        threadName: "spaces/AAA/threads/confirmed",
      })
      .mockResolvedValueOnce({ messageName: "spaces/AAA/messages/second", threadName });
    const { deliver } = await preparePendingDelivery(view);
    await expect(deliver()).resolves.toBeNull();
    expect(sendGoogleChatMessage).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(sendGoogleChatMessage.mock.calls)).not.toContain("buttonList");
  },
);

it.each([
  { space: { spaceType: "DIRECT_MESSAGE", sessionState: "NOT_SUPPORTED" }, threadId: null },
  { space: { spaceType: "GROUP_CHAT" }, threadId: null },
  { space: { spaceType: "SPACE", spaceThreadingState: "UNTHREADED_MESSAGES" }, threadId: null },
  {
    space: { spaceType: "DIRECT_MESSAGE", sessionState: "NOT_SUPPORTED" },
    threadId: "spaces/OTHER/threads/origin",
  },
  {
    space: { spaceType: "DIRECT_MESSAGE", sessionState: "NOT_SUPPORTED" },
    threadId: "threads/T1",
  },
])("keeps confirmed overflow approvals in a flat destination %o", async ({ space, threadId }) => {
  getGoogleChatSpace.mockResolvedValue({ name: "spaces/AAA", ...space });
  const view = createPendingView();
  view.commandText = "&".repeat(16_384);
  sendGoogleChatMessage.mockImplementation(async () => ({
    messageName: `spaces/AAA/messages/${sendGoogleChatMessage.mock.calls.length}`,
  }));
  const { pendingPayload, deliver } = await preparePendingDelivery(view, handlerContext, threadId);
  const entry = await deliver();
  expect(entry?.detailMessageNames).toHaveLength(pendingPayload.detailCards.length);
  const sent = sendGoogleChatMessage.mock.calls.map(([payload]) => payload);
  expect(
    sent.every(
      (payload) =>
        payload.space === "spaces/AAA" &&
        payload.thread === undefined &&
        payload.messageReplyOption === undefined,
    ),
  ).toBe(true);
  expect(JSON.stringify(sent.slice(0, -1))).not.toContain("buttonList");
  expect(JSON.stringify(sent.at(-1)?.cardsV2)).toContain("buttonList");
});

it("preserves an explicit same-space origin thread in a DM without sessions", async () => {
  getGoogleChatSpace.mockRejectedValue(new GoogleChatApiError(429, "Metadata unavailable"));
  const view = createPendingView();
  view.commandText = "&".repeat(16_384);
  sendGoogleChatMessage.mockImplementation(async ({ messageReplyOption }) => {
    if (messageReplyOption === "REPLY_MESSAGE_OR_FAIL") {
      throw new GoogleChatApiError(400, "Strict replies are unsupported in this DM");
    }
    return {
      messageName: `spaces/AAA/messages/${sendGoogleChatMessage.mock.calls.length}`,
      threadName: "spaces/AAA/threads/origin",
      space: {
        name: "spaces/AAA",
        spaceType: "DIRECT_MESSAGE",
        sessionState: "NOT_SUPPORTED",
      },
    };
  });
  const { deliver } = await preparePendingDelivery(
    view,
    handlerContext,
    "spaces/AAA/threads/origin",
  );
  const entry = await deliver();
  expect(getGoogleChatSpace).not.toHaveBeenCalled();
  const sent = sendGoogleChatMessage.mock.calls.map(([payload]) => payload);
  expect(sent[0].thread).toBe("spaces/AAA/threads/origin");
  expect(sent[0].messageReplyOption).toBeUndefined();
  for (const payload of sent.slice(1)) {
    expect(payload.thread).toBe("spaces/AAA/threads/origin");
    expect(payload.messageReplyOption).toBeUndefined();
  }
  expect(entry).toBeNull();
  expect(JSON.stringify(sent)).not.toContain("buttonList");
  expect(JSON.stringify(sent)).toContain("approve/approval-1");
  expect(followupSuppressed()).toBe(false);
});

it.each([
  { spaceType: "SPACE", spaceThreadingState: "THREADED_MESSAGES" },
  { spaceType: "DIRECT_MESSAGE", sessionState: "THREAD" },
])("uses receipt classification for strict explicit-origin continuation %o", async (space) => {
  getGoogleChatSpace.mockRejectedValue(new Error("Unnecessary metadata GET"));
  const view = createPendingView();
  view.commandText = "&".repeat(16_384);
  sendGoogleChatMessage.mockImplementation(async () => ({
    messageName: `spaces/AAA/messages/${sendGoogleChatMessage.mock.calls.length}`,
    threadName: "spaces/AAA/threads/confirmed",
    space: { name: "spaces/AAA", ...space },
  }));
  const { deliver } = await preparePendingDelivery(
    view,
    handlerContext,
    "spaces/AAA/threads/origin",
  );
  await deliver();
  expect(getGoogleChatSpace).not.toHaveBeenCalled();
  const sent = sendGoogleChatMessage.mock.calls.map(([payload]) => payload);
  expect(sent[0].messageReplyOption).toBeUndefined();
  for (const payload of sent.slice(1)) {
    expect(payload.thread).toBe("spaces/AAA/threads/confirmed");
    expect(payload.messageReplyOption).toBe("REPLY_MESSAGE_OR_FAIL");
  }
  expect(JSON.stringify(sent.at(-1)?.cardsV2)).toContain("buttonList");
});

it("classifies an explicit origin only after the first receipt lacks space metadata", async () => {
  const view = createPendingView();
  view.commandText = "&".repeat(16_384);
  getGoogleChatSpace.mockImplementation(async () => {
    expect(sendGoogleChatMessage).toHaveBeenCalledTimes(1);
    return { name: "spaces/AAA", spaceType: "SPACE", spaceThreadingState: "THREADED_MESSAGES" };
  });
  sendGoogleChatMessage.mockImplementation(async () => ({
    messageName: `spaces/AAA/messages/${sendGoogleChatMessage.mock.calls.length}`,
    threadName: "spaces/AAA/threads/confirmed",
  }));
  const { deliver } = await preparePendingDelivery(
    view,
    handlerContext,
    "spaces/AAA/threads/origin",
  );
  await deliver();
  expect(getGoogleChatSpace).toHaveBeenCalledTimes(1);
  expect(sendGoogleChatMessage.mock.lastCall?.[0].messageReplyOption).toBe("REPLY_MESSAGE_OR_FAIL");
});

it("classifies top-level overflow from its first receipt without a metadata read", async () => {
  getGoogleChatSpace.mockRejectedValue(new Error("Unnecessary metadata GET"));
  const view = createPendingView();
  view.commandText = "&".repeat(16_384);
  sendGoogleChatMessage.mockImplementation(async () => ({
    messageName: `spaces/AAA/messages/${sendGoogleChatMessage.mock.calls.length}`,
    threadName: "spaces/AAA/threads/confirmed",
    space: { name: "spaces/AAA", spaceType: "SPACE", spaceThreadingState: "THREADED_MESSAGES" },
  }));
  const { deliver } = await preparePendingDelivery(view, handlerContext, null);
  const entry = await deliver();
  expect(getGoogleChatSpace).not.toHaveBeenCalled();
  const sent = sendGoogleChatMessage.mock.calls.map(([payload]) => payload);
  expect(sent[0].thread).toBeUndefined();
  for (const payload of sent.slice(1)) {
    expect(payload.thread).toBe("spaces/AAA/threads/confirmed");
    expect(payload.messageReplyOption).toBe("REPLY_MESSAGE_OR_FAIL");
  }
  expect(entry?.threadName).toBe("spaces/AAA/threads/confirmed");
  expect(JSON.stringify(sent.at(-1)?.cardsV2)).toContain("buttonList");
});

it("resolves missing session state before selecting strict continuation", async () => {
  const view = createPendingView();
  view.commandText = "&".repeat(16_384);
  getGoogleChatSpace.mockImplementation(async () => {
    expect(sendGoogleChatMessage).toHaveBeenCalledTimes(1);
    return { name: "spaces/AAA", spaceType: "DIRECT_MESSAGE", sessionState: "THREAD" };
  });
  sendGoogleChatMessage.mockImplementation(async () => ({
    messageName: `spaces/AAA/messages/${sendGoogleChatMessage.mock.calls.length}`,
    threadName: "spaces/AAA/threads/confirmed",
    space: { name: "spaces/AAA", spaceType: "DIRECT_MESSAGE" },
  }));
  const { deliver } = await preparePendingDelivery(
    view,
    handlerContext,
    "spaces/AAA/threads/origin",
  );
  await deliver();
  expect(getGoogleChatSpace).toHaveBeenCalledTimes(1);
  for (const [payload] of sendGoogleChatMessage.mock.calls.slice(1)) {
    expect(payload.thread).toBe("spaces/AAA/threads/confirmed");
    expect(payload.messageReplyOption).toBe("REPLY_MESSAGE_OR_FAIL");
  }
});

it("keeps manual fallback when confirmed space metadata remains incomplete", async () => {
  const view = createPendingView();
  view.commandText = "&".repeat(16_384);
  const space = { name: "spaces/AAA", spaceType: "DIRECT_MESSAGE" };
  getGoogleChatSpace.mockResolvedValue(space);
  sendGoogleChatMessage.mockResolvedValue({
    messageName: "spaces/AAA/messages/first",
    threadName: "spaces/AAA/threads/confirmed",
    space,
  });
  const { deliver } = await preparePendingDelivery(
    view,
    handlerContext,
    "spaces/AAA/threads/origin",
  );
  await expect(deliver()).resolves.toBeNull();
  expect(getGoogleChatSpace).toHaveBeenCalledTimes(1);
  expect(sendGoogleChatMessage).toHaveBeenCalledTimes(1);
  expect(JSON.stringify(sendGoogleChatMessage.mock.calls)).not.toContain("buttonList");
  expect(followupSuppressed()).toBe(false);
});

it.each([null, "spaces/AAA/threads/origin"])(
  "finishes an explicitly unthreaded DM after authoritative lookup with origin %s",
  async (originThread) => {
    const view = createPendingView();
    view.commandText = "&".repeat(16_384);
    const space = {
      name: "spaces/AAA",
      spaceType: "DIRECT_MESSAGE",
      spaceThreadingState: "UNTHREADED_MESSAGES",
    };
    getGoogleChatSpace.mockImplementation(async () => {
      expect(sendGoogleChatMessage).toHaveBeenCalledTimes(1);
      return space;
    });
    sendGoogleChatMessage.mockImplementation(async () => ({
      messageName: `spaces/AAA/messages/${sendGoogleChatMessage.mock.calls.length}`,
      ...(originThread ? { threadName: originThread } : {}),
      space,
    }));
    const { pendingPayload, deliver } = await preparePendingDelivery(
      view,
      handlerContext,
      originThread,
    );
    const entry = await deliver();
    expect(getGoogleChatSpace).toHaveBeenCalledTimes(1);
    if (originThread) {
      expect(entry).toBeNull();
      expect(followupSuppressed()).toBe(false);
    } else {
      expect(entry?.detailMessageNames).toHaveLength(pendingPayload.detailCards.length);
      expect(entry?.threadName).toBeUndefined();
    }
    const sent = sendGoogleChatMessage.mock.calls.map(([payload]) => payload);
    expect(sent.map((payload) => payload.cardsV2)).toEqual(
      originThread
        ? pendingPayload.detailCards
        : [...pendingPayload.detailCards, pendingPayload.cardsV2],
    );
    for (const payload of sent) {
      expect(payload.thread).toBe(originThread ?? undefined);
      expect(payload.messageReplyOption).toBeUndefined();
    }
    expect(JSON.stringify(sent).includes("buttonList")).toBe(!originThread);
    expect(JSON.stringify(sent)).toContain("approve/approval-1");
  },
);

it("lets authoritative session state override an unthreaded DM receipt", async () => {
  const view = createPendingView();
  view.commandText = "&".repeat(16_384);
  const space = {
    name: "spaces/AAA",
    spaceType: "DIRECT_MESSAGE",
    spaceThreadingState: "UNTHREADED_MESSAGES",
  };
  getGoogleChatSpace.mockImplementation(async () => {
    expect(sendGoogleChatMessage).toHaveBeenCalledTimes(1);
    return { ...space, sessionState: "THREAD" };
  });
  sendGoogleChatMessage.mockImplementation(async () => ({
    messageName: `spaces/AAA/messages/${sendGoogleChatMessage.mock.calls.length}`,
    threadName: "spaces/AAA/threads/confirmed",
    space,
  }));
  const { pendingPayload, deliver } = await preparePendingDelivery(
    view,
    handlerContext,
    "spaces/AAA/threads/origin",
  );
  const entry = await deliver();
  expect(getGoogleChatSpace).toHaveBeenCalledTimes(1);
  expect(entry?.detailMessageNames).toHaveLength(pendingPayload.detailCards.length);
  const sent = sendGoogleChatMessage.mock.calls.map(([payload]) => payload);
  expect(sent[0].thread).toBe("spaces/AAA/threads/origin");
  expect(sent[0].messageReplyOption).toBeUndefined();
  for (const payload of sent.slice(1)) {
    expect(payload.thread).toBe("spaces/AAA/threads/confirmed");
    expect(payload.messageReplyOption).toBe("REPLY_MESSAGE_OR_FAIL");
  }
  expect(JSON.stringify(sent.at(-1)?.cardsV2)).toContain("buttonList");
});

const overflowClassificationCases: {
  name: string;
  receipt?: GoogleChatSpace;
  lookup?: GoogleChatSpace | Error;
  origin?: string;
  mode: "flat" | "strict" | "origin" | "unknown" | "reject";
}[] = [
  {
    name: "THREAD overrides a contradictory unthreaded receipt",
    receipt: {
      name: "spaces/AAA",
      spaceType: "DIRECT_MESSAGE",
      sessionState: "THREAD",
      spaceThreadingState: "UNTHREADED_MESSAGES",
    },
    mode: "strict",
  },
  {
    name: "a named-space receipt without threading state requires lookup",
    receipt: { name: "spaces/AAA", spaceType: "SPACE" },
    lookup: { name: "spaces/AAA", spaceType: "SPACE", spaceThreadingState: "UNTHREADED_MESSAGES" },
    mode: "flat",
  },
  {
    name: "an incomplete named-space lookup keeps manual fallback",
    receipt: { name: "spaces/AAA", spaceType: "SPACE" },
    lookup: { name: "spaces/AAA", spaceType: "SPACE" },
    mode: "unknown",
  },
  {
    name: "an unthreaded named space ignores a syntactically valid origin",
    receipt: { name: "spaces/AAA", spaceType: "SPACE", spaceThreadingState: "UNTHREADED_MESSAGES" },
    origin: "spaces/AAA/threads/origin",
    mode: "flat",
  },
  {
    name: "a named unthreaded space is decisive",
    receipt: { name: "spaces/AAA", spaceType: "SPACE", spaceThreadingState: "UNTHREADED_MESSAGES" },
    mode: "flat",
  },
  {
    name: "the current space type takes precedence over legacy DM",
    receipt: {
      name: "spaces/AAA",
      spaceType: "SPACE",
      type: "DM",
      spaceThreadingState: "THREADED_MESSAGES",
    },
    mode: "strict",
  },
  {
    name: "a known group chat is decisive",
    receipt: { name: "spaces/AAA", spaceType: "GROUP_CHAT", type: "ROOM" },
    mode: "flat",
  },
  {
    name: "legacy ROOM can resolve to a group chat",
    receipt: { name: "spaces/AAA", type: "ROOM" },
    lookup: { name: "spaces/AAA", spaceType: "GROUP_CHAT" },
    mode: "flat",
  },
  {
    name: "legacy ROOM can resolve to a named space",
    receipt: { name: "spaces/AAA", type: "ROOM" },
    lookup: { name: "spaces/AAA", spaceType: "SPACE", spaceThreadingState: "THREADED_MESSAGES" },
    mode: "strict",
  },
  {
    name: "legacy ROOM can resolve to an ordinary DM",
    receipt: { name: "spaces/AAA", type: "ROOM" },
    lookup: {
      name: "spaces/AAA",
      spaceType: "DIRECT_MESSAGE",
      sessionState: "NOT_SUPPORTED",
    },
    mode: "flat",
  },
  {
    name: "legacy ROOM remains unknown without decisive metadata",
    receipt: { name: "spaces/AAA", type: "ROOM" },
    lookup: { name: "spaces/AAA", type: "ROOM" },
    mode: "unknown",
  },
  {
    name: "a flag-only receipt requires session classification",
    receipt: { name: "spaces/AAA", spaceThreadingState: "UNTHREADED_MESSAGES" },
    lookup: { name: "spaces/AAA", spaceType: "DIRECT_MESSAGE", sessionState: "THREAD" },
    mode: "strict",
  },
  {
    name: "an unknown type does not make a receipt authoritative",
    receipt: {
      name: "spaces/AAA",
      spaceType: "SPACE_TYPE_UNSPECIFIED",
      spaceThreadingState: "UNTHREADED_MESSAGES",
    },
    lookup: { name: "spaces/AAA", spaceType: "DIRECT_MESSAGE", sessionState: "THREAD" },
    mode: "strict",
  },
  {
    name: "a thread name alone does not identify a session",
    lookup: { name: "spaces/AAA", spaceType: "DIRECT_MESSAGE", sessionState: "NOT_SUPPORTED" },
    mode: "flat",
  },
  {
    name: "wrong-space receipt metadata requires lookup",
    receipt: { name: "spaces/OTHER", sessionState: "THREAD" },
    lookup: { name: "spaces/AAA", spaceType: "SPACE", spaceThreadingState: "THREADED_MESSAGES" },
    mode: "strict",
  },
  {
    name: "a successful flag-only lookup is authoritative",
    receipt: { name: "spaces/AAA", spaceThreadingState: "UNTHREADED_MESSAGES" },
    lookup: { name: "spaces/AAA", spaceThreadingState: "UNTHREADED_MESSAGES" },
    mode: "flat",
  },
  {
    name: "an explicit origin survives ordinary-DM classification",
    receipt: { name: "spaces/AAA", spaceThreadingState: "UNTHREADED_MESSAGES" },
    lookup: { name: "spaces/AAA", spaceType: "DIRECT_MESSAGE", sessionState: "NOT_SUPPORTED" },
    origin: "spaces/AAA/threads/origin",
    mode: "origin",
  },
  {
    name: "inconclusive authoritative metadata keeps manual fallback",
    receipt: { name: "spaces/AAA", spaceThreadingState: "UNTHREADED_MESSAGES" },
    lookup: { name: "spaces/AAA" },
    mode: "unknown",
  },
  {
    name: "wrong-space authoritative metadata keeps manual fallback",
    receipt: { name: "spaces/OTHER", sessionState: "THREAD" },
    lookup: { name: "spaces/OTHER", spaceType: "SPACE" },
    mode: "unknown",
  },
  {
    name: "a definitive lookup failure is not a replayable send",
    receipt: { name: "spaces/AAA", spaceThreadingState: "UNTHREADED_MESSAGES" },
    lookup: new GoogleChatApiError(403, "metadata forbidden"),
    mode: "reject",
  },
];

it.each(overflowClassificationCases)("classifies overflow evidence: $name", async (testCase) => {
  const view = createPendingView();
  view.commandText = "&".repeat(16_384);
  getGoogleChatSpace.mockImplementation(async () => {
    expect(sendGoogleChatMessage).toHaveBeenCalledTimes(1);
    if (testCase.lookup instanceof Error) {
      throw testCase.lookup;
    }
    if (!testCase.lookup) {
      throw new Error("Unnecessary metadata GET");
    }
    return testCase.lookup;
  });
  sendGoogleChatMessage.mockImplementation(async () => ({
    messageName: `spaces/AAA/messages/${sendGoogleChatMessage.mock.calls.length}`,
    threadName: "spaces/AAA/threads/confirmed",
    ...(testCase.receipt ? { space: testCase.receipt } : {}),
  }));
  const { pendingPayload, deliver } = await preparePendingDelivery(
    view,
    handlerContext,
    testCase.origin ?? null,
  );
  if (testCase.mode === "reject") {
    await expect(deliver()).rejects.toBe(testCase.lookup);
  } else {
    const entry = await deliver();
    if (testCase.mode === "unknown") {
      expect(entry).toBeNull();
    } else if (testCase.mode === "origin") {
      expect(entry).toBeNull();
      const sent = sendGoogleChatMessage.mock.calls.map(([payload]) => payload);
      expect(sent.map((payload) => payload.cardsV2)).toEqual(pendingPayload.detailCards);
      expect(sent.every((payload) => payload.messageReplyOption === undefined)).toBe(true);
      expect(JSON.stringify(sent)).not.toContain("buttonList");
      expect(JSON.stringify(sent)).toContain("approve/approval-1");
      expect(followupSuppressed()).toBe(false);
    } else {
      expect(entry?.detailMessageNames).toHaveLength(pendingPayload.detailCards.length);
      const sent = sendGoogleChatMessage.mock.calls.map(([payload]) => payload);
      expect(sent.map((payload) => payload.cardsV2)).toEqual([
        ...pendingPayload.detailCards,
        pendingPayload.cardsV2,
      ]);
      expect(sent[0].thread).toBe(testCase.origin);
      expect(sent[0].messageReplyOption).toBeUndefined();
      for (const payload of sent.slice(1)) {
        expect(payload.thread).toBe(
          testCase.mode === "flat" ? undefined : "spaces/AAA/threads/confirmed",
        );
        expect(payload.messageReplyOption).toBe(
          testCase.mode === "strict" ? "REPLY_MESSAGE_OR_FAIL" : undefined,
        );
      }
    }
  }
  expect(getGoogleChatSpace).toHaveBeenCalledTimes(testCase.lookup ? 1 : 0);
  if (testCase.mode === "unknown" || testCase.mode === "reject") {
    expect(sendGoogleChatMessage).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(sendGoogleChatMessage.mock.calls)).not.toContain("buttonList");
    expect(followupSuppressed()).toBe(false);
  }
});

it("retries required metadata quota failures without replaying confirmed details", async () => {
  vi.useFakeTimers();
  try {
    const view = createPendingView();
    view.commandText = "&".repeat(16_384);
    getGoogleChatSpace
      .mockRejectedValueOnce(new GoogleChatApiError(429, "metadata quota"))
      .mockResolvedValueOnce({
        name: "spaces/AAA",
        spaceType: "SPACE",
        spaceThreadingState: "THREADED_MESSAGES",
      });
    sendGoogleChatMessage.mockImplementation(async () => ({
      messageName: `spaces/AAA/messages/${sendGoogleChatMessage.mock.calls.length}`,
      threadName: "spaces/AAA/threads/confirmed",
    }));
    const { pendingPayload, deliver } = await preparePendingDelivery(
      view,
      handlerContext,
      "spaces/AAA/threads/origin",
    );
    const result = deliver().then(
      (entry) => ({ entry, error: null }),
      (error: unknown) => ({ entry: null, error }),
    );
    await vi.runAllTimersAsync();
    const outcome = await result;
    expect(outcome.error).toBeNull();
    expect(getGoogleChatSpace).toHaveBeenCalledTimes(2);
    expect(sendGoogleChatMessage.mock.calls.map(([payload]) => payload.cardsV2)).toEqual([
      ...pendingPayload.detailCards,
      pendingPayload.cardsV2,
    ]);
    expect(outcome.entry?.detailMessageNames).toHaveLength(pendingPayload.detailCards.length);
    expect(sendGoogleChatMessage.mock.lastCall?.[0].messageReplyOption).toBe(
      "REPLY_MESSAGE_OR_FAIL",
    );
  } finally {
    vi.useRealTimers();
  }
});

it("looks up incomplete named-space metadata before delivering flat controls", async () => {
  const view = createPendingView();
  view.commandText = "&".repeat(16_384);
  getGoogleChatSpace.mockResolvedValue({
    name: "spaces/AAA",
    spaceType: "SPACE",
    spaceThreadingState: "UNTHREADED_MESSAGES",
  });
  sendGoogleChatMessage.mockImplementation(async () => ({
    messageName: `spaces/AAA/messages/${sendGoogleChatMessage.mock.calls.length}`,
    space: { name: "spaces/AAA", spaceType: "SPACE" },
  }));
  const { pendingPayload, deliver } = await preparePendingDelivery(view, handlerContext, null);
  const entry = await deliver();
  expect(getGoogleChatSpace).toHaveBeenCalledTimes(1);
  expect(entry?.detailMessageNames).toHaveLength(pendingPayload.detailCards.length);
  expect(sendGoogleChatMessage.mock.calls.map(([payload]) => payload.cardsV2)).toEqual([
    ...pendingPayload.detailCards,
    pendingPayload.cardsV2,
  ]);
  expect(sendGoogleChatMessage.mock.calls.every(([payload]) => payload.thread === undefined)).toBe(
    true,
  );
});

it("never publishes overflow controls through ordinary-DM fallback", async () => {
  const view = createPendingView();
  view.approvalId = "approval:exact-id";
  view.commandText = "&".repeat(16_384);
  getGoogleChatSpace.mockRejectedValue(new Error("Unnecessary metadata GET"));
  sendGoogleChatMessage.mockImplementation(async ({ cardsV2 }) => ({
    messageName: `spaces/AAA/messages/${sendGoogleChatMessage.mock.calls.length}`,
    threadName: JSON.stringify(cardsV2).includes("buttonList")
      ? "spaces/AAA/threads/new"
      : "spaces/AAA/threads/origin",
    space: { name: "spaces/AAA", spaceType: "DIRECT_MESSAGE", sessionState: "NOT_SUPPORTED" },
  }));
  const { pendingPayload, deliver } = await preparePendingDelivery(
    view,
    handlerContext,
    "spaces/AAA/threads/origin",
  );
  await expect(deliver()).resolves.toBeNull();
  expect(sendGoogleChatMessage.mock.calls.map(([payload]) => payload.cardsV2)).toEqual(
    pendingPayload.detailCards,
  );
  expect(JSON.stringify(sendGoogleChatMessage.mock.calls)).not.toContain("buttonList");
  expect(JSON.stringify(sendGoogleChatMessage.mock.calls)).toContain("approve/approval%3Aexact-id");
  expect(getGoogleChatSpace).not.toHaveBeenCalled();
  expect(followupSuppressed("/approve approval:exact-id allow-once")).toBe(false);
});

it("requires a thread on the first confirmed overflow detail", async () => {
  const view = createPendingView();
  view.commandText = "&".repeat(16_384);
  sendGoogleChatMessage.mockResolvedValueOnce({ messageName: "spaces/AAA/messages/first" });
  const { deliver } = await preparePendingDelivery(view);
  await expect(deliver()).resolves.toBeNull();
  expect(sendGoogleChatMessage).toHaveBeenCalledTimes(1);
  expect(JSON.stringify(sendGoogleChatMessage.mock.calls)).not.toContain("buttonList");
});

it.each(["threads/wrong", "spaces/OTHER/threads/wrong"])(
  "rejects an unusable confirmed ordinary-DM thread %s before continuing",
  async (threadName) => {
    const view = createPendingView();
    view.commandText = "&".repeat(16_384);
    sendGoogleChatMessage.mockImplementation(async () => ({
      messageName: `spaces/AAA/messages/${sendGoogleChatMessage.mock.calls.length}`,
      threadName,
      space: {
        name: "spaces/AAA",
        spaceType: "DIRECT_MESSAGE",
        sessionState: "NOT_SUPPORTED",
      },
    }));
    const { deliver } = await preparePendingDelivery(
      view,
      handlerContext,
      "spaces/AAA/threads/origin",
    );
    await expect(deliver()).resolves.toBeNull();
    expect(getGoogleChatSpace).not.toHaveBeenCalled();
    expect(sendGoogleChatMessage).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(sendGoogleChatMessage.mock.calls)).not.toContain("buttonList");
    expect(followupSuppressed()).toBe(false);
  },
);

it("does not confirm a decision card returned in a different overflow thread", async () => {
  const view = createPendingView();
  view.commandText = "&".repeat(16_384);
  sendGoogleChatMessage.mockImplementation(async ({ cardsV2 }) => ({
    messageName: `spaces/AAA/messages/${sendGoogleChatMessage.mock.calls.length}`,
    threadName: JSON.stringify(cardsV2).includes("buttonList")
      ? "spaces/AAA/threads/wrong"
      : "spaces/AAA/threads/confirmed",
  }));
  const { deliver } = await preparePendingDelivery(view);
  await expect(deliver()).resolves.toBeNull();
  expect(followupSuppressed()).toBe(false);
});

it("stops controls when the pinned thread is gone", async () => {
  const view = createPendingView();
  view.commandText = "&".repeat(16_384);
  sendGoogleChatMessage
    .mockResolvedValueOnce({
      messageName: "spaces/AAA/messages/first",
      threadName: "spaces/AAA/threads/confirmed",
    })
    .mockRejectedValueOnce(new GoogleChatApiError(404, "NOT_FOUND"));
  const { deliver } = await preparePendingDelivery(view);
  await expect(deliver()).rejects.toThrow("NOT_FOUND");
  expect(sendGoogleChatMessage).toHaveBeenCalledTimes(2);
  expect(JSON.stringify(sendGoogleChatMessage.mock.calls)).not.toContain("buttonList");
});

it.each([
  { phase: "detail", failure: "missing" },
  { phase: "detail", failure: "ambiguous" },
  { phase: "detail", failure: "rejected" },
  { phase: "decision", failure: "missing" },
  { phase: "decision", failure: "ambiguous" },
  { phase: "decision", failure: "rejected" },
] as const)(
  "keeps manual fallback available after an unbound $phase $failure",
  async ({ phase, failure }) => {
    const view = createPendingView();
    view.commandText = "&".repeat(16_384);
    const { pendingPayload, deliver } = await preparePendingDelivery(view);
    sendGoogleChatMessage.mockImplementation(async ({ cardsV2 }) => {
      expect(followupSuppressed()).toBe(true);
      const decision = JSON.stringify(cardsV2).includes("buttonList");
      if (phase === "decision" ? decision : sendGoogleChatMessage.mock.calls.length === 2) {
        if (failure === "missing") {
          return null;
        }
        throw new GoogleChatApiError(failure === "ambiguous" ? 408 : 403, failure);
      }
      return {
        messageName: `spaces/AAA/messages/${sendGoogleChatMessage.mock.calls.length}`,
        threadName: "spaces/AAA/threads/confirmed",
      };
    });
    const uncertain = vi.fn();
    if (failure === "missing") {
      await expect(deliver(uncertain)).resolves.toBeNull();
    } else {
      await expect(deliver(uncertain)).rejects.toThrow(failure);
    }
    expect(sendGoogleChatMessage).toHaveBeenCalledTimes(
      phase === "detail" ? 2 : pendingPayload.detailCards.length + 1,
    );
    if (phase === "detail") {
      expect(JSON.stringify(sendGoogleChatMessage.mock.calls)).not.toContain("buttonList");
    }
    expect(uncertain).not.toHaveBeenCalled();
    expect(followupSuppressed()).toBe(false);
  },
);

it("retries a rate-limited overflow part without repeating confirmed details", async () => {
  vi.useFakeTimers();
  try {
    const view = createPendingView();
    view.commandText = "&".repeat(16_384);
    let calls = 0;
    sendGoogleChatMessage.mockImplementation(async () => {
      calls += 1;
      if (calls === 2) {
        throw new GoogleChatApiError(429, "quota");
      }
      return {
        messageName: `spaces/AAA/messages/${calls}`,
        threadName: "spaces/AAA/threads/confirmed",
      };
    });
    const { pendingPayload, deliver } = await preparePendingDelivery(view);
    const delivery = deliver();
    await vi.runAllTimersAsync();
    const entry = await delivery;
    const sent = sendGoogleChatMessage.mock.calls.map(([payload]) => payload.cardsV2);
    expect(sent).toEqual([
      pendingPayload.detailCards[0],
      pendingPayload.detailCards[1],
      pendingPayload.detailCards[1],
      ...pendingPayload.detailCards.slice(2),
      pendingPayload.cardsV2,
    ]);
    expect(entry?.detailMessageNames).toHaveLength(pendingPayload.detailCards.length);
  } finally {
    vi.useRealTimers();
  }
});

it("sends pending cards and updates the delivered message without buttons", async () => {
  sendGoogleChatMessage.mockResolvedValue({ messageName: "spaces/AAA/messages/msg-1" });
  updateGoogleChatMessage.mockResolvedValue({ messageName: "spaces/AAA/messages/msg-1" });

  const { pendingPayload, request, view, deliver } = await preparePendingDelivery();

  expect(JSON.stringify(pendingPayload)).toContain("cardsV2");
  const commandText = getTextParagraphText(pendingPayload, "Command");
  expect(commandText).toBe(`<pre><code>&lt;tag&gt; &amp; &amp;amp; "double" 'single'</code></pre>`);
  expect(JSON.stringify(pendingPayload.cardsV2)).toContain(
    "https://chat-app.example.test/googlechat",
  );
  expect(JSON.stringify(pendingPayload.cardsV2)).not.toContain("/approve approval-1 allow-once");

  const entry = await deliver();

  expect(sendGoogleChatMessage).toHaveBeenCalledWith({
    account,
    space: "spaces/AAA",
    cardsV2: expect.any(Array),
    thread: "threads/T1",
  });
  expect(sendGoogleChatMessage.mock.calls[0]?.[0]).not.toHaveProperty("text");
  expect(entry).toEqual({
    accountId: "default",
    spaceName: "spaces/AAA",
    messageName: "spaces/AAA/messages/msg-1",
    threadName: "threads/T1",
    actionTokens: expect.any(Array),
  });
  expect(followupSuppressed("Please reply with:\n/approve approval-1 allow-once")).toBe(true);

  const resolvedView: ResolvedApprovalView = {
    ...view,
    phase: "resolved",
    decision: "allow-once",
    resolvedBy: "users/123",
  };
  const final = await presentation.buildResolvedResult({
    ...handlerContext,
    request,
    resolved: {
      id: "approval-1",
      decision: "allow-once",
      resolvedBy: "users/123",
      ts: Date.now(),
    },
    view: resolvedView,
    entry,
  });
  expect(final.kind).toBe("update");
  if (final.kind !== "update" || !entry) {
    throw new Error("Expected update result and entry");
  }
  await transport.updateEntry?.({
    ...handlerContext,
    entry,
    request,
    approvalKind: "exec",
    payload: final.payload,
    phase: "resolved",
  });

  expect(updateGoogleChatMessage).toHaveBeenCalledWith({
    account,
    messageName: "spaces/AAA/messages/msg-1",
    cardsV2: expect.any(Array),
  });
  expect(updateGoogleChatMessage.mock.calls[0]?.[0]).not.toHaveProperty("text");
  expect(JSON.stringify(final.payload)).not.toContain("buttonList");
});

it("suppresses manual approval follow-ups while the native card send is in flight", async () => {
  const deferred = createDeferred<{ messageName: string }>();
  sendGoogleChatMessage.mockReturnValue(deferred.promise);
  const { deliver } = await preparePendingDelivery();
  const deliveryPromise = deliver();

  await vi.waitFor(() => expect(sendGoogleChatMessage).toHaveBeenCalled());
  expect(followupSuppressed()).toBe(true);

  deferred.resolve({ messageName: "spaces/AAA/messages/msg-1" });
  await expect(deliveryPromise).resolves.toEqual(
    expect.objectContaining({ messageName: "spaces/AAA/messages/msg-1" }),
  );
});

it("restores manual approval follow-ups when the native card send fails", async () => {
  sendGoogleChatMessage.mockRejectedValue(new Error("send failed"));
  const { deliver } = await preparePendingDelivery();
  await expect(deliver()).rejects.toThrow("send failed");
  expect(followupSuppressed()).toBe(false);
});

it("uses the named Chat action when app-url add-on principal binding is absent", async () => {
  const { appPrincipal: _principal, ...accountConfig } = account.config;
  const { appPrincipal: _cfgPrincipal, ...channelConfig } = cfg.channels!.googlechat!;
  const { pendingPayload } = await preparePendingDelivery(createPendingView(), {
    ...handlerContext,
    cfg: { channels: { googlechat: channelConfig } },
    context: {
      account: { ...account, config: accountConfig },
    },
  });

  expect(JSON.stringify(pendingPayload.cardsV2)).toContain("openclaw.approval");
  expect(JSON.stringify(pendingPayload.cardsV2)).not.toContain(
    "https://chat-app.example.test/googlechat",
  );
});
