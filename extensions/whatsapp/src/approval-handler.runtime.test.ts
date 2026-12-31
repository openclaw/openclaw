import { setImmediate as tick } from "node:timers/promises";
import { createPluginRuntimeMock } from "openclaw/plugin-sdk/channel-test-helpers";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import { describe, expect, it, vi } from "vitest";
import { buildWhatsAppApprovalCard } from "./approval-buttons.js";
import { whatsappApprovalNativeRuntime } from "./approval-handler.runtime.js";
import { buildQuotedMessageOptions } from "./quoted-message.js";
import * as runtime from "./runtime.js";
import * as send from "./send.js";
import { withWhatsAppSocketOperationTimeout } from "./socket-timing.js";
const { presentation, transport, interactions } = whatsappApprovalNativeRuntime;

function approvalContext(id = "exec-1") {
  return {
    cfg: {},
    accountId: "default",
    context: { accountId: "default" },
    request: { id, request: { command: "echo hi" }, createdAtMs: 0, expiresAtMs: 60_000 },
    approvalKind: "exec" as const,
    view: {
      approvalKind: "exec" as const,
      approvalId: id,
      phase: "pending" as const,
      title: "Approval",
      metadata: [],
      commandText: "echo hi",
      actions: [],
      expiresAtMs: 60_000,
    },
    pendingPayload: {
      manualFallbackPayload: { text: "pending" },
      reactionPayload: {
        text: "pending",
        allowedDecisions: ["allow-once" as const],
        reactionBindings: [],
      },
    },
  };
}

const plannedTarget = {
  surface: "origin" as const,
  reason: "preferred" as const,
  target: { to: "15551230000@s.whatsapp.net" },
};

async function finishPending<T>(operation: T | Promise<T>, complete: () => void) {
  let settled = false;
  const pending = Promise.resolve(operation).then((value) => {
    settled = true;
    return value;
  });
  await tick();
  expect(settled).toBe(false);
  complete();
  return pending;
}

describe("whatsappApprovalNativeRuntime", () => {
  it("renders allowed thumbs-only reactions in pending exec approvals", async () => {
    const payload = await presentation.buildPendingPayload({
      ...approvalContext(),
      nowMs: 0,
      view: {
        ...approvalContext().view,
        warningText: "Check the destination",
        scope: { kind: "external-post", target: "github", visibility: "public" },
        actions: [
          {
            decision: "allow-once",
            label: "Allow Once",
            command: "/approve exec-1 allow-once",
            style: "success",
          },
          {
            decision: "deny",
            label: "Deny",
            command: "/approve exec-1 deny",
            style: "danger",
          },
        ],
      },
    });

    const text = payload.reactionPayload.text ?? "";
    expect(text).toContain("Check the destination");
    expect(text).toContain("Post publicly to github");
    expect(text).toContain("```sh\necho hi\n```");
    expect(text.match(/exec-1/g)).toHaveLength(1);
    expect(text).toContain("Reply with:\n/approve exec-1 deny\nOr replace deny with allow-once.");
    expect(payload.manualFallbackPayload.text).toContain("/approve exec-1 allow-once");
    expect(payload.manualFallbackPayload.text).not.toContain("React with:");
    expect(payload.reactionPayload.text).toContain("👍 Allow Once");
    expect(payload.reactionPayload.text).toContain("👎 Deny");
    expect(payload.reactionPayload.text).not.toContain("1️⃣ Allow Once");
    expect(payload.reactionPayload.text).not.toContain("2️⃣ Allow Always");
    expect(payload.reactionPayload.text).not.toContain("3️⃣ Deny");
    expect(payload.reactionPayload.allowedDecisions).toEqual(["allow-once", "deny"]);
  });

  const entry = {
    accountId: "default",
    to: "+15551230000",
    remoteJid: "15551230000@s.whatsapp.net",
    messageId: "pending-message",
  };

  it.each([
    ["allow-once", "Allowed once"],
    ["allow-always", "Allowed always"],
    ["deny", "Denied"],
  ] as const)("reports %s without echoing the approver or ID", async (decision, label) => {
    const context = approvalContext();
    const resolvedBy = "WhatsApp approval (+15551230000)";
    const result = await presentation.buildResolvedResult({
      ...context,
      entry,
      resolved: { id: context.request.id, decision, resolvedBy, ts: 1 },
      view: { ...context.view, phase: "resolved", decision, resolvedBy },
    });
    expect(result).toEqual({ kind: "update", payload: { text: `${label}.` } });
  });

  it("offers only permitted actions and quotes the command in the receipt", async () => {
    const context = approvalContext();
    const pluginRuntime = createPluginRuntimeMock();
    const log = vi.spyOn(runtime, "getWhatsAppRuntime").mockReturnValue(pluginRuntime);
    const sent = vi.spyOn(send, "sendMessageWhatsApp").mockResolvedValue({
      messageId: entry.messageId,
      toJid: entry.remoteJid,
    });
    const now = vi.spyOn(Date, "now").mockReturnValue(0);
    const cfg = {
      agents: { entries: { main: { name: "Scout" } } },
      channels: { whatsapp: { allowFrom: [entry.to] } },
    };
    const view = {
      ...context.view,
      agentId: "main",
      host: "gateway",
      cwd: "/home/test/src",
      ask: "always",
      warningText: "Check destination",
      envKeys: ["PATH"],
      metadata: [{ label: "Scope", value: "Post publicly to github" }],
      scope: { kind: "external-post" as const, target: "github", visibility: "public" as const },
      expiresAtMs: 1_800_000,
      actions: [
        {
          decision: "allow-once" as const,
          label: "Allow Once",
          command: "/approve exec-1 allow-once",
          style: "success" as const,
        },
        {
          decision: "deny" as const,
          label: "Deny",
          command: "/approve exec-1 deny",
          style: "danger" as const,
        },
      ],
    };
    try {
      const pendingPayload = await presentation.buildPendingPayload({
        ...context,
        cfg,
        view,
        nowMs: 0,
      });
      const delivered = await transport.deliverPending({
        ...context,
        cfg,
        view,
        pendingPayload,
        plannedTarget,
        preparedTarget: entry,
      });
      const card = sent.mock.calls[0]?.[2]?.approvalCard;
      expect(card?.title).toBe("Scout requests permission");
      expect(card?.body).toContain("Run this command on the gateway host?");
      expect(card?.body).toContain("```\necho hi\n```");
      expect(card?.body).toContain("Check destination");
      expect(card?.body).toContain("Folder: ~/src");
      expect(card?.body).toContain("Environment overrides: PATH");
      expect(card?.body).toContain("Post publicly to github");
      expect(card?.footer).toBe("Expires in 30 minutes");
      expect(card?.buttons.map((button) => button.text)).toEqual(["Allow once", "Deny"]);
      expect([card?.title, card?.body, card?.footer].join("\n")).not.toMatch(
        /exec-1|\/approve|React with|allow-always/i,
      );
      if (!delivered || !card) {
        throw new Error("Missing card delivery");
      }
      expect(delivered.buttonToken).toBe(card.token);
      await transport.updateEntry!({
        ...context,
        cfg,
        entry: delivered,
        phase: "resolved",
        payload: { text: "Denied." },
      });
      expect(sent.mock.calls[1]?.[2]?.quotedMessageKey).toMatchObject({
        id: entry.messageId,
        messageText: "echo hi",
      });
      for (const [to, config] of [
        ["12345@g.us", cfg],
        [entry.to, {}],
        [entry.to, { channels: { whatsapp: { ...cfg.channels.whatsapp, replyToMode: "off" } } }],
      ] as const) {
        const fallback = await transport.deliverPending({
          ...context,
          cfg: config,
          view,
          pendingPayload,
          plannedTarget,
          preparedTarget: { ...entry, to },
        });
        expect(sent.mock.lastCall?.[2]?.approvalCard).toBeUndefined();
        expect(sent.mock.lastCall?.[1]).toContain("\n/approve exec-1 deny\n");
        expect(fallback?.buttonToken).toBeUndefined();
        if (!fallback) {
          throw new Error("Missing fallback delivery");
        }
        await transport.updateEntry!({
          ...context,
          cfg: config,
          entry: fallback,
          phase: "resolved",
          payload: { text: "Denied." },
        });
        expect(sent.mock.lastCall?.[2]?.quotedMessageKey).toMatchObject({
          id: entry.messageId,
          messageText: "echo hi",
        });
      }
    } finally {
      now.mockRestore();
      sent.mockRestore();
      log.mockRestore();
    }
  });

  it("reports an unconfirmed card to the router instead of triggering another prompt", async () => {
    vi.useFakeTimers({ now: 0 });
    const log = vi.spyOn(runtime, "getWhatsAppRuntime").mockReturnValue(createPluginRuntimeMock());
    const sent = vi
      .spyOn(send, "sendMessageWhatsApp")
      .mockImplementation(() =>
        withWhatsAppSocketOperationTimeout("sendMessage", new Promise<never>(() => {}), 100),
      );
    const onDeliveryUncertain = vi.fn();
    try {
      const delivery = transport.deliverPending({
        ...approvalContext(),
        cfg: { channels: { whatsapp: { allowFrom: [entry.to] } } },
        plannedTarget,
        preparedTarget: entry,
        onDeliveryUncertain,
      });
      const failure = expect(delivery).rejects.toMatchObject({ deliveryState: "unknown" });
      await vi.advanceTimersByTimeAsync(100);
      await failure;
      expect(onDeliveryUncertain).toHaveBeenCalledOnce();
      expect(sent).toHaveBeenCalledOnce();
    } finally {
      sent.mockRestore();
      log.mockRestore();
      vi.useRealTimers();
    }
  });

  it("falls back rather than clipping a command, losing scope or disguising a target", () => {
    const { view } = approvalContext();
    const card = (extra: Partial<Parameters<typeof buildWhatsAppApprovalCard>[0]["view"]>) =>
      buildWhatsAppApprovalCard({ view: { ...view, ...extra }, decisions: ["deny"], nowMs: 0 });
    expect(card({ commandText: "x".repeat(1025) })).toBeUndefined();
    expect(card({ commandText: "echo ```" })).toBeUndefined();
    expect(card({ cwd: "/tmp/\nAllowed once." })).toBeUndefined();
    expect(
      card({ scope: { kind: "external-post", target: "github", visibility: "public" } }),
    ).toBeUndefined();
    expect(card({ expiresAtMs: 0 })).toBeUndefined();
    const nodeId = "a".repeat(64);
    const node = card({ host: "node", nodeId, commandText: "`run` && echo `date`" });
    expect(node?.body).toContain("Run this command on a paired node?");
    expect(node?.body).toContain(`Node ID: ${nodeId}`);
    expect(node?.body).toContain("```\n`run` && echo `date`\n```");
    expect(node?.buttons.map((button) => button.text)).toEqual(["Deny"]);
  });

  it("links expiry to the request by quote, or by exact ID when quoting is off", async () => {
    const context = approvalContext();
    const result = await presentation.buildExpiredResult({
      ...context,
      entry,
      view: { ...context.view, phase: "expired" },
    });
    if (result.kind !== "update") {
      throw new Error("Missing expiry receipt");
    }
    const sent = vi.spyOn(send, "sendMessageWhatsApp").mockResolvedValue({
      messageId: "receipt",
      toJid: entry.remoteJid,
    });
    const log = vi.spyOn(runtime, "getWhatsAppRuntime").mockReturnValue(createPluginRuntimeMock());
    try {
      for (const replyToMode of [undefined, "off"] as const) {
        await transport.updateEntry!({
          ...context,
          cfg: { channels: { whatsapp: { replyToMode } } },
          entry,
          phase: "expired",
          payload: result.payload,
        });
      }
      const [, text, options] = sent.mock.calls[0]!;
      expect(text).toBe("Approval expired.");
      const key = options?.quotedMessageKey;
      expect(buildQuotedMessageOptions({ ...key, messageId: key?.id })?.quoted?.key.id).toBe(
        entry.messageId,
      );
      expect(sent.mock.calls[1]?.[1]).toBe("Approval expired. ID: exec-1");
    } finally {
      sent.mockRestore();
      log.mockRestore();
    }
  });

  it.each([
    ["explicit account", {}, "ops", "ops"],
    [
      "configured default",
      { channels: { whatsapp: { defaultAccount: "work", accounts: { work: {} } } } },
      undefined,
      "work",
    ],
  ] as const)("normalizes targets with %s", async (_name, cfg, accountId, expectedAccount) => {
    await expect(
      transport.prepareTarget({
        ...approvalContext(),
        cfg,
        accountId,
        context: { accountId },
        plannedTarget,
      }),
    ).resolves.toEqual({
      dedupeKey: expect.stringContaining(`${expectedAccount}:`),
      target: { to: "+15551230000", accountId: expectedAccount },
    });
  });
});

it("waits for native reaction binding and cleanup completion", async () => {
  const bindingWrite = createDeferred<null>();
  const cleanupWrite = createDeferred<void>();
  const register = vi
    .spyOn(await import("./approval-reactions.js"), "registerWhatsAppApprovalReactionTarget")
    .mockReturnValue(bindingWrite.promise);
  const unregister = vi
    .spyOn(await import("./approval-reactions.js"), "unregisterWhatsAppApprovalReactionTarget")
    .mockReturnValue(cleanupWrite.promise);
  const entry = {
    accountId: "default",
    to: "+15551230000",
    remoteJid: "15551230000@s.whatsapp.net",
    messageId: "approval-message",
  };
  const context = approvalContext("exec-pending");
  try {
    await expect(
      finishPending(interactions!.bindPending!({ ...context, entry }), () =>
        bindingWrite.resolve(null),
      ),
    ).resolves.toBeNull();
    await finishPending(interactions!.unbindPending!({ ...context, entry, binding: true }), () =>
      cleanupWrite.resolve(),
    );
  } finally {
    bindingWrite.resolve(null);
    cleanupWrite.resolve();
    register.mockRestore();
    unregister.mockRestore();
  }
});
