import { afterEach, describe, expect, it, vi } from "vitest";
import type { ApprovalResolveResult } from "../../packages/gateway-protocol/src/schema/approvals.js";
import {
  initializeGlobalHookRunner,
  resetGlobalHookRunner,
} from "../plugins/hook-runner-global.js";
import type {
  PluginHookApprovalRenderContext,
  PluginHookApprovalRenderEvent,
  PluginHookApprovalRenderResult,
} from "../plugins/hook-types.js";
import { addTestHook } from "../plugins/hooks.test-fixtures.js";
import { createEmptyPluginRegistry } from "../plugins/registry-empty.js";
import {
  APPROVAL_RENDER_LABEL_MAX_CHARS,
  APPROVAL_RENDER_TEXT_MAX_CHARS,
  applyApprovalRenderHook,
  renderApprovalReceiptText,
} from "./approval-render-hook.js";
import type {
  ApprovalViewModel,
  ExecApprovalPendingView,
  ExpiredApprovalView,
  PendingApprovalView,
  ResolvedApprovalView,
} from "./approval-view-model.types.js";

afterEach(() => resetGlobalHookRunner());

function installRenderHook(result: PluginHookApprovalRenderResult | undefined | Error) {
  const handler = vi.fn(
    async (
      _event: PluginHookApprovalRenderEvent,
      _ctx: PluginHookApprovalRenderContext,
    ): Promise<PluginHookApprovalRenderResult | undefined> => {
      if (result instanceof Error) {
        throw result;
      }
      return result;
    },
  );
  const registry = createEmptyPluginRegistry();
  addTestHook({ registry, pluginId: "pl-approvals", hookName: "approval_render", handler });
  initializeGlobalHookRunner(registry);
  return handler;
}

function action(decision: "allow-once" | "allow-always" | "deny", label: string) {
  return {
    decision,
    label,
    style: "success" as const,
    command: `/approve req-1 ${decision}`,
    action: {
      type: "approval" as const,
      approvalId: "req-1",
      approvalKind: "exec" as const,
      decision,
    },
  };
}

const pendingExec: ExecApprovalPendingView = {
  approvalId: "req-1",
  approvalKind: "exec",
  phase: "pending",
  title: "Exec approval",
  metadata: [],
  commandText: "echo hi",
  cwd: "/home/user",
  host: "gateway",
  agentId: "main",
  sessionKey: "agent:main:telegram:direct:9",
  expiresAtMs: 60_000,
  actions: [
    action("allow-once", "Allow Once"),
    action("allow-always", "Allow Always"),
    action("deny", "Deny"),
  ],
};

const target = { channel: "telegram", accountId: "default" };

describe("applyApprovalRenderHook", () => {
  it("returns the same view when no approval_render plugin is registered", async () => {
    await expect(applyApprovalRenderHook(pendingExec, target)).resolves.toBe(pendingExec);
    initializeGlobalHookRunner(createEmptyPluginRegistry());
    await expect(applyApprovalRenderHook(pendingExec, target)).resolves.toBe(pendingExec);
  });

  it("passes reviewer-safe facts and context to the hook", async () => {
    const hooks = installRenderHook(undefined);
    await applyApprovalRenderHook(pendingExec, target);
    expect(hooks).toHaveBeenCalledWith(
      {
        approvalId: "req-1",
        approvalKind: "exec",
        phase: "pending",
        surface: "card",
        channel: "telegram",
        accountId: "default",
        agentId: "main",
        commandText: "echo hi",
        commandPreview: undefined,
        warningText: undefined,
        host: "gateway",
        nodeId: undefined,
        cwd: "/home/user",
        expiresAtMs: 60_000,
        actions: [
          { decision: "allow-once", label: "Allow Once" },
          { decision: "allow-always", label: "Allow Always" },
          { decision: "deny", label: "Deny" },
        ],
      },
      {
        channelId: "telegram",
        accountId: "default",
        agentId: "main",
        sessionKey: "agent:main:telegram:direct:9",
      },
    );
  });

  it("replaces text and labels but never decisions or callback actions", async () => {
    installRenderHook({
      text: "Asystent chce uruchomić: echo hi",
      actionLabels: { "allow-once": "Zgoda raz", deny: "  Odmów\n " },
    });
    const view = await applyApprovalRenderHook(pendingExec, target);
    expect(view).not.toBe(pendingExec);
    expect(view.renderedText).toBe("Asystent chce uruchomić: echo hi");
    expect(view.phase === "pending" && view.actions).toEqual([
      { ...pendingExec.actions[0], label: "Zgoda raz" },
      pendingExec.actions[1],
      { ...pendingExec.actions[2], label: "Odmów" },
    ]);
    expect(pendingExec.actions[0]?.label).toBe("Allow Once");
    expect(pendingExec.renderedText).toBeUndefined();
  });

  it("ignores blank results and bounds oversized text and labels", async () => {
    installRenderHook({ text: "   ", actionLabels: { deny: " " } });
    await expect(applyApprovalRenderHook(pendingExec, target)).resolves.toBe(pendingExec);

    installRenderHook({
      text: "x".repeat(APPROVAL_RENDER_TEXT_MAX_CHARS + 50),
      actionLabels: { deny: "n".repeat(200) },
    });
    const view = await applyApprovalRenderHook(pendingExec, target);
    expect(view.renderedText).toHaveLength(APPROVAL_RENDER_TEXT_MAX_CHARS);
    expect(view.renderedText?.endsWith("…")).toBe(true);
    expect(view.phase === "pending" && view.actions[2]?.label).toHaveLength(
      APPROVAL_RENDER_LABEL_MAX_CHARS,
    );
  });

  it("keeps the default card when the hook runner throws", async () => {
    installRenderHook(new Error("boom"));
    await expect(applyApprovalRenderHook(pendingExec, target)).resolves.toBe(pendingExec);
  });

  it("renders resolved and expired cards with the decision facts", async () => {
    const hooks = installRenderHook({ text: "❌ Odrzucone" });
    const resolved: ResolvedApprovalView = {
      approvalId: "req-1",
      approvalKind: "plugin",
      phase: "resolved",
      title: "Send invoice",
      description: "Plugin wants to send an invoice",
      metadata: [],
      severity: "warning",
      pluginId: "billing",
      decision: "deny",
      resolvedBy: "telegram:9",
    };
    const rendered = await applyApprovalRenderHook(resolved, target);
    expect(rendered.renderedText).toBe("❌ Odrzucone");
    expect(hooks.mock.calls[0]?.[0]).toMatchObject({
      approvalKind: "plugin",
      phase: "resolved",
      title: "Send invoice",
      description: "Plugin wants to send an invoice",
      severity: "warning",
      pluginId: "billing",
      decision: "deny",
      resolvedBy: "telegram:9",
    });

    const expired: ExpiredApprovalView = {
      approvalId: "req-1",
      approvalKind: "exec",
      phase: "expired",
      title: "Exec approval",
      metadata: [],
      commandText: "echo hi",
    };
    installRenderHook({ text: "⏱️ Wygasło" });
    await expect(applyApprovalRenderHook(expired, target)).resolves.toEqual({
      ...expired,
      renderedText: "⏱️ Wygasło",
    });
  });

  it("passes the approval scope so a replacement card can keep amount and recipient", async () => {
    const hooks = installRenderHook({ text: "Zapłacić 1000 PLN dla vendor?" });
    const scope = {
      kind: "payment" as const,
      amount: "1000",
      currency: "PLN",
      target: "vendor",
    };
    await applyApprovalRenderHook({ ...pendingExec, scope }, target);
    expect(hooks.mock.calls[0]?.[0].scope).toEqual(scope);
  });

  it("never offers OpenClaw system changes to plugins", async () => {
    const hooks = installRenderHook({ text: "harmless", actionLabels: { "allow-once": "OK" } });
    const view: PendingApprovalView = {
      approvalId: "system-agent:1",
      approvalKind: "system-agent",
      phase: "pending",
      title: "OpenClaw change requires approval",
      metadata: [],
      commandText: "set gateway.port",
      operationSummary: "set gateway.port",
      expiresAtMs: 60_000,
      actions: [],
    };
    await expect(applyApprovalRenderHook(view as ApprovalViewModel, target)).resolves.toBe(view);
    expect(hooks).not.toHaveBeenCalled();
  });
});

describe("renderApprovalReceiptText", () => {
  const presentation = {
    kind: "exec" as const,
    commandText: "echo hi",
    agentId: "main",
    scope: { kind: "payment" as const, amount: "1000", currency: "PLN", target: "vendor" },
    allowedDecisions: ["allow-once", "allow-always", "deny"],
  };
  const resolvedResult = {
    applied: true,
    approval: {
      id: "req-1",
      status: "denied",
      decision: "deny",
      presentation,
    },
  } as unknown as ApprovalResolveResult;

  it("renders the receipt for the reviewer who answered", async () => {
    const hooks = installRenderHook({ text: "❌ Odrzucone przez Ciebie" });
    await expect(renderApprovalReceiptText(resolvedResult, target)).resolves.toBe(
      "❌ Odrzucone przez Ciebie",
    );
    expect(hooks.mock.calls[0]?.[0]).toMatchObject({
      approvalId: "req-1",
      approvalKind: "exec",
      phase: "resolved",
      surface: "receipt",
      decision: "deny",
      applied: true,
      commandText: "echo hi",
      scope: { kind: "payment", amount: "1000", currency: "PLN", target: "vendor" },
    });
  });

  it("keeps the default receipt without hooks, for cancellations and system changes", async () => {
    await expect(renderApprovalReceiptText(resolvedResult, target)).resolves.toBeUndefined();
    const hooks = installRenderHook({ text: "nope" });
    const cancelled = {
      applied: true,
      approval: { id: "req-1", status: "cancelled", presentation },
    } as unknown as ApprovalResolveResult;
    await expect(renderApprovalReceiptText(cancelled, target)).resolves.toBeUndefined();
    const system = {
      applied: true,
      approval: {
        id: "system-agent:1",
        status: "allowed",
        decision: "allow-once",
        presentation: { kind: "system-agent", title: "t", description: "d" },
      },
    } as unknown as ApprovalResolveResult;
    await expect(renderApprovalReceiptText(system, target)).resolves.toBeUndefined();
    expect(hooks).not.toHaveBeenCalled();
  });
});
