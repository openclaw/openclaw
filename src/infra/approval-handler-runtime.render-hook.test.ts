import { afterEach, expect, it, vi } from "vitest";
import {
  initializeGlobalHookRunner,
  resetGlobalHookRunner,
} from "../plugins/hook-runner-global.js";
import type { PluginHookRegistration } from "../plugins/hook-types.js";
import { addTestHook } from "../plugins/hooks.test-fixtures.js";
import { createEmptyPluginRegistry } from "../plugins/registry-empty.js";
import { createChannelApprovalHandlerFromCapability as createHandler } from "./approval-handler-runtime.js";
import { createApprovalNativeRuntimeAdapterStubs } from "./approval-handler.test-helpers.js";

afterEach(() => resetGlobalHookRunner());

function installRenderHook(handler: PluginHookRegistration<"approval_render">["handler"]) {
  const registry = createEmptyPluginRegistry();
  addTestHook({ registry, pluginId: "pl-approvals", hookName: "approval_render", handler });
  initializeGlobalHookRunner(registry);
}

async function createRuntime() {
  const nativeRuntime = createApprovalNativeRuntimeAdapterStubs({
    buildResolvedResult: vi.fn().mockResolvedValue({ kind: "leave" }),
  });
  nativeRuntime.presentation.buildExpiredResult = vi.fn().mockResolvedValue({ kind: "leave" });
  const runtime = await createHandler({
    label: "test/approval-render",
    clientDisplayName: "Test Approval Handler",
    channel: "test",
    channelLabel: "Test",
    accountId: "acct-1",
    cfg: { channels: {} } as never,
    capability: {
      native: {
        describeDeliveryCapabilities: vi.fn().mockReturnValue({
          enabled: true,
          preferredSurface: "origin",
          supportsOriginSurface: true,
          supportsApproverDmSurface: false,
          notifyOriginWhenDmOnly: false,
        }),
        resolveOriginTarget: vi.fn().mockReturnValue({ to: "origin-chat" }),
      },
      nativeRuntime,
    },
  });
  if (!runtime) {
    throw new Error("Expected approval handler runtime");
  }
  return { runtime, presentation: nativeRuntime.presentation };
}

const request = (id: string) => ({
  id,
  createdAtMs: Date.now(),
  expiresAtMs: Date.now() + 60_000,
  request: { command: "echo hi", turnSourceChannel: "test", turnSourceTo: "origin-chat" },
});

it("renders pending and resolved native cards through approval_render", async () => {
  const handler = vi.fn(async (event: { phase: string }) =>
    event.phase === "pending"
      ? { text: "Zgoda na: echo hi", actionLabels: { deny: "Odmów" } }
      : { text: "Odrzucone" },
  );
  installRenderHook(handler);
  const { runtime, presentation } = await createRuntime();

  await runtime.handleRequested(request("exec:render-1"));
  const pendingView = vi.mocked(presentation.buildPendingPayload).mock.calls[0]?.[0].view;
  expect(pendingView?.renderedText).toBe("Zgoda na: echo hi");
  expect(pendingView?.actions.find((action) => action.decision === "deny")).toMatchObject({
    label: "Odmów",
    action: { type: "approval", approvalId: "exec:render-1", decision: "deny" },
  });
  expect(handler).toHaveBeenCalledWith(
    expect.objectContaining({ approvalId: "exec:render-1", phase: "pending", channel: "test" }),
    expect.objectContaining({ channelId: "test", accountId: "acct-1" }),
  );

  await runtime.handleResolved({ id: "exec:render-1", decision: "deny", ts: 1 } as never);
  const resolvedView = vi.mocked(presentation.buildResolvedResult).mock.calls[0]?.[0].view;
  expect(resolvedView?.renderedText).toBe("Odrzucone");
  await runtime.stop();
});

it("renders the expired native card through approval_render", async () => {
  installRenderHook(async (event) => (event.phase === "expired" ? { text: "Wygasło" } : undefined));
  const { runtime, presentation } = await createRuntime();
  await runtime.handleRequested(request("exec:render-2"));
  expect(
    vi.mocked(presentation.buildPendingPayload).mock.calls[0]?.[0].view.renderedText,
  ).toBeUndefined();
  await runtime.handleExpired("exec:render-2");
  expect(vi.mocked(presentation.buildExpiredResult).mock.calls[0]?.[0].view.renderedText).toBe(
    "Wygasło",
  );
  await runtime.stop();
});
