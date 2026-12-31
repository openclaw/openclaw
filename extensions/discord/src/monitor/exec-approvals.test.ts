import type { ApprovalResolveResult } from "openclaw/plugin-sdk/approval-gateway-runtime";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { buildExecApprovalCustomId, parseExecApprovalData } from "../approval-custom-id.js";
import { discordApprovalNativeRuntime } from "../approval-handler.runtime.js";
import { parseCustomId } from "../internal/components.base.js";
import type { BaseComponentInteraction, ComponentData } from "../internal/discord.js";

const resolveApprovalOverGatewayMock = vi.hoisted(() => vi.fn());

vi.mock("openclaw/plugin-sdk/approval-gateway-runtime", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("openclaw/plugin-sdk/approval-gateway-runtime")>();
  return {
    ...actual,
    resolveApprovalOverGateway: resolveApprovalOverGatewayMock,
  };
});

import {
  createDiscordExecApprovalButtonContext,
  createExecApprovalButton,
} from "./exec-approvals.js";

function buildConfig(
  execApprovals?: NonNullable<NonNullable<OpenClawConfig["channels"]>["discord"]>["execApprovals"],
): OpenClawConfig {
  return {
    channels: {
      discord: {
        token: "discord-token",
        execApprovals,
      },
    },
  } as OpenClawConfig;
}

function createInteraction(
  overrides?: Partial<BaseComponentInteraction>,
  approvalKind: Parameters<typeof buildExecApprovalCustomId>[1] = "exec",
  approvalId = "abc",
): BaseComponentInteraction {
  return {
    userId: "123",
    reply: vi.fn(async () => undefined),
    acknowledge: vi.fn(),
    message: { id: "message-1" },
    fetchReply: vi.fn(async () => ({
      components: [
        {
          type: 1,
          components: (["allow-once", "allow-always", "deny"] as const).map((decision) => ({
            type: 2,
            custom_id: buildExecApprovalCustomId(approvalId, approvalKind, decision),
          })),
        },
      ],
    })),
    editReply: vi.fn(),
    followUp: vi.fn(),
    ...overrides,
  } as unknown as BaseComponentInteraction;
}

function createApprovalResolution(params?: {
  id?: string;
  applied?: boolean;
  status?: "allowed" | "denied" | "expired" | "cancelled";
  decision?: "allow-once" | "allow-always" | "deny";
}): ApprovalResolveResult {
  const status = params?.status ?? "allowed";
  return {
    applied: params?.applied ?? true,
    approval: {
      id: params?.id ?? "abc",
      status,
      ...(status === "allowed" ? { decision: params?.decision ?? "allow-once" } : {}),
      ...(status === "denied" ? { decision: "deny" } : {}),
    },
  } as ApprovalResolveResult;
}

describe("discord exec approval monitor helpers", () => {
  beforeEach(() => {
    resolveApprovalOverGatewayMock.mockReset();
  });

  it.each([
    ["exec", "plugin:looks-like-plugin", "allow-once"],
    ["plugin", "plain-plugin-id", "deny"],
    ["system-agent", "change-1", "allow-once"],
    ["system-agent", "change-2", "deny"],
  ] as const)("round-trips %s approval custom ids", (approvalKind, approvalId, action) => {
    const customId = buildExecApprovalCustomId(approvalId, approvalKind, action);
    const parsed = parseCustomId(customId);

    expect(parsed.key).toBe("execapproval");
    expect(parseExecApprovalData(parsed.data)).toEqual({
      approvalId,
      approvalKind,
      action,
    });
  });

  it("rejects malformed or ownerless button payloads", () => {
    expect(parseExecApprovalData({ kind: "exec", id: "abc", action: "invalid" })).toBeNull();
    expect(parseExecApprovalData({ kind: "tool", id: "abc", action: "deny" })).toBeNull();
    expect(parseExecApprovalData({ id: "abc", action: "deny" })).toBeNull();
    expect(parseExecApprovalData({ kind: "exec", id: "%zz", action: "deny" })).toBeNull();
    expect(parseExecApprovalData({ kind: "plugin", action: "deny" } as ComponentData)).toBeNull();
  });

  it("rejects invalid approval button payloads", async () => {
    const interaction = createInteraction();
    const button = createExecApprovalButton({
      getApprovers: () => ["123"],
      resolveApproval: async () => ({ ok: true, resolution: createApprovalResolution() }),
    });

    await button.run(interaction, { id: "", action: "" });

    expect(interaction["reply"]).toHaveBeenCalledWith({
      content: "This approval is no longer valid.",
      ephemeral: true,
    });
  });

  it("resolves a disclosed login only from its delivered Discord control", async () => {
    const nowMs = Date.now();
    const expiresAtMs = nowMs + 60_000;
    const warningText =
      "The same command can behave differently if your shell configuration changes. This approval covers both the command shown and anything your shell runs automatically at startup.\n\nAlways allow lets this agent repeat the exact command on this host without asking again, even if what runs at startup changes.";
    const id = "req-123";
    const request = {
      id,
      createdAtMs: nowMs,
      expiresAtMs,
      request: { command: "/bin/sh -lc 'echo ok'", warningText, loginOperation: "a".repeat(64) },
    };
    const view = {
      approvalId: id,
      approvalKind: "exec" as const,
      phase: "pending" as const,
      title: "Exec approval",
      metadata: [],
      commandText: request.request.command,
      warningText,
      expiresAtMs,
      actions: (["allow-once", "deny"] as const).map((decision) => ({
        decision,
        label: decision === "deny" ? "Deny" : "Allow once",
        style: decision === "deny" ? ("danger" as const) : ("success" as const),
        command: "/approve " + id + " " + decision,
        action: {
          type: "approval" as const,
          approvalId: id,
          approvalKind: "exec" as const,
          decision,
          ...(decision === "allow-once" ? { reviewedOperation: "dynamic-login" as const } : {}),
        },
      })),
    };
    const params = {
      cfg: {},
      accountId: "default",
      context: { token: "test", config: { enabled: true, approvers: ["123"] } },
      request,
      view,
      approvalKind: "exec" as const,
      nowMs,
    };
    const pendingPayload =
      await discordApprovalNativeRuntime.presentation.buildPendingPayload(params);
    expect(JSON.stringify(pendingPayload)).toContain(warningText.split("\n\n")[0]);
    expect(JSON.stringify(pendingPayload)).not.toContain("lets this agent repeat");

    const customId = JSON.stringify(pendingPayload.body).match(
      /execapproval:kind=login;id=[^"]+;action=allow-once/,
    )?.[0];
    expect(customId).toBeDefined();
    const data = parseCustomId(customId!).data;
    const ctx = createDiscordExecApprovalButtonContext({
      cfg: buildConfig(params.context.config),
      accountId: "default",
      config: params.context.config,
    });
    const button = createExecApprovalButton(ctx);
    const press = async (channelId: string, userId = "123") => {
      const interaction = createInteraction({ userId });
      Object.assign(interaction.message!, { channelId });
      await button.run(interaction, data);
    };
    resolveApprovalOverGatewayMock.mockResolvedValue(createApprovalResolution());
    await press("channel");
    await discordApprovalNativeRuntime.interactions?.bindPending?.({
      ...params,
      pendingPayload,
      entry: { discordChannelId: "channel", discordMessageId: "message-1" },
    });
    await press("wrong");
    await press("channel", "999");
    expect(resolveApprovalOverGatewayMock).not.toHaveBeenCalled();
    await press("channel");
    await press("channel");
    expect(resolveApprovalOverGatewayMock).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        approvalId: id,
        reviewedOperation: "dynamic-login",
        decision: "allow-once",
      }),
    );
    const cut = await discordApprovalNativeRuntime.presentation.buildPendingPayload({
      ...params,
      view: { ...view, commandText: "a".repeat(1500) },
    });
    expect(JSON.stringify(cut.body)).not.toContain("action=allow-once");
    expect(JSON.stringify(cut.body)).toContain("action=deny");
  });

  it.each(["exec", "plugin", "system-agent"] as const)(
    "blocks non-approvers from approving %s clicks before resolution",
    async (approvalKind) => {
      const interaction = createInteraction({ userId: "999" });
      const resolveApproval = vi.fn(
        async () =>
          ({
            ok: true,
            resolution: createApprovalResolution(),
          }) as const,
      );
      const button = createExecApprovalButton({
        getApprovers: () => ["123"],
        resolveApproval,
      });

      await button.run(interaction, { kind: approvalKind, id: "abc", action: "allow-once" });

      expect(interaction["reply"]).toHaveBeenCalledWith({
        content: "⛔ You are not authorized to approve requests.",
        ephemeral: true,
      });
      expect(resolveApproval).not.toHaveBeenCalled();
    },
  );

  it.each(["exec", "plugin", "system-agent"] as const)(
    "acknowledges and resolves valid %s approval clicks",
    async (approvalKind) => {
      const editReply = vi.fn();
      const interaction = createInteraction({ editReply }, approvalKind);
      const resolveApproval = vi.fn(
        async () =>
          ({
            ok: true,
            resolution: createApprovalResolution(),
          }) as const,
      );
      const button = createExecApprovalButton({
        getApprovers: () => ["123"],
        resolveApproval,
      });

      await button.run(interaction, { kind: approvalKind, id: "abc", action: "allow-once" });

      expect(interaction["acknowledge"]).toHaveBeenCalled();
      expect(resolveApproval).toHaveBeenCalledWith("abc", approvalKind, "allow-once", "123");
      expect(JSON.stringify(editReply.mock.calls[0]?.[0])).toContain("Approval resolved");
      expect(interaction["followUp"]).not.toHaveBeenCalled();
    },
  );

  it("shows the canonical result when the clicked message cannot be edited", async () => {
    const interaction = createInteraction({
      editReply: vi.fn(async () => {
        throw new Error("message edit failed");
      }),
    });
    const button = createExecApprovalButton({
      getApprovers: () => ["123"],
      resolveApproval: async () => ({
        ok: true,
        resolution: createApprovalResolution({
          applied: true,
          status: "allowed",
          decision: "allow-once",
        }),
      }),
    });

    await button.run(interaction, { kind: "exec", id: "abc", action: "allow-once" });

    expect(interaction["followUp"]).toHaveBeenCalledWith({
      content: "Approval resolved: Allowed once.",
      ephemeral: true,
    });
  });

  it("cleans stale controls and shows the canonical winner after losing the race", async () => {
    const editReply = vi.fn();
    const interaction = createInteraction({ editReply }, "plugin", "plain-plugin-id");
    const resolution = createApprovalResolution({
      id: "plain-plugin-id",
      applied: false,
      status: "denied",
      decision: "deny",
    });
    resolveApprovalOverGatewayMock.mockResolvedValueOnce(resolution);
    const button = createExecApprovalButton(
      createDiscordExecApprovalButtonContext({
        cfg: buildConfig({ enabled: true, approvers: ["123"] }),
        accountId: "default",
        config: { enabled: true, approvers: ["123"] },
      }),
    );

    await button.run(interaction, {
      kind: "plugin",
      id: "plain-plugin-id",
      action: "allow-once",
    });

    expect(resolveApprovalOverGatewayMock).toHaveBeenCalledWith(
      expect.objectContaining({
        approvalId: "plain-plugin-id",
        approvalKind: "plugin",
        decision: "allow-once",
      }),
    );
    expect(interaction["editReply"]).toHaveBeenCalledTimes(1);
    const terminalPayload = editReply.mock.calls[0]?.[0];
    expect(JSON.stringify(terminalPayload)).toContain("Approval already resolved");
    expect(JSON.stringify(terminalPayload)).toContain("Recorded result: **Denied**");
    expect(JSON.stringify(terminalPayload)).not.toContain("execapproval");
    expect(interaction["followUp"]).toHaveBeenCalledWith({
      content: "This approval was already resolved: Denied.",
      ephemeral: true,
    });
  });

  it.each(["Applied", "Not applied"])(
    "preserves the native %s card when its controls are already gone",
    async (outcome) => {
      const currentMessage = { components: [{ type: 10, content: outcome }] };
      const fetchReply = vi.fn(async () => currentMessage);
      const editReply = vi.fn();
      const followUp = vi.fn();
      const interaction = createInteraction({ fetchReply, editReply, followUp });
      const button = createExecApprovalButton({
        getApprovers: () => ["123"],
        resolveApproval: async () => ({ ok: true, resolution: createApprovalResolution() }),
      });

      await button.run(interaction, { kind: "system-agent", id: "abc", action: "allow-once" });

      expect(fetchReply).toHaveBeenCalledOnce();
      expect(editReply).not.toHaveBeenCalled();
      expect(followUp).toHaveBeenCalledWith({
        content: "Approval resolved: Allowed once.",
        ephemeral: true,
      });
    },
  );

  it("preserves the card when its current controls cannot be read", async () => {
    const editReply = vi.fn();
    const followUp = vi.fn();
    const interaction = createInteraction({
      editReply,
      followUp,
      fetchReply: vi.fn(async () => {
        throw new Error("message lookup failed");
      }),
    });
    const button = createExecApprovalButton({
      getApprovers: () => ["123"],
      resolveApproval: async () => ({ ok: true, resolution: createApprovalResolution() }),
    });

    await button.run(interaction, { kind: "system-agent", id: "abc", action: "allow-once" });

    expect(editReply).not.toHaveBeenCalled();
    expect(followUp).toHaveBeenCalledWith({
      content: "Approval resolved: Allowed once.",
      ephemeral: true,
    });
  });

  it("does not replace another approval's controls on the same message", async () => {
    const editReply = vi.fn();
    const followUp = vi.fn();
    const interaction = createInteraction({ editReply, followUp }, "system-agent", "replacement");
    const button = createExecApprovalButton({
      getApprovers: () => ["123"],
      resolveApproval: async () => ({ ok: true, resolution: createApprovalResolution() }),
    });

    await button.run(interaction, { kind: "system-agent", id: "abc", action: "allow-once" });

    expect(editReply).not.toHaveBeenCalled();
    expect(followUp).toHaveBeenCalledOnce();
  });

  it("shows a follow-up when gateway resolution fails", async () => {
    const interaction = createInteraction();
    const button = createExecApprovalButton({
      getApprovers: () => ["123"],
      resolveApproval: async () => ({ ok: false, reason: "error" }),
    });

    await button.run(interaction, { kind: "plugin", id: "abc", action: "deny" });

    expect(interaction["followUp"]).toHaveBeenCalledWith({
      content:
        "Failed to submit approval decision for **Denied**. The request may have expired or already been resolved.",
      ephemeral: true,
    });
  });

  it("claims no cause when the Gateway does not resolve the clicked approval", async () => {
    const interaction = createInteraction();
    const button = createExecApprovalButton({
      getApprovers: () => ["123"],
      resolveApproval: async () => ({ ok: false, reason: "not-found" }),
    });

    await button.run(interaction, { kind: "exec", id: "abc", action: "allow-once" });

    expect(interaction["acknowledge"]).toHaveBeenCalled();
    expect(interaction["followUp"]).toHaveBeenCalledWith({
      content:
        "OpenClaw couldn't apply this decision. Open the Control UI to see pending approvals.",
      ephemeral: true,
    });
  });

  it.each(["exec", "plugin", "system-agent"] as const)(
    "routes %s button resolutions through the canonical gateway method",
    async (approvalKind) => {
      const cfg = buildConfig({ enabled: true, approvers: ["123"] });
      const resolution = createApprovalResolution();
      resolveApprovalOverGatewayMock.mockResolvedValue(resolution);
      const ctx = createDiscordExecApprovalButtonContext({
        cfg,
        accountId: "default",
        config: { enabled: true, approvers: ["123"] },
      });

      expect(ctx.getApprovers()).toEqual(["123"]);
      await expect(ctx.resolveApproval("abc", approvalKind, "allow-once", "123")).resolves.toEqual({
        ok: true,
        resolution,
      });
      expect(resolveApprovalOverGatewayMock).toHaveBeenCalledWith({
        cfg,
        approvalId: "abc",
        approvalKind,
        decision: "allow-once",
        channel: "discord",
        accountId: "default",
        senderId: "123",
      });
    },
  );

  it("classifies structured approval-not-found gateway errors as stale clicks", async () => {
    const err = Object.assign(new Error("unknown or expired approval id"), {
      gatewayCode: "INVALID_REQUEST",
      details: { reason: "APPROVAL_NOT_FOUND" },
    });
    resolveApprovalOverGatewayMock.mockRejectedValue(err);
    const ctx = createDiscordExecApprovalButtonContext({
      cfg: buildConfig({ enabled: true, approvers: ["123"] }),
      accountId: "default",
      config: { enabled: true, approvers: ["123"] },
    });

    await expect(ctx.resolveApproval("abc", "plugin", "allow-once", "123")).resolves.toEqual({
      ok: false,
      reason: "not-found",
    });
  });

  it("keeps message-only approval-not-found errors visible", async () => {
    resolveApprovalOverGatewayMock.mockRejectedValue(new Error("unknown or expired approval id"));
    const ctx = createDiscordExecApprovalButtonContext({
      cfg: buildConfig({ enabled: true, approvers: ["123"] }),
      accountId: "default",
      config: { enabled: true, approvers: ["123"] },
    });

    await expect(ctx.resolveApproval("abc", "exec", "allow-once", "123")).resolves.toEqual({
      ok: false,
      reason: "error",
    });
  });
});
