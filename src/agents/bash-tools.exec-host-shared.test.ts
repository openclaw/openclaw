import { afterEach, assert, beforeEach, describe, expect, it, vi } from "vitest";
import {
  GatewayProtocolRequestError,
  GatewayProtocolRequestTimeoutError,
} from "../../packages/gateway-client/src/protocol-request.js";
import { clearRuntimeConfigSnapshot, setRuntimeConfigSnapshot } from "../config/io.js";
import * as clientCredentials from "../infra/client-credential-async.js";
import { saveExecApprovals } from "../infra/exec-approvals-store.test-support.js";
import { makeExecApprovalsTempDir } from "../infra/exec-approvals-test-helpers.js";
import { withEnvAsync } from "../test-utils/env.js";
import { expectText } from "../test-utils/text-assertions.js";
import {
  claimExecApprovalFollowupRuntimeHandoff,
  finalizeExecApprovalFollowupRuntimeHandoff,
  registerExecApprovalFollowupRuntimeHandoff,
} from "./bash-tools.exec-approval-followup-state.js";
import type { sendExecApprovalFollowup as sendFollowup } from "./bash-tools.exec-approval-followup.js";
import {
  buildExecApprovalPendingToolResult,
  buildHeadlessExecApprovalDeniedMessage,
  createExecApprovalRequestRoute,
  resolveExecApprovalWaitOutcome,
  resolveExecHostApprovalContext,
  sendExecApprovalFollowupResult,
} from "./bash-tools.exec-host-shared.js";

const mocks = vi.hoisted(() => ({
  logWarn: vi.fn(),
  sendExecApprovalFollowup: vi.fn<typeof sendFollowup>(),
  approvalRunAbortedError: new Error("approval owning run aborted"),
  resolveRegisteredExecApprovalDecision: vi.fn(async (): Promise<string | null> => "allow-once"),
}));

vi.mock("../logger.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../logger.js")>()),
  logWarn: mocks.logWarn,
}));
// mock-isolation: Keep delivery state and outbound effects behind this suite's controllable followup stub.
vi.mock("./bash-tools.exec-approval-followup.js", () => {
  return { sendExecApprovalFollowup: mocks.sendExecApprovalFollowup };
});
vi.mock("./bash-tools.exec-approval-request.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./bash-tools.exec-approval-request.js")>()),
  isExecApprovalRunAbortedError: (error: unknown) => error === mocks.approvalRunAbortedError,
  resolveRegisteredExecApprovalDecision: mocks.resolveRegisteredExecApprovalDecision,
}));

describe("sendExecApprovalFollowupResult", () => {
  const sendExecApprovalFollowup = mocks.sendExecApprovalFollowup;
  const sessionKey = "agent:main:telegram:direct:123";
  const bashElevated = { enabled: true, allowed: true, defaultLevel: "on" as const };

  beforeEach(() => {
    sendExecApprovalFollowup.mockReset().mockResolvedValue(true);
    vi.doMock("./bash-tools.exec-approval-followup.js", () => ({ sendExecApprovalFollowup }));
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.doUnmock("./bash-tools.exec-approval-followup.js");
  });

  it("authenticates a result handoff to one session and claimant", async () => {
    const approvalId = "approval-authenticated-false";
    await sendExecApprovalFollowupResult(
      {
        approvalId,
        agentId: "research",
        sessionKey,
        expectedSessionId: "session-original",
        turnSourceChannel: "telegram",
      },
      "Exec finished",
    );
    const call = sendExecApprovalFollowup.mock.calls[0]?.[0];
    assert.isDefined(call);
    expect(call).toMatchObject({
      agentId: "research",
      sessionKey,
      expectedSessionId: "session-original",
    });
    expect(call.internalRuntimeHandoffId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
    expect(call.idempotencyKey).toMatch(new RegExp(`^exec-approval-followup:${approvalId}:nonce:`));
    expect(call.idempotencyKey).not.toContain(call.internalRuntimeHandoffId ?? "");
    expect(call).not.toHaveProperty("bashElevated");
    expect(call).not.toHaveProperty("execApprovalFollowupToken");
    const claim = {
      handoffId: call.internalRuntimeHandoffId,
      approvalId,
      idempotencyKey: call.idempotencyKey,
      sessionKey,
      claimId: "owner-run",
    };
    expect(
      claimExecApprovalFollowupRuntimeHandoff({ ...claim, sessionKey: "wrong-session" }),
    ).toBeUndefined();
    expect(claimExecApprovalFollowupRuntimeHandoff(claim)).toEqual({
      kind: "exec-approval-followup",
      approvalId,
      sessionKey,
      idempotencyKey: call.idempotencyKey,
      resultText: "Exec finished",
    });
    expect(
      claimExecApprovalFollowupRuntimeHandoff({ ...claim, claimId: "competing-run" }),
    ).toBeUndefined();
    expect(finalizeExecApprovalFollowupRuntimeHandoff(claim)).toBe(true);
  });

  it("does not register elevated runtime handoffs when the process clock is invalid", () => {
    using _ = vi.spyOn(Date, "now").mockReturnValueOnce(Number.NaN);
    expect(
      registerExecApprovalFollowupRuntimeHandoff({
        approvalId: "approval-elevated-invalid-clock",
        sessionKey,
        bashElevated,
      }),
    ).toBeUndefined();
  });

  it("does not register elevated runtime handoffs for denied followups", async () => {
    sendExecApprovalFollowup.mockResolvedValue(false);
    await sendExecApprovalFollowupResult(
      { approvalId: "approval-denied", sessionKey, turnSourceChannel: "telegram", bashElevated },
      "Exec denied (gateway id=approval-denied, user-denied): uname -a",
    );
    const call = sendExecApprovalFollowup.mock.calls[0]?.[0];
    assert.isDefined(call);
    expect(call).not.toHaveProperty("internalRuntimeHandoffId");
    expect(call).not.toHaveProperty("idempotencyKey");
    expect(call).not.toHaveProperty("bashElevated");
  });
});

describe("resolveExecHostApprovalContext", () => {
  it("enforces Gateway policy and caller floors without accessing socket credentials", async () => {
    await withEnvAsync({ OPENCLAW_STATE_DIR: makeExecApprovalsTempDir() }, async () => {
      saveExecApprovals({
        version: 1,
        socket: { token: "synthetic-companion-token" },
        defaults: { security: "full", ask: "off", askFallback: "full" },
        agents: {
          blocked: { security: "deny" },
          restricted: {
            security: "allowlist",
            ask: "on-miss",
            allowlist: [{ id: "echo", pattern: "/bin/echo" }],
          },
        },
      });
      using credentials = vi.spyOn(clientCredentials, "runClientCredentialOperationAsync");
      const request = { host: "gateway", security: "full", ask: "off" } as const;
      await expect(resolveExecHostApprovalContext(request)).resolves.toMatchObject({
        hostSecurity: "full",
        hostAsk: "off",
        approvals: { token: "" },
      });
      await expect(
        resolveExecHostApprovalContext({ ...request, agentId: "blocked" }),
      ).rejects.toMatchObject({
        code: "SYSTEM_RUN_DENIED",
        message: "exec denied: host=gateway security=deny",
      });
      await expect(
        resolveExecHostApprovalContext({ ...request, agentId: "restricted" }),
      ).resolves.toMatchObject({
        hostSecurity: "allowlist",
        hostAsk: "on-miss",
        approvals: { token: "", allowlist: [{ pattern: "/bin/echo" }] },
      });
      await expect(
        resolveExecHostApprovalContext({ ...request, security: "allowlist", ask: "always" }),
      ).resolves.toMatchObject({
        hostSecurity: "allowlist",
        hostAsk: "always",
        askFallback: "allowlist",
      });
      expect(credentials.mock.calls.map(([, operation]) => operation.kind)).toEqual([]);
    });
  });
});

describe("resolveExecApprovalWaitOutcome", () => {
  const wait = (overrides: Partial<Parameters<typeof resolveExecApprovalWaitOutcome>[0]> = {}) =>
    resolveExecApprovalWaitOutcome({
      approvalId: "approval-wait",
      preResolvedDecision: undefined,
      askFallback: "deny",
      requiresExplicitApproval: false,
      ...overrides,
    });

  beforeEach(() => {
    mocks.resolveRegisteredExecApprovalDecision.mockReset().mockResolvedValue("allow-once");
    mocks.logWarn.mockClear();
  });

  const secret = "private-fixture-secret";
  const privateError = () => new Error(secret, { cause: new Error(secret) });
  it("applies timeout policy before returning a resolved outcome", async () => {
    mocks.resolveRegisteredExecApprovalDecision.mockResolvedValue(null);
    await expect(
      wait({
        askFallback: "full",
        resolveTimedOut: async () => ({ approvedByAsk: false, deniedReason: "policy-revoked" }),
      }),
    ).resolves.toMatchObject({
      kind: "resolved",
      decision: null,
      state: { approvedByAsk: false, deniedReason: "policy-revoked" },
    });
  });

  it.each([
    [
      new GatewayProtocolRequestTimeoutError(
        { method: secret, timeoutMs: 100, requestSent: true },
        secret,
      ),
      "gateway-timeout",
    ],
    [
      new GatewayProtocolRequestError({
        code: secret,
        message: secret,
        details: { command: secret },
      }),
      "gateway-rejected",
    ],
    [Object.assign(privateError(), { code: secret, stack: secret }), "unknown"],
    [mocks.approvalRunAbortedError, null],
  ])("keeps waiter failures denied and logs only the safe category %s", async (error, reason) => {
    mocks.resolveRegisteredExecApprovalDecision.mockRejectedValue(error);
    await expect(wait()).resolves.toEqual({
      kind: reason === null ? "run-aborted" : "request-failed",
    });
    if (reason === null) {
      expect(mocks.logWarn).not.toHaveBeenCalled();
    } else {
      expect(mocks.logWarn).toHaveBeenCalledExactlyOnceWith(
        `exec approval wait failed (id=approval-wait, reason=${reason})`,
      );
    }
  });

  it("does not consume a decision after the owning signal aborts", async () => {
    const controller = new AbortController();
    mocks.resolveRegisteredExecApprovalDecision.mockImplementation(async () => {
      controller.abort(new Error("run stopped"));
      return "allow-once";
    });
    await expect(wait({ signal: controller.signal })).resolves.toEqual({ kind: "run-aborted" });
  });
});

describe("createExecApprovalRequestRoute", () => {
  beforeEach(() => setRuntimeConfigSnapshot({}));
  afterEach(() => clearRuntimeConfigSnapshot());
  const createRoute = (turnSourceChannel?: string, finalDecision?: null) =>
    createExecApprovalRequestRoute({
      warnings: [],
      approvalRunningNoticeMs: 1_000,
      createApprovalSlug: (approvalId) => approvalId,
      turnSourceChannel,
      register: async (approvalId) => ({ id: approvalId, expiresAtMs: 60_000, finalDecision }),
      askFallback: "full",
      requiresExplicitApproval: true,
    });

  it("denies terminal no-route approvals inline without claiming DM delivery", async () => {
    await expect(createRoute("telegram", null)).resolves.toMatchObject({
      kind: "inline",
      preResolvedDecision: null,
      sentApproverDms: false,
      unavailableReason: "no-approval-route",
      state: { approvedByAsk: false, deniedReason: "approval-timeout" },
    });
  });

  it.each(["webchat"])("keeps waiting without a terminal decision on %s", async (channel) => {
    await expect(createRoute(channel)).resolves.toMatchObject({ kind: "wait" });
  });
});

describe("buildHeadlessExecApprovalDeniedMessage", () => {
  it.each([
    {
      trigger: "cron",
      host: "gateway",
      target: "--gateway",
      label: "Automation",
      surface: "Control UI or a macOS/iOS/Android app",
      standingGrant: true,
    },
    {
      trigger: undefined,
      host: "node",
      target: "--node <id|name|ip>",
      label: "Headless",
      surface: "Control UI or a chat channel with exec approvals",
      standingGrant: false,
    },
  ] as const)(
    "names usable approval surfaces and policy inspection for $label runs",
    ({ trigger, host, target, label, surface, standingGrant }) => {
      const text = buildHeadlessExecApprovalDeniedMessage({
        trigger,
        host,
        security: "allowlist",
        ask: "on-miss",
        askFallback: "deny",
      });
      expect(text).toContain(`${label} runs cannot wait for interactive exec approval`);
      expect(text).toContain('tools.exec.mode="full"');
      expect(text).toContain('host approvals to security="full" and ask="off"');
      expect(text).toContain(`openclaw approvals get ${target}`);
      expect(text).toContain(surface);
      expectText(text, [], ["both files", "openclaw.sqlite", "TUI", "terminal UI"]);
      if (standingGrant) {
        expect(text).toContain("standing grant");
      } else {
        expectText(text, ["rerun interactively"], ["standing grant", "--gateway"]);
      }
    },
  );
});

describe("buildExecApprovalPendingToolResult", () => {
  const buildResult = (
    overrides: Partial<Parameters<typeof buildExecApprovalPendingToolResult>[0]>,
  ) =>
    buildExecApprovalPendingToolResult({
      host: "gateway",
      command: "uname -a",
      cwd: "/tmp",
      warningText: "",
      approvalId: "approval-id",
      approvalSlug: "approval-slug",
      expiresAtMs: 60_000,
      initiatingSurface: {
        kind: "disabled",
        channel: "discord",
        channelLabel: "Discord",
        accountId: "default",
      },
      sentApproverDms: false,
      unavailableReason: null,
      ...overrides,
    });

  it("keeps a local /approve prompt when the initiating Discord surface is disabled", () => {
    const result = buildResult({ allowedDecisions: ["allow-once", "deny"] });
    expect(result.details.status).toBe("approval-pending");
    const text = result.content.find((part) => part.type === "text")?.text ?? "";
    expect(text).toContain("/approve approval-slug allow-once");
    expect(text).not.toContain("native chat exec approvals are not configured on Discord");
  });

  it("preserves node metadata in unavailable recovery guidance", () => {
    const result = buildResult({
      host: "node",
      nodeId: "node-mac-1",
      initiatingSurface: { kind: "enabled", channel: undefined, channelLabel: "Web UI" },
      unavailableReason: "no-approval-route",
    });
    expect(result.details).toMatchObject({
      status: "approval-unavailable",
      host: "node",
      nodeId: "node-mac-1",
    });
    const text = result.content.find((part) => part.type === "text")?.text ?? "";
    expectText(text, [
      "Print the web app URL with `openclaw dashboard --no-open`, open it in a browser, then use the approval inbox.",
      "Inspect the node's effective exec policy with `openclaw approvals get --node node-mac-1`.",
    ]);
  });
});
