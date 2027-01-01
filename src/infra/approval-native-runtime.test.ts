import { text } from "node:stream/consumers";
import { withServer } from "openclaw/plugin-sdk/test-env";
import { createRequireRecord } from "openclaw/plugin-sdk/test-fixtures";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ChannelApprovalNativeAdapter } from "../channels/plugins/types.adapters.js";
import type { ChannelPlugin } from "../channels/plugins/types.plugin.js";
import type { ExecApprovalResolved } from "./exec-approvals.js";
import { loadBundledPluginFacade } from "../test-utils/bundled-plugin-public-surface.js";
import { createChannelApprovalHandlerFromCapability } from "./approval-handler-runtime.js";
import {
  createExecRequest,
  createSystemAgentChangeRequest,
} from "./approval-handler.test-helpers.js";
import { createChannelNativeApprovalRuntime as createChannelNativeApprovalRuntimeRaw } from "./approval-native-runtime.js";

const hoisted = vi.hoisted(() => ({
  callGatewayLeastPrivilege: vi.fn(async () => ({ ok: true })),
  createOperatorApprovalsGatewayClient: vi.fn(
    async (params: { onHelloOk?: (hello: unknown) => void }) => {
      queueMicrotask(() => params.onHelloOk?.({ type: "hello-ok" }));
      return {
        request: vi.fn(async () => ({ ok: true })),
        stop: vi.fn(),
      };
    },
  ),
  startGatewayClientWhenEventLoopReady: vi.fn(async () => ({
    ready: true,
    aborted: false,
  })),
}));

vi.mock("../gateway/call.js", () => ({
  callGatewayLeastPrivilege: hoisted.callGatewayLeastPrivilege,
}));

vi.mock("../gateway/operator-approvals-client.js", () => ({
  createOperatorApprovalsGatewayClient: hoisted.createOperatorApprovalsGatewayClient,
}));

vi.mock("../../packages/gateway-client/src/readiness.js", () => ({
  startGatewayClientWhenEventLoopReady: hoisted.startGatewayClientWhenEventLoopReady,
}));

const execRequest = createExecRequest("approval-1", "uname -a", 0, 120_000);

const approvalRuntimes: Array<ReturnType<typeof createChannelNativeApprovalRuntimeRaw>> = [];

function createChannelNativeApprovalRuntime(
  params: Omit<
    Parameters<typeof createChannelNativeApprovalRuntimeRaw>[0],
    "clientDisplayName" | "isConfigured"
  >,
) {
  const runtime = createChannelNativeApprovalRuntimeRaw({
    ...params,
    clientDisplayName: "Test",
    isConfigured: () => true,
  });
  approvalRuntimes.push(runtime);
  return runtime;
}

afterEach(async () => {
  await Promise.all(approvalRuntimes.splice(0).map((runtime) => runtime.stop()));
  hoisted.callGatewayLeastPrivilege.mockClear();
  hoisted.createOperatorApprovalsGatewayClient.mockClear();
  hoisted.startGatewayClientWhenEventLoopReady.mockClear();
  vi.useRealTimers();
});

const requireRecord = createRequireRecord("record", "expected-non-array-record");

function mockCallArg(mock: ReturnType<typeof vi.fn>): Record<string, unknown> {
  const arg = mock.mock.calls[0]?.[0];
  return requireRecord(arg);
}

describe("createChannelNativeApprovalRuntime", () => {
  it("does not repeat a Slack approval or send a fallback after the card response is lost", async () => {
    const options = { retryConfig: { retries: 1, minTimeout: 1 } };
    const { slackPlugin, createSlackWebClient } = await loadBundledPluginFacade<{
      slackPlugin: ChannelPlugin;
      createSlackWebClient: (token: string, config: typeof options) => unknown;
    }>({ pluginId: "slack", artifactBasename: "api" });
    const requests: Promise<string>[] = [];
    await withServer(
      (req) => {
        requests.push(text(req));
        req.once("end", () => req.socket.destroy());
      },
      async (url) => {
        vi.stubEnv("SLACK_API_URL", url + "/api/");
        const client = createSlackWebClient("xoxb-test", options);
        const handler = await createChannelApprovalHandlerFromCapability({
          label: "test/slack",
          clientDisplayName: "Test",
          channel: "slack",
          channelLabel: "Slack",
          accountId: "default",
          capability: slackPlugin.approvalCapability,
          cfg: {
            channels: {
              slack: {
                botToken: "xoxb-test",
                appToken: "xapp-test",
                execApprovals: { enabled: true, approvers: ["U123OWNER"], target: "channel" },
              },
            },
          },
          context: { app: { client }, workspaceTeamId: "TWORKSPACE" },
        });
        expect.assert(handler);
        try {
          await handler.start();
          await handler.handleRequested({
            ...execRequest,
            expiresAtMs: Date.now() + 60_000,
            request: {
              ...execRequest.request,
              turnSourceChannel: "slack",
              turnSourceTo: "channel:C123",
              turnSourceAccountId: "default",
            },
          });
          const forms = (await Promise.all(requests)).map((raw) => new URLSearchParams(raw));
          expect(forms.map((form) => form.has("blocks") && form.get("channel"))).toEqual(["C123"]);
          expect(hoisted.callGatewayLeastPrivilege).not.toHaveBeenCalled();
        } finally {
          await handler.stop();
          vi.unstubAllEnvs();
        }
      },
    );
  });

  it("dedupes converged prepared targets", async () => {
    vi.useFakeTimers();
    const adapter: ChannelApprovalNativeAdapter = {
      describeDeliveryCapabilities: () => ({
        enabled: true,
        preferredSurface: "approver-dm",
        supportsOriginSurface: true,
        supportsApproverDmSurface: true,
        notifyOriginWhenDmOnly: true,
      }),
      resolveOriginTarget: async () => ({ to: "origin-room" }),
      resolveApproverDmTargets: async () => [{ to: "approver-1" }, { to: "approver-2" }],
    };
    const prepareTarget = vi
      .fn()
      .mockImplementation(
        async ({ plannedTarget }: { plannedTarget: { target: { to: string } } }) =>
          plannedTarget.target.to === "approver-1"
            ? {
                dedupeKey: "shared-dm",
                target: { channelId: "shared-dm", recipientId: "approver-1" },
              }
            : {
                dedupeKey: "shared-dm",
                target: { channelId: "shared-dm", recipientId: "approver-2" },
              },
      );
    const deliverTarget = vi
      .fn()
      .mockImplementation(
        async ({ preparedTarget }: { preparedTarget: { channelId: string } }) => ({
          channelId: preparedTarget.channelId,
        }),
      );
    const onDuplicateSkipped = vi.fn();
    const finalizeResolved = vi.fn(async () => undefined);

    const runtime = createChannelNativeApprovalRuntime({
      label: "test/native-runtime-dedupe",
      cfg: {} as never,
      nowMs: () => 0,
      nativeAdapter: adapter,
      shouldHandle: () => true,
      buildPendingContent: () => "pending exec",
      prepareTarget,
      deliverTarget,
      onDuplicateSkipped,
      finalizeResolved,
    });
    await runtime.handleRequested(execRequest);
    await runtime.handleResolved({ id: execRequest.id, decision: "allow-once", ts: 1 });

    expect(prepareTarget).toHaveBeenCalledTimes(2);
    expect(deliverTarget).toHaveBeenCalledTimes(1);
    expect(onDuplicateSkipped).toHaveBeenCalledTimes(1);
    expect(finalizeResolved).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ entries: [{ channelId: "shared-dm" }] }),
    );
  });

  it("continues after per-target delivery failures", async () => {
    vi.useFakeTimers();
    const adapter: ChannelApprovalNativeAdapter = {
      describeDeliveryCapabilities: () => ({
        enabled: true,
        preferredSurface: "approver-dm",
        supportsOriginSurface: false,
        supportsApproverDmSurface: true,
      }),
      resolveApproverDmTargets: async () => [{ to: "approver-1" }, { to: "approver-2" }],
    };
    const onDeliveryError = vi.fn();
    const finalizeResolved = vi.fn(async () => undefined);
    const deliverTarget = vi
      .fn()
      .mockImplementation(async ({ preparedTarget }: { preparedTarget: { channelId: string } }) => {
        if (preparedTarget.channelId === "approver-1") {
          throw new Error("boom");
        }
        return { channelId: preparedTarget.channelId };
      });

    const runtime = createChannelNativeApprovalRuntime({
      label: "test/native-runtime-delivery-failure",
      cfg: {} as never,
      nowMs: () => 0,
      nativeAdapter: adapter,
      shouldHandle: () => true,
      buildPendingContent: () => "pending exec",
      prepareTarget: ({ plannedTarget }) => ({
        dedupeKey: plannedTarget.target.to,
        target: { channelId: plannedTarget.target.to },
      }),
      deliverTarget,
      onDeliveryError,
      finalizeResolved,
    });
    await runtime.handleRequested(execRequest);
    await runtime.handleResolved({ id: execRequest.id, decision: "allow-once", ts: 1 });

    expect(onDeliveryError).toHaveBeenCalledTimes(1);
    expect(finalizeResolved).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ entries: [{ channelId: "approver-2" }] }),
    );
  });

  it("selects and expires system-agent approval targets through the native lifecycle", async () => {
    const deliverTarget = vi.fn().mockResolvedValue({ chatId: "123", messageId: "m1" });
    const finalizeExpired = vi.fn().mockResolvedValue(undefined);
    const runtime = createChannelNativeApprovalRuntime({
      label: "test/system-agent-native-runtime",
      channel: "telegram",
      channelLabel: "Telegram",
      cfg: {} as never,
      accountId: "default",
      eventKinds: ["system-agent"],
      nativeAdapter: {
        describeDeliveryCapabilities: () => ({
          enabled: true,
          preferredSurface: "origin",
          supportsOriginSurface: true,
          supportsApproverDmSurface: false,
        }),
        resolveOriginTarget: () => ({ to: "123" }),
      },
      shouldHandle: vi.fn().mockReturnValue(true),
      buildPendingContent: vi.fn().mockResolvedValue({ text: "pending" }),
      prepareTarget: ({ plannedTarget }) => ({
        dedupeKey: plannedTarget.target.to,
        target: { chatId: plannedTarget.target.to },
      }),
      deliverTarget,
      finalizeResolved: vi.fn().mockResolvedValue(undefined),
      finalizeExpired,
    });

    await runtime.handleRequested({
      id: "system-agent:native-1",
      request: createSystemAgentChangeRequest("delegation-1"),
      createdAtMs: 0,
      expiresAtMs: 2_000,
    });

    expect(deliverTarget).toHaveBeenCalledWith(
      expect.objectContaining({ approvalKind: "system-agent" }),
    );
    await runtime.handleExpired("system-agent:native-1");
    expect(finalizeExpired).toHaveBeenCalledOnce();
  });

  it("passes the resolved approval kind and pending content through native delivery hooks", async () => {
    const describeDeliveryCapabilities = vi.fn().mockReturnValue({
      enabled: true,
      preferredSurface: "approver-dm",
      supportsOriginSurface: false,
      supportsApproverDmSurface: true,
    });
    const resolveApproverDmTargets = vi
      .fn()
      .mockImplementation(({ approvalKind, accountId }) => [
        { to: `${approvalKind}:${accountId}` },
      ]);
    const buildPendingContent = vi.fn().mockResolvedValue("pending plugin");
    const prepareTarget = vi.fn().mockReturnValue({
      dedupeKey: "dm:plugin:secondary",
      target: { chatId: "plugin:secondary" },
    });
    const deliverTarget = vi
      .fn()
      .mockResolvedValue({ chatId: "plugin:secondary", messageId: "m1" });
    const finalizeResolved = vi.fn().mockResolvedValue(undefined);
    const runtime = createChannelNativeApprovalRuntime({
      label: "test/native-runtime",
      channel: "telegram",
      channelLabel: "Telegram",
      cfg: {} as never,
      accountId: "secondary",
      eventKinds: ["exec", "plugin"] as const,
      nativeAdapter: {
        describeDeliveryCapabilities,
        resolveApproverDmTargets,
      },
      shouldHandle: () => true,
      buildPendingContent,
      prepareTarget,
      deliverTarget,
      finalizeResolved,
    });

    await runtime.handleRequested({
      id: "opaque-request-1",
      request: {
        title: "Plugin approval",
        description: "Allow access",
      },
      createdAtMs: 0,
      expiresAtMs: 60_000,
    });
    await runtime.handleResolved({
      id: "opaque-request-1",
      decision: "allow-once",
      ts: 1,
    });

    const pendingCall = mockCallArg(buildPendingContent);
    expect(requireRecord(pendingCall.request).id).toBe("opaque-request-1");
    expect(pendingCall.approvalKind).toBe("plugin");
    expect(typeof pendingCall.nowMs).toBe("number");

    const prepareCall = mockCallArg(prepareTarget);
    expect(prepareCall.plannedTarget).toEqual({
      surface: "approver-dm",
      target: { to: "plugin:secondary" },
      reason: "preferred",
    });
    expect(requireRecord(prepareCall.request).id).toBe("opaque-request-1");
    expect(prepareCall.approvalKind).toBe("plugin");
    expect(prepareCall.pendingContent).toBe("pending plugin");

    const deliverCall = mockCallArg(deliverTarget);
    expect(deliverCall.plannedTarget).toEqual({
      surface: "approver-dm",
      target: { to: "plugin:secondary" },
      reason: "preferred",
    });
    expect(deliverCall.preparedTarget).toEqual({ chatId: "plugin:secondary" });
    expect(requireRecord(deliverCall.request).id).toBe("opaque-request-1");
    expect(deliverCall.approvalKind).toBe("plugin");
    expect(deliverCall.pendingContent).toBe("pending plugin");

    const capabilitiesCall = mockCallArg(describeDeliveryCapabilities);
    expect(capabilitiesCall.cfg).toEqual({});
    expect(capabilitiesCall.accountId).toBe("secondary");
    expect(capabilitiesCall.approvalKind).toBe("plugin");
    expect(requireRecord(capabilitiesCall.request).id).toBe("opaque-request-1");

    const dmTargetsCall = mockCallArg(resolveApproverDmTargets);
    expect(dmTargetsCall.cfg).toEqual({});
    expect(dmTargetsCall.accountId).toBe("secondary");
    expect(dmTargetsCall.approvalKind).toBe("plugin");
    expect(requireRecord(dmTargetsCall.request).id).toBe("opaque-request-1");

    const resolvedCall = mockCallArg(finalizeResolved);
    expect(requireRecord(resolvedCall.request).id).toBe("opaque-request-1");
    expect(requireRecord(resolvedCall.resolved)).toEqual({
      id: "opaque-request-1",
      decision: "allow-once",
      ts: 1,
    });
    expect(resolvedCall.entries).toEqual([{ chatId: "plugin:secondary", messageId: "m1" }]);
  });

  it("honors the deprecated approval kind compatibility override", async () => {
    const resolveApprovalKind = vi.fn().mockReturnValue("exec");
    const buildPendingContent = vi.fn().mockResolvedValue("pending");
    const runtime = createChannelNativeApprovalRuntime({
      label: "test/native-runtime-legacy-kind",
      cfg: {} as never,
      resolveApprovalKind,
      shouldHandle: () => true,
      buildPendingContent,
      prepareTarget: async () => null,
      deliverTarget: async () => null,
      finalizeResolved: async () => {},
    });

    const request = {
      id: "legacy-owned-id",
      request: {
        title: "Plugin approval",
        description: "Allow access",
      },
      createdAtMs: 0,
      expiresAtMs: 60_000,
    } as const;
    const normalizedRequest = { ...request, approvalKind: "plugin" as const };
    await runtime.handleRequested(request);

    expect(resolveApprovalKind).toHaveBeenCalledWith(normalizedRequest);
    expect(buildPendingContent).toHaveBeenCalledWith(
      expect.objectContaining({ request: normalizedRequest, approvalKind: "exec" }),
    );
  });

  it("sends route notices over least-privilege gateway calls", async () => {
    const runtime = createChannelNativeApprovalRuntime({
      label: "test/native-runtime-route-notice",
      channel: "slack",
      channelLabel: "Slack",
      cfg: { gateway: { auth: { token: "configured-token" } } } as never,
      accountId: "default",
      nativeAdapter: {
        describeDeliveryCapabilities: () => ({
          enabled: true,
          preferredSurface: "approver-dm",
          supportsOriginSurface: true,
          supportsApproverDmSurface: true,
          notifyOriginWhenDmOnly: true,
        }),
        resolveOriginTarget: async () => ({
          to: "channel:C123",
          threadId: "1712345678.123456",
        }),
        resolveApproverDmTargets: async () => [{ to: "user:owner" }],
      },
      shouldHandle: () => true,
      buildPendingContent: async () => "pending exec",
      prepareTarget: async ({ plannedTarget }) => ({
        dedupeKey: plannedTarget.target.to,
        target: { chatId: plannedTarget.target.to },
      }),
      deliverTarget: async () => ({ chatId: "user:owner", messageId: "m1" }),
      finalizeResolved: async () => {},
    });

    await runtime.start();
    try {
      await runtime.handleRequested({
        id: "approval-route-notice",
        request: {
          command: "echo hi",
          turnSourceChannel: "slack",
          turnSourceTo: "channel:C123",
          turnSourceAccountId: "default",
          turnSourceThreadId: "1712345678.123456",
        },
        createdAtMs: 0,
        expiresAtMs: Date.now() + 60_000,
      });
    } finally {
      await runtime.stop();
    }

    expect(hoisted.callGatewayLeastPrivilege).toHaveBeenCalledWith(
      expect.objectContaining({
        config: { gateway: { auth: { token: "configured-token" } } },
        method: "send",
        clientName: "gateway-client",
        mode: "backend",
        params: {
          channel: "slack",
          to: "channel:C123",
          accountId: "default",
          threadId: "1712345678.123456",
          message: "Approval required. I sent the approval request to Slack DMs, not this chat.",
          idempotencyKey: "approval-route-notice:approval-route-notice",
        },
      }),
    );
  });

  it("runs expiration through the shared runtime factory", async () => {
    vi.useFakeTimers();
    const finalizeExpired = vi.fn().mockResolvedValue(undefined);
    const runtime = createChannelNativeApprovalRuntime({
      label: "test/native-runtime-expiry",
      channel: "telegram",
      channelLabel: "Telegram",
      cfg: {} as never,
      nowMs: Date.now,
      nativeAdapter: {
        describeDeliveryCapabilities: () => ({
          enabled: true,
          preferredSurface: "approver-dm",
          supportsOriginSurface: false,
          supportsApproverDmSurface: true,
        }),
        resolveApproverDmTargets: async () => [{ to: "owner" }],
      },
      shouldHandle: () => true,
      buildPendingContent: async () => "pending exec",
      prepareTarget: async () => ({
        dedupeKey: "dm:owner",
        target: { chatId: "owner" },
      }),
      deliverTarget: async () => ({ chatId: "owner", messageId: "m1" }),
      finalizeResolved: async () => {},
      finalizeExpired,
    });

    await runtime.handleRequested({
      id: "req-1",
      request: {
        command: "echo hi",
      },
      createdAtMs: 0,
      expiresAtMs: Date.now() + 60_000,
    });

    await vi.advanceTimersByTimeAsync(60_000);

    const expiredCall = mockCallArg(finalizeExpired);
    expect(requireRecord(expiredCall.request).id).toBe("req-1");
    expect(expiredCall.entries).toEqual([{ chatId: "owner", messageId: "m1" }]);
    vi.useRealTimers();
  });

  it("falls back to finalizeResolved for a Gateway expiry when no expiry hook is supplied", async () => {
    const finalizeResolved = vi.fn().mockResolvedValue(undefined);
    const runtime = createChannelNativeApprovalRuntime({
      label: "test/native-runtime-gateway-expiry-fallback",
      channel: "telegram",
      channelLabel: "Telegram",
      cfg: {} as never,
      eventKinds: ["plugin"] as const,
      nativeAdapter: {
        describeDeliveryCapabilities: () => ({
          enabled: true,
          preferredSurface: "approver-dm",
          supportsOriginSurface: false,
          supportsApproverDmSurface: true,
        }),
        resolveApproverDmTargets: async () => [{ to: "owner" }],
      },
      shouldHandle: () => true,
      buildPendingContent: async () => "pending plugin",
      prepareTarget: async () => ({
        dedupeKey: "dm:owner",
        target: { chatId: "owner" },
      }),
      deliverTarget: async () => ({ chatId: "owner", messageId: "m1" }),
      finalizeResolved,
    });

    await runtime.handleRequested({
      id: "plugin-expired",
      request: {
        title: "Plugin approval",
        description: "Allow access",
      },
      createdAtMs: 0,
      expiresAtMs: 60_000,
    });

    await runtime.handleResolved({
      id: "plugin-expired",
      decision: "deny",
      resolvedBy: null,
      ts: 60_000,
      terminalStatus: "expired",
    });

    const resolvedCall = mockCallArg(finalizeResolved);
    expect(requireRecord(resolvedCall.request).id).toBe("plugin-expired");
    expect(requireRecord(resolvedCall.resolved)).toEqual({
      id: "plugin-expired",
      decision: "deny",
      resolvedBy: null,
      ts: 60_000,
      terminalStatus: "expired",
    });
    expect(resolvedCall.entries).toEqual([{ chatId: "owner", messageId: "m1" }]);
  });

  it("falls back to finalizeResolved for a local timer expiry when no expiry hook is supplied", async () => {
    vi.useFakeTimers();
    type ExecResolvedWithRequest = ExecApprovalResolved & {
      request: NonNullable<ExecApprovalResolved["request"]>;
    };
    const finalizeResolved = vi.fn(
      async ({ resolved }: { resolved: ExecResolvedWithRequest }) => {
        expect(resolved.request.command).toBe("echo hi");
      },
    );
    const runtime = createChannelNativeApprovalRuntime({
      label: "test/native-runtime-timer-expiry-fallback",
      channel: "telegram",
      channelLabel: "Telegram",
      cfg: {} as never,
      nowMs: Date.now,
      nativeAdapter: {
        describeDeliveryCapabilities: () => ({
          enabled: true,
          preferredSurface: "approver-dm",
          supportsOriginSurface: false,
          supportsApproverDmSurface: true,
        }),
        resolveApproverDmTargets: async () => [{ to: "owner" }],
      },
      shouldHandle: () => true,
      buildPendingContent: async () => "pending exec",
      prepareTarget: async () => ({
        dedupeKey: "dm:owner",
        target: { chatId: "owner" },
      }),
      deliverTarget: async () => ({ chatId: "owner", messageId: "m1" }),
      finalizeResolved,
    });

    await runtime.handleRequested({
      id: "timer-expired",
      request: {
        command: "echo hi",
      },
      createdAtMs: 0,
      expiresAtMs: Date.now() + 60_000,
    });

    await vi.advanceTimersByTimeAsync(60_000);

    const resolvedCall = mockCallArg(finalizeResolved);
    expect(requireRecord(resolvedCall.request).id).toBe("timer-expired");
    expect(requireRecord(resolvedCall.resolved)).toEqual({
      id: "timer-expired",
      decision: "deny",
      resolvedBy: null,
      ts: expect.any(Number),
      request: { command: "echo hi" },
      terminalStatus: "expired",
    });
    expect(resolvedCall.entries).toEqual([{ chatId: "owner", messageId: "m1" }]);
    expect(finalizeResolved).toHaveBeenCalledOnce();
    vi.useRealTimers();
  });
});
