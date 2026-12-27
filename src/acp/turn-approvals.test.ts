import { afterEach, expect, it, vi } from "vitest";
import type { AdmittedRunContext } from "../agents/admitted-run-context.js";
import { clearNativeHookRelayPermissionsForTests } from "../agents/harness/native-hook-relay-permissions.js";
import { disposeAcpSessionManager } from "./control-plane/manager.js";
import { createAcpTurnApprovals } from "./turn-approvals.js";

type AcpTurnApprovalAttempt = Parameters<ReturnType<typeof createAcpTurnApprovals>["bind"]>[0];

const broker = vi.hoisted(() => ({
  owners: [] as string[],
  requestApproval: vi.fn(),
  waitForApproval: vi.fn(),
}));

vi.mock("../agents/harness/gateway-approval-broker.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agents/harness/gateway-approval-broker.js")>()),
  createGatewayApprovalBroker: ({ pluginId }: { pluginId: string }) => {
    broker.owners.push(pluginId);
    return { requestApproval: broker.requestApproval, waitForApproval: broker.waitForApproval };
  },
}));
vi.mock("../agents/tools/gateway-caller-context.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agents/tools/gateway-caller-context.js")>()),
  createAdmittedGatewayToolCallerIdentity: () => ({}),
  withGatewayToolCallerIdentity: async (_identity: unknown, run: () => Promise<unknown>) =>
    await run(),
}));

afterEach(() => {
  vi.unstubAllEnvs();
  clearNativeHookRelayPermissionsForTests();
  broker.owners.length = 0;
  vi.clearAllMocks();
});

const binder = (chatGrants?: boolean) =>
  createAcpTurnApprovals({
    admittedRunContext: {} as AdmittedRunContext,
    agentId: "main",
    sessionKey: "agent:main:acp:chat",
    turnSource: { channel: "webchat" },
    isActive: () => true,
    ...(chatGrants === undefined ? {} : { chatGrants }),
  });

const attempt = (overrides: Partial<AcpTurnApprovalAttempt> = {}): AcpTurnApprovalAttempt => ({
  ownerPluginId: "acpx",
  acpAgent: "codex",
  chatId: "chat-1",
  signal: new AbortController().signal,
  assertCurrent: () => {},
  beginWait: () => ({ close: () => {} }),
  ...overrides,
});

const request = {
  title: "ACP agent permission request",
  description: "Run echo hi",
  toolName: "execute",
  canAllow: true,
  signal: new AbortController().signal,
};

it("binds the approval to the selected backend owner and keeps allow-for-chat host side", async () => {
  broker.requestApproval.mockResolvedValue({ id: "approval-1", expiresAtMs: Date.now() + 1000 });
  broker.waitForApproval.mockResolvedValue({ decision: "allow-always" });
  const approvals = binder();
  const failover = approvals.bind(attempt({ ownerPluginId: "fallback-backend" }));

  await expect(failover.request(request)).resolves.toEqual({ decision: "allow" });
  expect(broker.owners).toEqual(["fallback-backend"]);
  expect(broker.requestApproval).toHaveBeenCalledWith(
    expect.objectContaining({
      allowedDecisions: ["allow-once", "allow-always", "deny"],
      description: expect.stringContaining('later "execute" requests'),
    }),
  );

  await expect(failover.request(request)).resolves.toEqual({ decision: "allow" });
  expect(broker.requestApproval).toHaveBeenCalledTimes(1);

  broker.waitForApproval.mockResolvedValue({ decision: "deny" });
  await expect(failover.request({ ...request, toolName: "edit" })).resolves.toEqual({
    decision: "deny",
  });
  const resetChat = approvals.bind(
    attempt({ ownerPluginId: "fallback-backend", chatId: "chat-2" }),
  );
  await expect(resetChat.request(request)).resolves.toEqual({ decision: "deny" });
  expect(broker.requestApproval).toHaveBeenCalledTimes(3);
});

it("does not carry a chat grant over to a different ACP agent in the same chat", async () => {
  broker.requestApproval.mockResolvedValue({ id: "approval-1", decision: "allow-always" });
  const approvals = binder();
  await expect(approvals.bind(attempt()).request(request)).resolves.toEqual({ decision: "allow" });
  await expect(approvals.bind(attempt()).request(request)).resolves.toEqual({ decision: "allow" });
  expect(broker.requestApproval).toHaveBeenCalledTimes(1);

  broker.requestApproval.mockResolvedValue({ id: "approval-2", decision: "deny" });
  const replaced = approvals.bind(attempt({ acpAgent: "claude" }));
  await expect(replaced.request(request)).resolves.toEqual({ decision: "deny" });
  expect(broker.requestApproval).toHaveBeenCalledTimes(2);
});

it("remembers allow-for-chat returned with the initial Gateway response", async () => {
  broker.requestApproval.mockResolvedValue({ id: "approval-1", decision: "allow-always" });
  const bound = binder().bind(attempt());
  await expect(bound.request(request)).resolves.toEqual({ decision: "allow" });
  await expect(bound.request(request)).resolves.toEqual({ decision: "allow" });
  expect(broker.requestApproval).toHaveBeenCalledTimes(1);
  expect(broker.waitForApproval).not.toHaveBeenCalled();
});

it("states the chat grant scope ahead of a long action description", async () => {
  broker.requestApproval.mockResolvedValue({ id: "approval-1", decision: "deny" });
  await binder()
    .bind(attempt())
    .request({ ...request, description: "x".repeat(2000) });
  const sent = broker.requestApproval.mock.calls[0]?.[0] as { description: string };
  expect(sent.description.startsWith('Always allow approves later "execute" requests')).toBe(true);
});

it("forgets chat grants when the ACP manager is disposed", async () => {
  broker.requestApproval.mockResolvedValue({ id: "approval-1", decision: "allow-always" });
  const bound = binder().bind(attempt());
  await expect(bound.request(request)).resolves.toEqual({ decision: "allow" });
  await disposeAcpSessionManager("gateway-restart");
  broker.requestApproval.mockResolvedValue({ id: "approval-2", decision: "deny" });
  await expect(bound.request(request)).resolves.toEqual({ decision: "deny" });
  expect(broker.requestApproval).toHaveBeenCalledTimes(2);
});

it("always reviews a request that carries an agent security warning", async () => {
  broker.requestApproval.mockResolvedValue({ id: "approval-1", expiresAtMs: Date.now() + 1000 });
  broker.waitForApproval.mockResolvedValue({ decision: "allow-always" });
  const bound = binder().bind(attempt());
  await expect(bound.request(request)).resolves.toEqual({ decision: "allow" });

  broker.waitForApproval.mockResolvedValue({ decision: "allow-once" });
  const warned = { ...request, warning: "Command reads outside the workspace" };
  await expect(bound.request(warned)).resolves.toEqual({ decision: "allow" });
  expect(broker.requestApproval).toHaveBeenCalledTimes(2);
  expect(broker.requestApproval).toHaveBeenLastCalledWith(
    expect.objectContaining({ allowedDecisions: ["allow-once", "deny"] }),
  );
});

it("offers and honors only one-time decisions when chat grants are off", async () => {
  broker.requestApproval.mockResolvedValue({ id: "approval-1", decision: "allow-always" });
  await expect(binder().bind(attempt()).request(request)).resolves.toEqual({ decision: "allow" });

  broker.requestApproval.mockResolvedValue({ id: "approval-2", decision: "allow-once" });
  const steered = binder(false).bind(attempt());
  await expect(steered.request(request)).resolves.toEqual({ decision: "allow" });
  expect(broker.requestApproval).toHaveBeenCalledTimes(2);
  expect(broker.requestApproval).toHaveBeenLastCalledWith(
    expect.objectContaining({
      allowedDecisions: ["allow-once", "deny"],
      description: "Run echo hi",
    }),
  );
});

it("reports an immediate no-route reply instead of treating it as a deny", async () => {
  broker.requestApproval.mockResolvedValue({ id: "approval-1", decision: null });
  await expect(binder().bind(attempt()).request(request)).resolves.toEqual({
    decision: null,
    reason: "no-route",
  });
  expect(broker.waitForApproval).not.toHaveBeenCalled();
});

it("cancels a pending approval when the backend attempt ends", async () => {
  vi.stubEnv("OPENCLAW_TIMEOUTS", JSON.stringify({ "approvals.plugin": 300_000 }));
  const ended = new AbortController();
  const waits: number[] = [];
  broker.requestApproval.mockResolvedValue({ id: "approval-1", expiresAtMs: 42 });
  broker.waitForApproval.mockImplementation(
    async ({ signal }: { signal: AbortSignal }) =>
      await new Promise((_resolve, reject) => {
        signal.addEventListener(
          "abort",
          () =>
            reject(
              signal.reason instanceof Error ? signal.reason : new Error(String(signal.reason)),
            ),
          { once: true },
        );
        ended.abort(new Error("attempt cleanup"));
      }),
  );
  const pending = binder()
    .bind(
      attempt({
        signal: ended.signal,
        beginWait: (deadlineAtMs) => {
          waits.push(deadlineAtMs);
          return { close: () => {} };
        },
      }),
    )
    .request(request);

  await expect(pending).resolves.toEqual({ decision: null, reason: "cancelled" });
  const timing = expect.objectContaining({ timeoutMs: 120_000, transportTimeoutMs: 310_000 });
  expect(broker.requestApproval).toHaveBeenCalledWith(timing);
  expect(broker.waitForApproval).toHaveBeenCalledWith(timing);
  expect(waits.at(-1)).toBe(42);
});
