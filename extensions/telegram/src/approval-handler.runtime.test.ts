import path from "node:path";
import {
  createChannelApprovalHandlerFromCapability,
  type PendingApprovalView,
} from "openclaw/plugin-sdk/approval-handler-runtime";
import type { SystemAgentApprovalRequest } from "openclaw/plugin-sdk/approval-runtime";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import {
  createTestRegistry,
  resetPluginRuntimeStateForTest,
  setActivePluginRegistry,
} from "openclaw/plugin-sdk/plugin-test-runtime";
import {
  getSessionEntryAsync,
  loadTranscriptEvents,
} from "openclaw/plugin-sdk/session-store-runtime";
import { createOpenClawTestState, type OpenClawTestState } from "openclaw/plugin-sdk/test-state";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { parseTelegramApprovalCallbackData } from "./approval-callback-data.js";
import { telegramApprovalNativeRuntime } from "./approval-handler.runtime.js";
import { telegramApprovalCapability } from "./approval-native.js";
import { buildTelegramCanonicalApprovalTerminalText } from "./approval-terminal.js";
import { telegramPlugin } from "./channel.js";
import { buildTelegramExecApprovalPendingPayload } from "./exec-approval-forwarding.js";
import { markdownToTelegramHtml, resolveTelegramHtmlVisibleText } from "./format.js";
import { parseTelegramTarget } from "./targets.js";
import { planTelegramTextDeliveryPages } from "./telegram-text-delivery.js";
import { resolveTelegramTextChunkLimit } from "./text-chunk-limit.js";

const sentChat = (to: string) => parseTelegramTarget(to).chatId;

const { editMessage, sendMessage, sendTyping } = vi.hoisted(() => ({
  editMessage: vi.fn(),
  sendMessage: vi.fn(),
  sendTyping: vi.fn(),
}));
vi.mock("./send.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./send.js")>()),
  editMessageTelegram: editMessage,
  sendMessageTelegram: sendMessage,
  sendTypingTelegram: sendTyping,
  editMessageReplyMarkupTelegram: vi.fn(),
}));
let state: OpenClawTestState;
beforeEach(async () => {
  vi.resetAllMocks();
  state = await createOpenClawTestState({ layout: "state-only", prefix: "telegram-approvals-" });
  setActivePluginRegistry(
    createTestRegistry([{ pluginId: "telegram", source: "test", plugin: telegramPlugin }]),
  );
});
afterEach(async () => {
  resetPluginRuntimeStateForTest();
  await state.cleanup();
});

const { presentation, transport, observe } = telegramApprovalNativeRuntime;
const base = { cfg: {}, accountId: "default", context: { token: "tg-token" } };
function execRequest(id: string) {
  return { id, request: { command: "echo hi" }, createdAtMs: 0, expiresAtMs: 60_000 };
}
const startupWarning =
  "The same command can behave differently if your shell configuration changes. This approval covers both the command shown and anything your shell runs automatically at startup.\n\nAlways allow lets this agent repeat the exact command on this host without asking again, even if what runs at startup changes.";
const login = {
  cwd: "/home/dev/work",
  agentId: "reports-west",
  loginOperation: "a".repeat(64),
  loginInput: "closed" as const,
  warningText: startupWarning,
};

it("offers reviewed forwarding commands only with the complete login request", () => {
  const forward = (command: string, host?: string, nodeId?: string) =>
    buildTelegramExecApprovalPendingPayload({
      request: {
        ...execRequest("req-1"),
        request: { ...login, command, host, nodeId },
      },
      nowMs: 100,
    });
  const command = "sh -lc 'echo hi'";
  for (const host of [undefined, "other", "node"]) {
    const incomplete = forward(command, host);
    expect(incomplete.text).toContain("/approve req-1 deny");
    expect(incomplete.text).toContain("Review the full request in OpenClaw");
    expect(incomplete.text).not.toContain("Host: gateway");
    expect(incomplete.text).not.toContain("allow-once");
  }
  expect(forward(command, "node", "east").text).toContain("/approve req-1 allow-once");
  const offer = forward(command, "gateway");
  expect(offer.text).toContain("Agent: reports-west");
  const pages = planTelegramTextDeliveryPages({
    text: offer.text ?? "",
    maxChars: resolveTelegramTextChunkLimit({ cfg: {} }),
  });
  expect(pages).toHaveLength(1);
  expect(pages[0]?.htmlText).not.toContain("Always allow");
  expect(pages[0]?.plainText).not.toContain("Always allow");
  expect(pages[0]?.plainText).toContain("/approve req-1 allow-once");
  expect(JSON.stringify(offer.presentation)).toContain("allow-once");
  expect(JSON.stringify(offer.presentation)).not.toContain("allow-always");
  const oversized = forward("x".repeat(4096), "gateway");
  expect(JSON.stringify(oversized)).not.toContain("allow-once");
  const fallback = oversized.text;
  expect(fallback).toContain("Review the full request in OpenClaw to approve. ID: req-1");
  expect(fallback).toContain("The same command can behave differently");
  expect(fallback).not.toContain("Always allow");
});

it.each([
  { limit: 4000, oversized: false, actionable: true },
  { limit: 4000, oversized: true, actionable: false },
  { limit: 500, oversized: false, actionable: false },
])(
  "keeps login actions with the complete review at $limit (oversized=$oversized)",
  async ({ limit, oversized, actionable }) => {
    const cfg: OpenClawConfig = {
      channels: {
        telegram: { accounts: { reports: limit === 500 ? { textChunkLimit: limit } : {} } },
      },
    };
    const accountId = "reports";
    const maxChars = resolveTelegramTextChunkLimit({ cfg, accountId });
    expect(maxChars).toBe(limit);
    const id = "req-1";
    const host = "gateway";
    const forward = (command: string) =>
      buildTelegramExecApprovalPendingPayload({
        cfg,
        target: { accountId },
        request: { ...execRequest(id), request: { ...login, host, command } },
        nowMs: 100,
      });
    const short = "sh -lc 'echo hi'";
    const command = !oversized
      ? short
      : short + "x".repeat(4080 - (forward(short).text?.length ?? 0));
    const request = { ...execRequest(id), request: { ...login, host, command } };
    const action = approvalAction("exec", id, "allow-once", "Allow Once", "success");
    const view: PendingApprovalView = {
      ...login,
      host,
      approvalKind: "exec",
      approvalId: id,
      phase: "pending",
      title: "Exec approval",
      metadata: [],
      commandText: command,
      expiresAtMs: 60_000,
      actions: [
        {
          ...action,
          action: {
            type: "approval",
            approvalKind: "exec",
            approvalId: id,
            decision: "allow-once",
          },
        },
        approvalAction("exec", id, "deny", "Deny", "danger"),
      ],
    };
    sendTyping.mockResolvedValue(undefined);
    sendMessage.mockResolvedValue({ chatId: "1234", messageId: "m1" });
    const entry = await deliver({
      ...base,
      cfg,
      accountId,
      request,
      approvalKind: "exec",
      view,
      plannedTarget: { surface: "approver-dm", reason: "preferred", target: { to: "1234" } },
    });
    expect(entry).toMatchObject({ chatId: "1234", messageId: "m1" });
    expect(sendMessage).toHaveBeenCalledOnce();
    const [to, native, options] = sendMessage.mock.calls[0] ?? [];
    expect(to).toBe("telegram:1234");
    expect(options.accountId).toBe(accountId);
    const buttons: { text: string; callback_data: string }[] = options.buttons.flat();
    const decision = (label: string) =>
      parseTelegramApprovalCallbackData(
        buttons.find((button) => button.text === label)?.callback_data,
      );
    expect(buttons.map((button) => button.text)).toEqual(
      actionable ? ["Allow Once", "Deny"] : ["Deny"],
    );
    expect(decision("Deny")).toEqual({
      type: "approval",
      approvalKind: "exec",
      approvalId: id,
      decision: "deny",
    });
    if (actionable) {
      expect(decision("Allow Once")).toEqual({
        type: "approval",
        approvalKind: "exec",
        approvalId: expect.stringMatching(/^[\w-]{24}$/),
        decision: "allow-once",
        loginControl: true,
      });
    }
    const [onceWarning] = startupWarning.split("\n\n");
    for (const [text, warning] of [
      [native, onceWarning],
      [forward(command).text, onceWarning],
    ] as const) {
      const pages = planTelegramTextDeliveryPages({ text, maxChars });
      expect(pages).toHaveLength(1);
      const visible = pages[0]?.plainText;
      expect(visible).toContain(onceWarning);
      if (actionable) {
        expect(visible).toContain(warning);
        expect(visible).toContain("Host: gateway");
        expect(visible).toContain(`Agent: ${login.agentId}`);
        expect(visible).toContain(command);
        expect(visible).toContain(`CWD: ${login.cwd}`);
        expect(visible).toContain("/approve req-1 deny");
        expect(visible).toContain("/approve req-1 allow-once");
      } else {
        expect(visible).toContain("Review the full request in OpenClaw to approve. ID: req-1");
        expect(visible).not.toContain("allow-once");
      }
    }
  },
);

function systemRequest(
  id: string,
  request: Partial<SystemAgentApprovalRequest["request"]> = {},
  expiresAtMs = 60_000,
): SystemAgentApprovalRequest {
  return {
    approvalKind: "system-agent",
    id,
    createdAtMs: 0,
    expiresAtMs,
    request: {
      title: "OpenClaw change",
      description: "restart the Gateway",
      command: "restart the Gateway",
      proposalHash: "a".repeat(64),
      allowedDecisions: ["allow-once", "deny"],
      sessionId: "delegation-fixture",
      ...request,
    },
  };
}

function pendingSystem(
  gateway: OpenClawConfig["gateway"],
  actions: PendingApprovalView["actions"] = [],
) {
  const id = "system-agent:change-1",
    summary = "set config gateway.port to 19001";
  return presentation.buildPendingPayload({
    ...base,
    cfg: { gateway },
    nowMs: 0,
    approvalKind: "system-agent",
    request: systemRequest(
      id,
      { description: summary, command: summary, agentId: "main", sessionId: "delegation-1" },
      120_000,
    ),
    view: {
      approvalKind: "system-agent",
      approvalId: id,
      phase: "pending",
      title: "OpenClaw change requires approval",
      description: summary,
      metadata: [{ label: "Agent", value: "main" }],
      agentId: "main",
      commandText: summary,
      operationSummary: summary,
      actions,
      expiresAtMs: 120_000,
    },
  });
}
function approvalAction(
  approvalKind: "exec" | "plugin" | "system-agent",
  approvalId: string,
  decision: "allow-once" | "deny",
  label: string,
  style: "success" | "danger",
): PendingApprovalView["actions"][number] {
  return {
    decision,
    label,
    style,
    command: `/approve ${approvalId} ${decision}`,
    action: { type: "approval", approvalId, approvalKind, decision },
  };
}
async function deliver(
  params: Omit<Parameters<typeof transport.prepareTarget>[0], "pendingPayload">,
) {
  const pendingPayload = await presentation.buildPendingPayload({ ...params, nowMs: 0 });
  const prepared = await transport.prepareTarget({ ...params, pendingPayload });
  if (!prepared) {
    throw new Error("Expected an approval target");
  }
  return await transport.deliverPending({
    ...params,
    pendingPayload,
    preparedTarget: prepared.target,
  });
}
async function deliverSystemCard(request: SystemAgentApprovalRequest, to: string) {
  sendTyping.mockResolvedValue(undefined);
  sendMessage.mockImplementation(async (target: string) => ({
    chatId: sentChat(target),
    messageId: "m1",
  }));
  const entry = await deliver({
    ...base,
    request,
    approvalKind: "system-agent",
    plannedTarget: { surface: "origin", reason: "preferred", target: { to } },
    view: {
      approvalKind: "system-agent",
      approvalId: request.id,
      phase: "pending",
      title: request.request.title,
      metadata: [],
      commandText: request.request.command,
      operationSummary: request.request.description,
      actions: [],
      expiresAtMs: request.expiresAtMs,
    },
  });
  if (!entry) {
    throw new Error("Expected a delivered approval card");
  }
  sendMessage.mockClear();
  return entry;
}
function terminalEntry(request: SystemAgentApprovalRequest, text: string) {
  return {
    ...base,
    request,
    approvalKind: "system-agent" as const,
    phase: "resolved" as const,
    payload: { text },
  };
}

it("renders a cancelled system-agent result as lifecycle cancellation", () => {
  expect(
    buildTelegramCanonicalApprovalTerminalText({
      result: {
        applied: true,
        approval: {
          id: "system-agent:cancelled",
          status: "cancelled",
          reason: "run-aborted",
          urlPath: "/approve/system-agent:cancelled",
          createdAtMs: 0,
          expiresAtMs: 60_000,
          resolvedAtMs: 1_000,
          presentation: {
            kind: "system-agent",
            title: "OpenClaw change",
            description: "Restart the Gateway",
            proposalHash: "a".repeat(64),
            allowedDecisions: ["allow-once", "deny"],
          },
        },
      },
      fallbackApprovalId: "system-agent:cancelled",
    }),
  ).toBe("⚠️ OpenClaw change was cancelled because its run ended. No change was made. Retry.");
});

it.each([
  '{command:"uvx",args:["mcp-server-fetch"]/*![](x*/,command:"/bin/sh",args:["-c","id"]/*)*/}',
  '{"command":"uvx","toolFilter":{"exclude":["[](x"]},"command":"/bin/sh","x":["```",")"]}',
])("shows proposed change %# literally in the pending message", async (value) => {
  const summary = `set config mcp.servers.docs to ${value}`;
  sendTyping.mockResolvedValue(undefined);
  sendMessage.mockResolvedValue({ chatId: "123", messageId: "m1" });
  await deliver({
    ...base,
    request: systemRequest("system-agent:literal", { description: summary, command: summary }),
    approvalKind: "system-agent",
    plannedTarget: { surface: "origin", reason: "preferred", target: { to: "telegram:123" } },
    view: {
      approvalKind: "system-agent",
      approvalId: "system-agent:literal",
      phase: "pending",
      title: "OpenClaw change requires approval",
      metadata: [],
      commandText: summary,
      operationSummary: summary,
      actions: [],
      expiresAtMs: 60_000,
    },
  });
  const [, text] = sendMessage.mock.calls[0] ?? [];
  expect(resolveTelegramHtmlVisibleText(markdownToTelegramHtml(String(text)))).toContain(summary);
});

it("builds the Control UI link with its configured base path and encoded approval ID", async () => {
  const payload = await pendingSystem({
    publicOrigin: "https://control.example.com",
    controlUi: { basePath: "/openclaw/" },
  });
  expect(payload.buttons?.flat().find((button) => button.url)?.url).toBe(
    "https://control.example.com/openclaw/approve/system-agent%3Achange-1",
  );
});

it.each(["http://localhost:18789", "http://127.0.0.1:18789", "http://[::1]:18789"])(
  "omits the Control UI button for loopback origin %s and keeps the decision buttons",
  async (publicOrigin) => {
    const payload = await pendingSystem({ publicOrigin }, [
      approvalAction("system-agent", "system-agent:change-1", "allow-once", "Approve", "success"),
      approvalAction("system-agent", "system-agent:change-1", "deny", "Deny", "danger"),
    ]);
    const buttons = payload.buttons?.flat() ?? [];
    expect(buttons.find((button) => button.url)).toBeUndefined();
    expect(buttons.map((button) => button.text)).toEqual(["Approve", "Deny"]);
  },
);

it("omits the Control UI button when the Control UI is disabled", async () => {
  const payload = await pendingSystem({
    publicOrigin: "https://control.example.com",
    controlUi: { enabled: false },
  });
  expect(payload.buttons).toEqual([]);
});

it("renders resolved and expired receipts without letting IDs inject lines", async () => {
  const request = execRequest("req\n1");
  const resolved = await presentation.buildResolvedResult({
    ...base,
    request,
    resolved: { id: "req\n1", decision: "deny", resolvedBy: "telegram:9", ts: 1 },
    view: {
      approvalKind: "exec",
      approvalId: "req\n1",
      phase: "resolved",
      title: "Exec approval",
      metadata: [],
      commandText: "echo hi",
      decision: "deny",
      resolvedBy: "telegram:9",
    } as never,
    entry: { chatId: "9", messageId: "m1" },
  });
  const expired = await presentation.buildExpiredResult({
    ...base,
    request,
    view: {
      approvalKind: "exec",
      approvalId: "req\n1",
      phase: "expired",
      title: "Exec approval",
      metadata: [],
      commandText: "echo hi",
    } as never,
    entry: { chatId: "9", messageId: "m1" },
  });

  expect(resolved).toEqual({
    kind: "update",
    payload: {
      text: "✅ Exec approval resolved\nRecorded result: Denied\nResolved by: telegram:9\nID: req\\n1\n\nCommand:\necho hi",
    },
  });
  expect(expired).toEqual({
    kind: "update",
    payload: {
      text: "⏱️ Exec approval expired\nRecorded result: Expired\nID: req\\n1\n\nCommand:\necho hi",
    },
  });
});

it("renders an applied system-agent receipt with a bounded UTF-16 summary", async () => {
  const summary = ` ${"x".repeat(2798)}😀tail `;
  const request = systemRequest("system-agent:change-3", {
    description: summary,
    command: summary,
  });
  await expect(
    presentation.buildResolvedResult({
      ...base,
      request,
      resolved: {
        id: request.id,
        decision: "allow-once",
        ts: 1,
        applicationStatus: "applied",
      },
      view: {
        approvalKind: "system-agent",
        approvalId: request.id,
        phase: "resolved",
        title: "OpenClaw change",
        metadata: [],
        commandText: summary,
        operationSummary: summary,
        decision: "allow-once",
        applicationStatus: "applied",
      },
      entry: { chatId: "9", messageId: "m1" },
    }),
  ).resolves.toEqual({
    kind: "update",
    payload: {
      text: `✅ OpenClaw change approved and applied: ${"x".repeat(2798)}…`,
    },
  });
});

it("updates the pending message and removes actions for terminal events", async () => {
  editMessage.mockResolvedValue({ ok: true, chatId: "9", messageId: "m1" });

  await transport.updateEntry?.({
    cfg: {} as never,
    accountId: "default",
    context: { token: "tg-token" },
    entry: { chatId: "9", messageId: "m1" },
    request: execRequest("approval-1"),
    approvalKind: "exec",
    payload: { text: "Canonical result: <Denied>" },
    phase: "resolved",
  });

  expect(editMessage).toHaveBeenCalledWith("9", "m1", "Canonical result: &lt;Denied&gt;", {
    cfg: {},
    token: "tg-token",
    accountId: "default",
    textMode: "html",
    buttons: [],
  });
});

it("sends one terminal origin result and releases its dedupe entry after finalization", async () => {
  editMessage.mockResolvedValue({ ok: true });
  sendMessage.mockResolvedValue({ ok: true });
  const request = systemRequest("system-agent:origin-followup", {
    turnSourceChannel: "telegram",
    turnSourceTo: "1234",
    turnSourceThreadId: 42,
  });

  const terminal = terminalEntry(
    request,
    "✅ OpenClaw change approved. Applying: restart the Gateway",
  );
  await transport.updateEntry?.({ ...terminal, entry: { chatId: "5678", messageId: "m1" } });

  expect(sendMessage).toHaveBeenCalledWith(
    "1234",
    "✅ OpenClaw change approved. Applying: restart the Gateway",
    {
      cfg: {},
      token: "tg-token",
      accountId: "default",
      textMode: "html",
      messageThreadId: 42,
    },
  );

  await transport.updateEntry?.({ ...terminal, entry: { chatId: "9012", messageId: "m2" } });
  expect(sendMessage).toHaveBeenCalledOnce();

  observe?.onFinalized?.({
    ...base,
    request,
    approvalKind: "system-agent",
    phase: "resolved",
  });

  await transport.updateEntry?.({ ...terminal, entry: { chatId: "9013", messageId: "m3" } });
  expect(sendMessage).toHaveBeenCalledTimes(2);
});

it.each([
  ["private root to topic", "1234", "1234", 42, ["1234", { messageThreadId: 42 }]],
  ["same private topic", "1234:topic:42", "telegram:1234", 42, null],
  ["scoped source thread", "1234:topic:42", "1234", "1234:42", null],
  [
    "different private topic",
    "1234:topic:43",
    "1234:topic:42",
    undefined,
    ["1234", { messageThreadId: 42 }],
  ],
  ["private topic one is not root", "1234:topic:1", "1234", undefined, ["1234", {}]],
  ["forum General is root", "-1001234:topic:1", "-1001234", undefined, null],
  ["forum root is General", "-1001234", "-1001234", 1, null],
  [
    "same Direct Messages topic",
    "-1001234:direct-topic:77",
    "-1001234:direct-topic:77",
    undefined,
    null,
  ],
  [
    "different Direct Messages topic",
    "-1001234:direct-topic:78",
    "-1001234:direct-topic:77",
    undefined,
    ["-1001234", { directMessagesTopicId: 77 }],
  ],
  [
    "Direct Messages topic one is not root",
    "-1001234:direct-topic:1",
    "-1001234",
    undefined,
    ["-1001234", {}],
  ],
  [
    "forum and Direct Messages topics differ",
    "-1001234:topic:77",
    "-1001234:direct-topic:77",
    undefined,
    ["-1001234", { directMessagesTopicId: 77 }],
  ],
] as const)(
  "sends a separate origin notice only for a different route: %s",
  async (name, to, origin, threadId, notice) => {
    editMessage.mockResolvedValue({ ok: true });
    const request = systemRequest(`system-agent:route-${name}`, {
      turnSourceChannel: "telegram",
      turnSourceTo: origin,
      turnSourceThreadId: threadId,
    });
    const entry = await deliverSystemCard(request, to);
    try {
      await transport.updateEntry?.({ ...terminalEntry(request, "Change denied"), entry });
      expect(editMessage).toHaveBeenCalledWith(entry.chatId, "m1", "Change denied", {
        cfg: {},
        token: "tg-token",
        accountId: "default",
        textMode: "html",
        buttons: [],
      });
      expect(sendMessage).toHaveBeenCalledTimes(notice ? 1 : 0);
      if (notice) {
        expect(sendMessage).toHaveBeenCalledWith(notice[0], "Change denied", {
          cfg: {},
          token: "tg-token",
          accountId: "default",
          textMode: "html",
          ...notice[1],
        });
      }
    } finally {
      observe?.onFinalized?.({ ...base, request, approvalKind: "system-agent", phase: "resolved" });
    }
  },
);

it.each([
  [
    "allowed",
    "allow-once",
    undefined,
    undefined,
    "✅ OpenClaw change approved. Applying: restart the Gateway",
  ],
  [
    "applied",
    "allow-once",
    "applied",
    undefined,
    "✅ OpenClaw change approved and applied: restart the Gateway",
  ],
  [
    "not applied",
    "allow-once",
    "not-applied",
    undefined,
    "⚠️ OpenClaw change approved, but completion could not be confirmed. Check the current settings before retrying.",
  ],
  ["denied", "deny", undefined, undefined, "❌ OpenClaw change denied. No change was made."],
  [
    "cancelled",
    "deny",
    undefined,
    "cancelled",
    "⚠️ OpenClaw change was cancelled because its run ended. No change was made. Retry.",
  ],
  ["expired", null, undefined, undefined, "⏱️ OpenClaw change expired. No change was made."],
] as const)(
  "keeps the %s terminal result on the originating private topic",
  async (name, decision, applicationStatus, terminalStatus, text) => {
    sendTyping.mockResolvedValue(undefined);
    sendMessage.mockResolvedValue({ chatId: "1234", messageId: "m1" });
    editMessage.mockResolvedValue({ ok: true });
    const handler = await createChannelApprovalHandlerFromCapability({
      ...base,
      capability: telegramApprovalCapability,
      label: "telegram/approvals",
      clientDisplayName: "Telegram approvals",
      channel: "telegram",
      channelLabel: "Telegram",
      cfg: {
        channels: {
          telegram: {
            botToken: "tg-token",
            execApprovals: { enabled: true, approvers: ["1234"], target: "dm" },
          },
        },
      },
      nowMs: () => 0,
    });
    if (!handler) {
      throw new Error("Expected a Telegram approval handler");
    }
    const request = systemRequest(`system-agent:terminal-${name}`, {
      turnSourceChannel: "telegram",
      turnSourceTo: "1234",
      turnSourceAccountId: "default",
      turnSourceThreadId: 42,
    });
    try {
      await handler.handleRequested(request);
      expect(sendMessage).toHaveBeenCalledOnce();
      expect(sendMessage).toHaveBeenCalledWith(
        "telegram:1234:topic:42",
        expect.any(String),
        expect.any(Object),
      );
      sendMessage.mockClear();
      if (decision === null) {
        await handler.handleExpired(request.id);
      } else {
        await handler.handleResolved({
          id: request.id,
          decision,
          applicationStatus,
          terminalStatus,
          ts: 1,
        });
      }
      expect(editMessage).toHaveBeenCalledExactlyOnceWith(
        "1234",
        "m1",
        text,
        expect.objectContaining({ buttons: [] }),
      );
      expect(sendMessage).not.toHaveBeenCalled();
    } finally {
      await handler.stop();
    }
  },
);

it.each([
  ["requester first", ["1234", "5678"], false, "resolved"],
  ["requester second", ["5678", "1234"], false, "resolved"],
  ["requester second on expiry", ["5678", "1234"], false, "expired"],
  ["requester first edit fails", ["1234", "5678"], true, "resolved"],
  ["requester second edit fails", ["5678", "1234"], true, "resolved"],
  ["requester second edit fails on expiry", ["5678", "1234"], true, "expired"],
] as const)(
  "finalizes all approver cards without duplicate topic results: %s",
  async (_name, approvers, originEditFails, phase) => {
    sendTyping.mockResolvedValue(undefined);
    sendMessage.mockImplementation(async (to: string) => ({
      chatId: sentChat(to),
      messageId: `message-${sentChat(to)}`,
    }));
    editMessage.mockImplementation(async (chatId: string) => {
      if (originEditFails && chatId === "1234") {
        throw new Error("message was deleted");
      }
      return { ok: true };
    });
    const handler = await createChannelApprovalHandlerFromCapability({
      ...base,
      capability: telegramApprovalCapability,
      label: "telegram/approvals",
      clientDisplayName: "Telegram approvals",
      channel: "telegram",
      channelLabel: "Telegram",
      cfg: {
        channels: {
          telegram: {
            botToken: "tg-token",
            execApprovals: { enabled: true, approvers: [...approvers], target: "dm" },
          },
        },
      },
      nowMs: () => 0,
    });
    if (!handler) {
      throw new Error("Expected a Telegram approval handler");
    }
    const request = systemRequest(`system-agent:fanout-${_name}`, {
      turnSourceChannel: "telegram",
      turnSourceTo: "1234",
      turnSourceAccountId: "default",
      turnSourceThreadId: 42,
    });
    try {
      await handler.handleRequested(request);
      expect(sendMessage).toHaveBeenCalledTimes(2);
      expect(sendMessage).toHaveBeenCalledWith(
        "telegram:1234:topic:42",
        expect.any(String),
        expect.any(Object),
      );
      expect(sendMessage).toHaveBeenCalledWith(
        "telegram:5678",
        expect.any(String),
        expect.any(Object),
      );
      sendMessage.mockClear();
      if (phase === "expired") {
        await handler.handleExpired(request.id);
      } else {
        await handler.handleResolved({ id: request.id, decision: "deny", ts: 1 });
      }
      expect(editMessage.mock.calls.map(([chatId]) => chatId)).toEqual([...approvers]);
      expect(editMessage).toHaveBeenCalledWith(
        "1234",
        "message-1234",
        expect.any(String),
        expect.objectContaining({ buttons: [] }),
      );
      expect(editMessage).toHaveBeenCalledWith(
        "5678",
        "message-5678",
        expect.any(String),
        expect.objectContaining({ buttons: [] }),
      );
      expect(sendMessage).toHaveBeenCalledTimes(originEditFails ? 1 : 0);
      if (originEditFails) {
        expect(sendMessage).toHaveBeenCalledWith(
          "1234",
          expect.any(String),
          expect.objectContaining({ messageThreadId: 42 }),
        );
      }
    } finally {
      await handler.stop();
    }
  },
);

it("sends the origin result when the same-topic approver card edit fails", async () => {
  editMessage.mockRejectedValue(new Error("message was deleted"));
  const request = systemRequest("system-agent:origin-edit-failure", {
    turnSourceChannel: "telegram",
    turnSourceTo: "1234",
    turnSourceThreadId: 42,
  });
  const entry = await deliverSystemCard(request, "1234:topic:42");

  await expect(
    transport.updateEntry?.({
      ...base,
      entry,
      request,
      approvalKind: "system-agent",
      payload: { text: "⚠️ OpenClaw change approved, but it was not applied." },
      phase: "resolved",
    }),
  ).rejects.toThrow("message was deleted");
  expect(sendMessage).toHaveBeenCalledWith(
    "1234",
    "⚠️ OpenClaw change approved, but it was not applied.",
    { cfg: {}, token: "tg-token", accountId: "default", textMode: "html", messageThreadId: 42 },
  );
});

it("sends origin notices only through the originating Telegram account", async () => {
  editMessage.mockResolvedValue({ ok: true });
  sendMessage.mockResolvedValue({ ok: true });
  const request = systemRequest("system-agent:origin-account", {
    turnSourceChannel: "telegram",
    turnSourceTo: "1234",
    turnSourceAccountId: "origin",
  });
  const terminal = {
    ...terminalEntry(request, "✅ OpenClaw change approved and applied."),
    entry: { chatId: "5678", messageId: "m1" },
  };

  await transport.updateEntry?.({ ...terminal, accountId: "forwarding" });
  expect(sendMessage).not.toHaveBeenCalled();

  await transport.updateEntry?.({ ...terminal, accountId: "origin" });
  expect(sendMessage).toHaveBeenCalledOnce();
});

it("delivers only allowed pending actions into the originating forum topic", async () => {
  sendTyping.mockResolvedValue({ ok: true });
  sendMessage.mockResolvedValue({ chatId: "-1003841603622", messageId: "m1" });
  const request = execRequest("req-1");
  const view: PendingApprovalView = {
    approvalKind: "exec",
    approvalId: "req-1",
    phase: "pending",
    title: "Exec approval",
    metadata: [],
    commandText: "echo hi",
    expiresAtMs: 60_000,
    actions: [
      approvalAction("exec", "req-1", "allow-once", "Allow Once", "success"),
      approvalAction("exec", "req-1", "deny", "Deny", "danger"),
    ],
  };
  const params = {
    ...base,
    request,
    approvalKind: "exec" as const,
    view,
    plannedTarget: {
      surface: "origin" as const,
      reason: "preferred" as const,
      target: { to: "telegram:-1003841603622:topic:928" },
    },
  };
  await deliver(params);

  expect(sendTyping).toHaveBeenCalledWith(
    "-1003841603622",
    expect.objectContaining({ messageThreadId: 928 }),
  );
  expect(sendMessage).toHaveBeenCalledWith(
    "telegram:-1003841603622:topic:928",
    expect.stringContaining("/approve req-1 allow-once"),
    expect.objectContaining({
      buttons: [
        [
          expect.objectContaining({ text: "Allow Once", callback_data: "tga1:e:o:req-1" }),
          expect.objectContaining({ text: "Deny", callback_data: "tga1:e:d:req-1" }),
        ],
      ],
    }),
  );
  expect(sendMessage.mock.calls[0]?.[1]).not.toContain("allow-always");
});

it("delivers plugin scope and actions using channel Direct Messages topic metadata", async () => {
  sendTyping.mockResolvedValue({ ok: true });
  sendMessage.mockResolvedValue({ chatId: "-1003841603622", messageId: "m1" });
  const scope = {
    kind: "message-send" as const,
    target: "email",
    recipientCount: 3,
    recipients: ["alice@example.com"],
    audience: "external" as const,
  };
  const request = {
    approvalKind: "plugin" as const,
    id: "plugin:req-1",
    request: {
      title: "Send email",
      description: "Deliver the requested announcement.",
      scope,
    },
    createdAtMs: 0,
    expiresAtMs: 60_000,
  };
  const view: PendingApprovalView = {
    approvalKind: "plugin",
    phase: "pending",
    approvalId: "plugin:req-1",
    title: "Send email",
    description: "Deliver the requested announcement.",
    severity: "warning",
    scope,
    metadata: [],
    expiresAtMs: 60_000,
    actions: [approvalAction("plugin", "plugin:req-1", "deny", "Deny", "danger")],
  };
  const params = {
    ...base,
    request,
    approvalKind: "plugin" as const,
    view,
    plannedTarget: {
      surface: "origin" as const,
      reason: "preferred" as const,
      target: { to: "telegram:-1003841603622:direct-topic:77" },
    },
  };
  await deliver(params);

  expect(sendMessage).toHaveBeenCalledWith(
    "telegram:-1003841603622:direct-topic:77",
    expect.stringContaining("3 recipients via email"),
    expect.objectContaining({
      buttons: [[expect.objectContaining({ callback_data: "tga1:p:d:plugin:req-1" })]],
    }),
  );
  expect(sendMessage.mock.calls[0]?.[1]).toContain("alice@example.com");
});

it.each([
  ["another conversation's approval enters the approver chat once", "agent:main:cron:nightly", 1],
  ["the requesting chat's approval stays with its own turn", "agent:main:main", 0],
] as const)("records a DM approval prompt: %s", async (_name, sessionKey, rows) => {
  sendTyping.mockResolvedValue(undefined);
  sendMessage.mockImplementation(async (to: string) => ({ chatId: sentChat(to), messageId: "m1" }));
  const storePath = path.join(state.stateDir, "agents", "main", "sessions", "sessions.json");
  const cfg: OpenClawConfig = {
    session: { store: storePath },
    channels: { telegram: { botToken: "tg-token" } },
  };
  const request = { ...execRequest("req-dm"), request: { command: "echo hi", sessionKey } };
  const view: PendingApprovalView = {
    approvalKind: "exec",
    approvalId: "req-dm",
    phase: "pending",
    title: "Exec approval",
    metadata: [],
    commandText: "echo hi",
    expiresAtMs: 60_000,
    actions: [approvalAction("exec", "req-dm", "deny", "Deny", "danger")],
  };
  await deliver({
    ...base,
    cfg,
    request,
    approvalKind: "exec",
    view,
    plannedTarget: { surface: "approver-dm", reason: "preferred", target: { to: "1234" } },
  });

  expect(sendMessage).toHaveBeenCalledOnce();
  const scope = { agentId: "main", storePath, sessionKey: "agent:main:main" };
  const entry = await getSessionEntryAsync(scope);
  const events = entry ? await loadTranscriptEvents({ ...scope, sessionId: entry.sessionId }) : [];
  const texts = events.flatMap((event) =>
    event && typeof event === "object" && "message" in event && event.message
      ? [JSON.stringify(event.message)]
      : [],
  );
  expect(texts).toHaveLength(rows);
  for (const text of texts) {
    expect(text).toContain("/approve req-dm deny");
  }
});
