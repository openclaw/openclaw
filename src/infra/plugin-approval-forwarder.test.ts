import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChannelPlugin } from "../channels/plugins/types.public.js";
import type { OpenClawConfig } from "../config/config.js";
import { setActivePluginRegistry } from "../plugins/runtime.js";
import { createChannelTestPluginBase, createTestRegistry } from "../test-utils/channel-plugins.js";
import {
  createForwarder,
  flushPendingDelivery,
  stopForwarderFixtures,
} from "./exec-approval-forwarder.test-support.js";
import { buildPluginApprovalResolvedReplyPayload } from "../plugin-sdk/approval-renderers.js";
import type { PluginApprovalRequest, PluginApprovalResolved } from "./plugin-approvals.js";

afterEach(async () => {
  await stopForwarderFixtures();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const emptyRegistry = createTestRegistry([]);
type SlackAdapterPlugin = Pick<ChannelPlugin, "id" | "meta" | "capabilities" | "config"> &
  Partial<Pick<ChannelPlugin, "approvalCapability" | "outbound">>;

const PLUGIN_TARGETS_CFG = {
  approvals: {
    plugin: {
      enabled: true,
      mode: "targets",
      targets: [{ channel: "slack", to: "U123" }],
    },
  },
} as OpenClawConfig;

const PLUGIN_DISABLED_CFG = {
  approvals: {
    plugin: {
      enabled: false,
    },
  },
} as OpenClawConfig;

const allowOnceButton = {
  label: "Allow Once",
  action: {
    type: "approval",
    approvalId: "plugin-req-1",
    approvalKind: "plugin",
    decision: "allow-once",
  },
  style: "success",
};
const denyButton = {
  label: "Deny",
  action: {
    type: "approval",
    approvalId: "plugin-req-1",
    approvalKind: "plugin",
    decision: "deny",
  },
  style: "danger",
};

function makePluginRequest(overrides?: Partial<PluginApprovalRequest>): PluginApprovalRequest {
  return {
    id: "plugin-req-1",
    request: {
      pluginId: "sage",
      title: "Sensitive tool call",
      description: "The agent wants to call a sensitive tool",
      severity: "warning",
      toolName: "bash",
      agentId: "main",
      sessionKey: "agent:main:main",
    },
    createdAtMs: 1000,
    expiresAtMs: 6000,
    ...overrides,
  };
}

type DeliveryArgs = {
  payloads?: Array<{ text?: string; presentation?: unknown; interactive?: unknown }>;
};

function deliveryArgs(deliver: ReturnType<typeof vi.fn>): DeliveryArgs | undefined {
  return deliver.mock.calls[0]?.at(0) as DeliveryArgs | undefined;
}

function firstDeliveredPayload(deliver: ReturnType<typeof vi.fn>) {
  return deliveryArgs(deliver)?.payloads?.at(0);
}

function registerSlackAdapterPlugin(plugin: SlackAdapterPlugin): void {
  const registry = createTestRegistry([{ pluginId: "slack", plugin, source: "test" }]);
  setActivePluginRegistry(registry);
}

function createSlackAdapterPlugin(overrides: Partial<SlackAdapterPlugin>): SlackAdapterPlugin {
  return {
    ...createChannelTestPluginBase({ id: "slack" as ChannelPlugin["id"] }),
    ...overrides,
  };
}

async function registerPendingApproval(
  forwarder: ReturnType<typeof createForwarder>["forwarder"],
  deliver: ReturnType<typeof vi.fn>,
): Promise<void> {
  await forwarder.handlePluginApprovalRequested!(makePluginRequest());
  await flushPendingDelivery();
  expect(deliver).toHaveBeenCalled();
  deliver.mockClear();
}

function makePluginResolved(): PluginApprovalResolved {
  return {
    id: "plugin-req-1",
    decision: "allow-once",
    resolvedBy: "telegram:user123",
    ts: 2000,
  };
}

describe("plugin approval forwarding", () => {
  beforeEach(() => {
    setActivePluginRegistry(emptyRegistry);
  });

  describe("handlePluginApprovalRequested", () => {
    it("returns false when forwarding is disabled", async () => {
      const { forwarder } = createForwarder({ cfg: PLUGIN_DISABLED_CFG });
      const result = await forwarder.handlePluginApprovalRequested!(makePluginRequest());
      await flushPendingDelivery();
      expect(result).toBe(false);
    });

    it.each([
      {
        name: "does not forward webchat-originated approvals to stale session channels",
        turnSourceChannel: "webchat",
        expectedSourceChannel: "webchat",
        forwarded: false,
        deliveryCount: 0,
      },
      {
        name: "does not forward tui-originated approvals to stale session channels",
        turnSourceChannel: "tui",
        expectedSourceChannel: "tui",
        forwarded: false,
        deliveryCount: 0,
      },
      {
        name: "preserves session fallback for non-deliverable background sources",
        turnSourceChannel: "heartbeat",
        expectedSourceChannel: null,
        forwarded: true,
        deliveryCount: 1,
      },
    ])("$name", async ({ turnSourceChannel, expectedSourceChannel, forwarded, deliveryCount }) => {
      const resolveSessionTarget = vi.fn(async ({ request }) =>
        request.request.turnSourceChannel
          ? null
          : { channel: "telegram" as const, to: "123", accountId: "default" },
      );
      const cfg = {
        approvals: { plugin: { enabled: true, mode: "session" } },
      } as OpenClawConfig;
      const { deliver, forwarder } = createForwarder({ cfg, resolveSessionTarget });

      await expect(
        forwarder.handlePluginApprovalRequested!(
          makePluginRequest({
            request: {
              ...makePluginRequest().request,
              turnSourceChannel,
            },
          }),
        ),
      ).resolves.toBe(forwarded);
      await flushPendingDelivery();
      expect(resolveSessionTarget).toHaveBeenCalledWith(
        expect.objectContaining({
          request: expect.objectContaining({
            request: expect.objectContaining({ turnSourceChannel: expectedSourceChannel }),
          }),
        }),
      );
      expect(deliver).toHaveBeenCalledTimes(deliveryCount);
    });

    it("forwards to configured targets", async () => {
      const { deliver, forwarder } = createForwarder({ cfg: PLUGIN_TARGETS_CFG });
      const result = await forwarder.handlePluginApprovalRequested!(makePluginRequest());
      expect(result).toBe(true);
      await flushPendingDelivery();
      expect(deliver).toHaveBeenCalled();
      const payload = firstDeliveredPayload(deliver);
      const text = payload?.text ?? "";
      expect(text).toContain("Plugin approval required");
      expect(text).toContain("Sensitive tool call");
      expect(text).toContain("plugin-req-1");
      expect(text).toContain("/approve");
      expect(payload?.presentation).toEqual({
        blocks: [
          {
            type: "buttons",
            buttons: [
              allowOnceButton,
              {
                label: "Allow Always",
                action: {
                  type: "approval",
                  approvalId: "plugin-req-1",
                  approvalKind: "plugin",
                  decision: "allow-always",
                },
                style: "primary",
              },
              denyButton,
            ],
          },
        ],
      });
      expect(payload?.interactive).toBeUndefined();
    });

    it("does not forward reviewer cards through an older channel capability", async () => {
      registerSlackAdapterPlugin(
        createSlackAdapterPlugin({
          approvalCapability: { authorizeActorAction: () => ({ authorized: true }) },
        }),
      );
      const cfg = {
        approvals: {
          plugin: {
            enabled: true,
            mode: "targets",
            targets: [{ channel: "slack", to: "U123" }],
            slack: { approvers: ["team:T11111111:user:U11111111"] },
          },
        },
      } as OpenClawConfig;
      const { deliver, forwarder } = createForwarder({ cfg });

      await expect(forwarder.handlePluginApprovalRequested!(makePluginRequest())).resolves.toBe(
        false,
      );
      await flushPendingDelivery();
      expect(deliver).not.toHaveBeenCalled();
    });

    it("renders only request-scoped plugin approval decisions", async () => {
      const { deliver, forwarder } = createForwarder({ cfg: PLUGIN_TARGETS_CFG });
      const result = await forwarder.handlePluginApprovalRequested!(
        makePluginRequest({
          request: {
            ...makePluginRequest().request,
            allowedDecisions: ["allow-once", "deny"],
          },
        }),
      );
      expect(result).toBe(true);
      await flushPendingDelivery();
      const payload = firstDeliveredPayload(deliver);
      expect(payload?.text).toContain("Reply with: /approve plugin-req-1 allow-once|deny");
      expect(payload?.text).not.toContain("allow-always");
      expect(payload?.presentation).toEqual({
        blocks: [
          {
            type: "buttons",
            buttons: [allowOnceButton, denyButton],
          },
        ],
      });
      expect(payload?.interactive).toBeUndefined();
    });

    it("includes severity icon for critical", async () => {
      const { deliver, forwarder } = createForwarder({ cfg: PLUGIN_TARGETS_CFG });
      const request = makePluginRequest();
      request.request.severity = "critical";
      await forwarder.handlePluginApprovalRequested!(request);
      await flushPendingDelivery();
      expect(deliver).toHaveBeenCalled();
      const text = firstDeliveredPayload(deliver)?.text ?? "";
      expect(text).toMatch(/🚨/);
    });

    it("returns false when exec enabled but plugin disabled", async () => {
      const cfg = {
        approvals: {
          exec: { enabled: true, mode: "targets", targets: [{ channel: "slack", to: "U123" }] },
          plugin: { enabled: false },
        },
      } as OpenClawConfig;
      const { forwarder } = createForwarder({ cfg });
      const result = await forwarder.handlePluginApprovalRequested!(makePluginRequest());
      await flushPendingDelivery();
      expect(result).toBe(false);
    });

    it("forwards when plugin enabled but exec disabled", async () => {
      const cfg = {
        approvals: {
          exec: { enabled: false },
          plugin: {
            enabled: true,
            mode: "targets",
            targets: [{ channel: "slack", to: "U123" }],
          },
        },
      } as OpenClawConfig;
      const deliver = vi.fn().mockResolvedValue([]);
      const { forwarder } = createForwarder({ cfg, deliver });
      const result = await forwarder.handlePluginApprovalRequested!(makePluginRequest());
      expect(result).toBe(true);
      await flushPendingDelivery();
      expect(deliver).toHaveBeenCalled();
    });

    it("returns false when no approvals config at all", async () => {
      const cfg = {} as OpenClawConfig;
      const { forwarder } = createForwarder({ cfg });
      const result = await forwarder.handlePluginApprovalRequested!(makePluginRequest());
      await flushPendingDelivery();
      expect(result).toBe(false);
    });
  });

  describe("channel adapter hooks", () => {
    it("uses buildPluginPendingPayload from channel adapter when available", async () => {
      const mockPayload = { text: "custom adapter payload" };
      registerSlackAdapterPlugin(
        createSlackAdapterPlugin({
          approvalCapability: {
            render: {
              plugin: {
                buildPendingPayload: vi.fn().mockReturnValue(mockPayload),
              },
            },
          },
        }),
      );

      const { deliver, forwarder } = createForwarder({ cfg: PLUGIN_TARGETS_CFG });
      await forwarder.handlePluginApprovalRequested!(makePluginRequest());
      await flushPendingDelivery();
      expect(deliver).toHaveBeenCalled();
      expect(firstDeliveredPayload(deliver)?.text).toBe("custom adapter payload");
    });

    it("calls outbound beforeDeliverPayload before plugin approval delivery", async () => {
      const beforeDeliverPayload = vi.fn();
      registerSlackAdapterPlugin(
        createSlackAdapterPlugin({
          outbound: {
            deliveryMode: "direct",
            beforeDeliverPayload,
          },
        }),
      );

      const { deliver, forwarder } = createForwarder({ cfg: PLUGIN_TARGETS_CFG });
      await forwarder.handlePluginApprovalRequested!(makePluginRequest());
      await flushPendingDelivery();
      expect(deliver).toHaveBeenCalled();
      expect(beforeDeliverPayload).toHaveBeenCalled();
    });

    it("uses buildPluginResolvedPayload from channel adapter for resolved messages", async () => {
      const mockPayload = { text: "custom resolved payload" };
      registerSlackAdapterPlugin(
        createSlackAdapterPlugin({
          approvalCapability: {
            render: {
              plugin: {
                buildResolvedPayload: vi.fn().mockReturnValue(mockPayload),
              },
            },
          },
        }),
      );

      const { deliver, forwarder } = createForwarder({ cfg: PLUGIN_TARGETS_CFG });

      await registerPendingApproval(forwarder, deliver);

      await forwarder.handlePluginApprovalResolved!(makePluginResolved());
      await flushPendingDelivery();
      expect(deliver).toHaveBeenCalled();
      expect(firstDeliveredPayload(deliver)?.text).toBe("custom resolved payload");
    });

    it("uses buildPluginResolvedPayload from channel adapter for expired messages", async () => {
      const mockPayload = { text: "custom expired plugin payload" };
      const buildResolvedPayload = vi.fn().mockReturnValue(mockPayload);
      registerSlackAdapterPlugin(
        createSlackAdapterPlugin({
          approvalCapability: {
            render: {
              plugin: {
                buildResolvedPayload,
              },
            },
          },
        }),
      );

      const { deliver, forwarder } = createForwarder({ cfg: PLUGIN_TARGETS_CFG });

      await registerPendingApproval(forwarder, deliver);

      await forwarder.handlePluginApprovalResolved!({
        ...makePluginResolved(),
        decision: "deny",
        terminalStatus: "expired",
      });
      await flushPendingDelivery();
      expect(buildResolvedPayload).toHaveBeenCalledTimes(1);
      expect(buildResolvedPayload).toHaveBeenCalledWith(
        expect.objectContaining({
          resolved: expect.objectContaining({ id: "plugin-req-1", terminalStatus: "expired" }),
        }),
      );
      expect(deliver).toHaveBeenCalled();
      expect(firstDeliveredPayload(deliver)?.text).toBe("custom expired plugin payload");
    });

    it("uses shared expiry text when a channel renderer delegates to buildPluginApprovalResolvedReplyPayload", async () => {
      const buildResolvedPayload = vi.fn((params: { resolved: PluginApprovalResolved }) =>
        buildPluginApprovalResolvedReplyPayload({ resolved: params.resolved }),
      );
      registerSlackAdapterPlugin(
        createSlackAdapterPlugin({
          approvalCapability: {
            render: {
              plugin: {
                buildResolvedPayload,
              },
            },
          },
        }),
      );

      const { deliver, forwarder } = createForwarder({ cfg: PLUGIN_TARGETS_CFG });

      await registerPendingApproval(forwarder, deliver);

      await forwarder.handlePluginApprovalResolved!({
        ...makePluginResolved(),
        decision: "deny",
        terminalStatus: "expired",
      });
      await flushPendingDelivery();

      expect(buildResolvedPayload).toHaveBeenCalledTimes(1);
      expect(deliver).toHaveBeenCalledTimes(1);
      const text = firstDeliveredPayload(deliver)?.text ?? "";
      expect(text).toContain("Plugin approval expired. ID: plugin-req-1");
      expect(text).not.toMatch(/denied/i);
    });
  });

  describe("handlePluginApprovalResolved", () => {
    it("delivers resolved message to targets", async () => {
      const { deliver, forwarder } = createForwarder({ cfg: PLUGIN_TARGETS_CFG });

      await registerPendingApproval(forwarder, deliver);

      await forwarder.handlePluginApprovalResolved!(makePluginResolved());
      await flushPendingDelivery();
      expect(deliver).toHaveBeenCalled();
      const text = firstDeliveredPayload(deliver)?.text ?? "";
      expect(text).toContain("Plugin approval");
      expect(text).toContain("allowed once");
    });

    it("reconstructs targets from resolved request snapshot when pending cache is missing", async () => {
      const { deliver, forwarder } = createForwarder({ cfg: PLUGIN_TARGETS_CFG });

      await forwarder.handlePluginApprovalResolved!({
        id: "plugin-req-late",
        decision: "deny",
        resolvedBy: "telegram:user123",
        ts: 2_000,
        request: makePluginRequest().request,
      });

      expect(deliver).toHaveBeenCalled();
      const text = firstDeliveredPayload(deliver)?.text ?? "";
      expect(text).toContain("Plugin approval");
      expect(text).toContain("denied");
    });
  });

  describe("stop", () => {
    it("clears pending plugin approvals", async () => {
      const { deliver, forwarder } = createForwarder({ cfg: PLUGIN_TARGETS_CFG });
      await forwarder.handlePluginApprovalRequested!(makePluginRequest());
      await flushPendingDelivery();
      expect(deliver).toHaveBeenCalled();
      await forwarder.stop();
      deliver.mockClear();
      await forwarder.handlePluginApprovalResolved!({
        id: "plugin-req-1",
        decision: "deny",
        ts: 2000,
      });
      expect(deliver).not.toHaveBeenCalled();
    });
  });
});
