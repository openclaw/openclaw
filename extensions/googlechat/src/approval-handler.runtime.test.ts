import type {
  ExecApprovalPendingView,
  ResolvedApprovalView,
} from "openclaw/plugin-sdk/approval-handler-runtime";
import { resolveExecApprovalCommandDisplay } from "openclaw/plugin-sdk/approval-reply-runtime";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import { beforeEach, expect, it, vi } from "vitest";
import type { ResolvedGoogleChatAccount } from "./accounts.js";
import {
  shouldSuppressGoogleChatManualExecApprovalFollowupText,
  unregisterGoogleChatManualApprovalFollowupSuppression,
} from "./approval-card-actions.js";
import type { GoogleChatCardV2 } from "./types.js";

const sendGoogleChatMessage = vi.hoisted(() => vi.fn());
const updateGoogleChatMessage = vi.hoisted(() => vi.fn());

vi.mock("./api.js", async () => {
  const actual = await vi.importActual<typeof import("./api.js")>("./api.js");
  return {
    ...actual,
    sendGoogleChatMessage,
    updateGoogleChatMessage,
  };
});

const { googleChatApprovalNativeRuntime } = await import("./approval-handler.runtime.js");
const { presentation, transport } = googleChatApprovalNativeRuntime;

beforeEach(() => {
  vi.clearAllMocks();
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

function followupSuppressed(text = "Please reply with:\n`/approve approval-1 allow-once`") {
  return shouldSuppressGoogleChatManualExecApprovalFollowupText(text);
}

async function preparePendingDelivery(view = createPendingView(), context = handlerContext) {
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
    target: { to: "spaces/AAA", threadId: "threads/T1" },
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
  const deliver = () =>
    transport.deliverPending({
      ...params,
      plannedTarget,
      preparedTarget: prepared.target,
      pendingPayload,
    });
  return { pendingPayload, request, view, deliver };
}

it("shows both ends of a shortened command and links its exact approval", async () => {
  const view = createPendingView();
  view.approvalId = "exec:approval/1";
  view.commandText = `echo start ${"a".repeat(1796)}😀${"b".repeat(100)}; echo tail`;

  const { pendingPayload } = await preparePendingDelivery(view, {
    ...handlerContext,
    cfg: {
      ...cfg,
      gateway: {
        publicOrigin: "https://gateway.example.test",
        controlUi: { basePath: "/control" },
      },
    },
  });
  const commandText = getTextParagraphText(pendingPayload, "Command");

  expect(commandText).toMatch(
    /^<b>Shortened command preview<\/b><br><pre><code>echo start .*…\[\d+ chars hidden\]…/s,
  );
  expect(commandText).toContain("; echo tail</code></pre>");
  expect(commandText.isWellFormed()).toBe(true);
  expect(JSON.stringify(pendingPayload.cardsV2)).not.toContain("\\ud83d");
  expect(JSON.stringify(pendingPayload.cardsV2)).toContain(
    "https://gateway.example.test/control/approve/exec%3Aapproval%2F1",
  );
  expect(pendingPayload.allowedDecisions).toEqual(["allow-once", "deny"]);
});

it.each([
  { gateway: undefined },
  { gateway: { publicOrigin: "https://gateway.example.test", controlUi: { enabled: false } } },
])("retains decisions when a shortened preview has no reachable review link", async (options) => {
  const view = createPendingView();
  view.commandPreview = `${"x".repeat(2000)}; echo preview-tail`;
  const { pendingPayload } = await preparePendingDelivery(view, {
    ...handlerContext,
    cfg: { ...cfg, ...options },
  });
  expect(getTextParagraphText(pendingPayload, "Preview")).toContain("preview-tail</code></pre>");
  expect(JSON.stringify(pendingPayload.cardsV2)).not.toContain("Review in OpenClaw");
  expect(pendingPayload.allowedDecisions).toEqual(["allow-once", "deny"]);
});

it("renders control characters through the production exec display contract", async () => {
  const view = createPendingView();
  Object.assign(
    view,
    resolveExecApprovalCommandDisplay({
      command: "printf 'before\\r\\nafter'\r\n",
      commandPreview: "echo before\rafter",
    }),
  );
  const { pendingPayload } = await preparePendingDelivery(view);
  expect(getTextParagraphText(pendingPayload, "Command")).toBe(
    "<pre><code>printf 'before\\r\\nafter'\\u{D}\\u{A}</code></pre>",
  );
  expect(getTextParagraphText(pendingPayload, "Preview")).toBe(
    "<pre><code>echo before\\u{D}after</code></pre>",
  );
});

it("does not mistake a literal omission marker for a shortened command", async () => {
  const view = createPendingView();
  view.commandText = "echo '…[42 chars hidden]…'";
  const { pendingPayload } = await preparePendingDelivery(view);
  expect(getTextParagraphText(pendingPayload, "Command")).toBe(
    `<pre><code>${view.commandText}</code></pre>`,
  );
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

it("carries review only for the complete Google Chat command", async () => {
  const view = createPendingView();
  view.warningText =
    "The same command can behave differently if your shell configuration changes. This approval covers both the command shown and anything your shell runs automatically at startup.\n\nAlways allow lets this agent repeat the exact command on this host without asking again, even if what runs at startup changes.";
  const action = view.actions[0]?.action;
  if (action?.type !== "approval") {
    throw new Error("Expected an approval");
  }
  action.reviewedOperation = "dynamic-login";
  const { pendingPayload } = await preparePendingDelivery(view);
  expect(getTextParagraphText(pendingPayload, "Review")).toBe(view.warningText.split("\n\n")[0]);
  expect(pendingPayload.actionTokens[0]).toHaveProperty("reviewedOperation", "dynamic-login");
  expect(pendingPayload.actionTokens[1]).not.toHaveProperty("reviewedOperation");
  view.actions.push({
    ...view.actions[0]!,
    decision: "allow-always",
    label: "Always allow",
    action: { ...action, decision: "allow-always" },
  });
  const extended = await preparePendingDelivery(view);
  expect(getTextParagraphText(extended.pendingPayload, "Review")).toBe(
    view.warningText.replace("\n\nAlways allow", "<br><br><b>Always allow</b>"),
  );
  for (const cwd of ["x".repeat(1800), "&".repeat(360)]) {
    view.metadata = [
      { label: "CWD", value: cwd },
      { label: "Node", value: "node-lab-east" },
    ];
    const { pendingPayload: limited } = await preparePendingDelivery(view);
    expect(getTextParagraphText(limited, "Details")).not.toContain("node-lab-east");
    expect(limited.actionTokens.map(({ decision }) => decision)).toEqual(["deny"]);
    expect(JSON.stringify(limited.cardsV2)).toContain("Review the full request");
    expect(JSON.stringify(limited.cardsV2)).not.toContain("Allow Once");
    expect(getTextParagraphText(limited, "Review")).toBe(view.warningText.split("\n\n")[0]);
  }
  view.metadata = [];
  view.commandText = "x".repeat(2000);
  const cut = await preparePendingDelivery(view);
  expect(cut.pendingPayload.allowedDecisions).toEqual(["deny"]);
});
