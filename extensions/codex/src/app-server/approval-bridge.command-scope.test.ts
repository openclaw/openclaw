import type {
  EmbeddedRunAttemptParamsV2 as EmbeddedRunAttemptParams,
  ExecApprovalDecision,
} from "openclaw/plugin-sdk/agent-harness-runtime";
import { AuthStorage, ModelRegistry } from "openclaw/plugin-sdk/agent-sessions";
import { describe, expect, it, vi } from "vitest";
import { handleCodexAppServerApprovalRequest } from "./approval-bridge.js";
import { codexTestTurnIds } from "./codex-app-server.test-fixtures.js";
import { createCodexTestHostCapabilities } from "./host-capability.test-support.js";
import type { JsonValue } from "./protocol.js";
import { CodexServerRequestResolvedError } from "./server-requests.js";
import { createCodexTestModel } from "./test-support.js";

type HostCapabilities = EmbeddedRunAttemptParams["hostCapabilities"];
const authStorage = AuthStorage.inMemory();
const model = createCodexTestModel("openai");
const modelRegistry = ModelRegistry.inMemory(authStorage);
const networkAmendment = (action: "allow" | "deny"): JsonValue => ({
  applyNetworkPolicyAmendment: { network_policy_amendment: { host: "registry.npmjs.org", action } },
});

function createParams(overrides: Partial<HostCapabilities> = {}): EmbeddedRunAttemptParams {
  return {
    prompt: "Review this native command approval.",
    sessionId: "approval-scope",
    sessionKey: "agent:main:approval-scope",
    sessionFile: "/tmp/openclaw-approval-scope/session.jsonl",
    workspaceDir: "/tmp/openclaw-approval-scope",
    runId: "approval-scope-run",
    agentId: "main",
    provider: "openai",
    modelId: model.id,
    model,
    thinkLevel: "medium",
    disableTools: false,
    timeoutMs: 5_000,
    authStorage,
    authProfileStore: { version: 1, profiles: {} },
    modelRegistry,
    onAgentEvent: vi.fn<NonNullable<EmbeddedRunAttemptParams["onAgentEvent"]>>(),
    hostCapabilities: createCodexTestHostCapabilities({
      prepareMutableFileApproval: async () => ({
        ok: true,
        requiresOneShot: false,
        revalidate: async () => ({ ok: true }),
      }),
      ...overrides,
    }),
  };
}

async function requestCommandApproval(options: {
  availableDecisions: JsonValue[];
  decision?: ExecApprovalDecision;
  autoApprove?: boolean;
  network?: boolean;
  cwd?: string;
}) {
  const requestApproval = vi.fn<HostCapabilities["requestApproval"]>(async () => ({
    id: "plugin:approval-scope",
  }));
  const params = createParams({
    requestApproval,
    waitForApproval: async () => ({
      decision: options.decision ?? "allow-once",
      terminalReason: undefined,
    }),
  });
  const result = await handleCodexAppServerApprovalRequest({
    method: "item/commandExecution/requestApproval",
    requestParams: {
      ...codexTestTurnIds(),
      itemId: "command-scope",
      command: "node --version",
      ...(options.cwd ? { cwd: options.cwd } : {}),
      ...(options.network
        ? { networkApprovalContext: { host: "registry.npmjs.org", protocol: "https" } }
        : {}),
      availableDecisions: options.availableDecisions,
    },
    paramsForRun: params,
    ...codexTestTurnIds(),
    defaultCwd: "/tmp/openclaw-approval-scope",
    autoApprove: options.autoApprove,
  });
  return {
    result,
    requestApproval,
    request: requestApproval.mock.calls[0]?.[0],
    resolved: vi
      .mocked(params.onAgentEvent!)
      .mock.calls.map(([event]) => event)
      .find((event) => event.stream === "approval" && event.data.phase === "resolved")?.data,
  };
}

describe("Codex native command approval scopes", () => {
  it("prefers offered session approval over a persistent native amendment", async () => {
    const { result, request, resolved } = await requestCommandApproval({
      availableDecisions: [
        "accept",
        "acceptForSession",
        { acceptWithExecpolicyAmendment: { execpolicy_amendment: ["node", "--version"] } },
        "decline",
        "cancel",
      ],
      decision: "allow-always",
    });
    expect(result).toEqual({ decision: "acceptForSession" });
    expect(request?.allowedDecisions).toEqual(["allow-once", "allow-always", "deny"]);
    expect(resolved?.message).toContain("for the session");
  });

  it("never automatically grants persistent policy when one-shot is unavailable", async () => {
    const { result, requestApproval, resolved } = await requestCommandApproval({
      availableDecisions: [
        { acceptWithExecpolicyAmendment: { execpolicy_amendment: ["node", "--version"] } },
        "cancel",
      ],
      autoApprove: true,
    });
    expect(result).toEqual({ decision: "decline" });
    expect(requestApproval).not.toHaveBeenCalled();
    expect(resolved?.status).toBe("denied");
  });

  it("describes operator-selected network amendments as persistent native policy", async () => {
    const decision = networkAmendment("allow");
    const { result, request, resolved } = await requestCommandApproval({
      availableDecisions: [networkAmendment("deny"), decision, "cancel"],
      decision: "allow-always",
      network: true,
    });
    expect(result).toEqual({ decision });
    expect(request?.allowedDecisions).toEqual(["allow-always", "deny"]);
    expect(request?.description).toContain("future sessions");
    expect(request?.description).toContain("registry.npmjs.org");
    expect(resolved?.status).toBe("approved");
    expect(resolved?.message).toContain("future sessions");
    expect(resolved?.message).not.toContain("saved");
    expect(resolved?.message).not.toContain("granted for the session");
  });

  it("keeps a visually altered persistent target on one-shot approval", async () => {
    const { result, request, resolved } = await requestCommandApproval({
      availableDecisions: [
        "accept",
        { acceptWithExecpolicyAmendment: { execpolicy_amendment: ["node", "\u202eexample.js"] } },
        "cancel",
      ],
      decision: "allow-always",
    });
    expect(request?.allowedDecisions).toEqual(["allow-once", "deny"]);
    expect(result).toEqual({ decision: "accept" });
    expect(resolved?.message).toContain("for this turn");
  });

  it("keeps both ends of a long command directory next to a maximum persistent target", async () => {
    // "Command prefix: " plus this JSON array is the 256-character persistent target limit.
    const prefix = ["node", "x".repeat(229)];
    const { request } = await requestCommandApproval({
      availableDecisions: [
        "accept",
        { acceptWithExecpolicyAmendment: { execpolicy_amendment: prefix } },
        "cancel",
      ],
      decision: "allow-always",
      cwd: `/srv/${"nested/".repeat(30)}billing`,
    });
    const lines = request?.description.split("\n") ?? [];
    expect(lines[1]).toBe(`Command prefix: ${JSON.stringify(prefix)}`);
    expect(lines[2]).toMatch(/^CWD: \/srv\/nested\/.*\.\.\..*\/nested\/billing$/);
    expect(lines[2]?.length).toBeLessThanOrEqual(85);
    expect(lines[3]).toBe("Command: node --version");
  });

  it("escapes wide spaces in a command directory before applying its length cap", async () => {
    const { request } = await requestCommandApproval({
      availableDecisions: ["accept", "cancel"],
      cwd: `/srv/a${"\u2002".repeat(65)}b`,
    });
    const [cwdLine, commandLine] = request?.description.split("\n") ?? [];
    expect(cwdLine).toMatch(/^CWD: "\/srv\/a(\\u\{2002\})+.*\.\.\..*\\u\{2002\}b"$/);
    expect(cwdLine).toMatch(/^[\x20-\x7e]+$/);
    expect(cwdLine?.length).toBeLessThanOrEqual(85);
    expect(commandLine).toBe("Command: node --version");
  });
});

describe("Codex approval request lifetime", () => {
  it.each(["before dispatch", "policy", "registration", "decision"] as const)(
    "does not report native failure when another client resolves approval during %s",
    async (phase) => {
      const controller = new AbortController();
      const resolved = new CodexServerRequestResolvedError();
      const onNativeToolFailureDisposition = vi.fn();
      const resolveDuring = (stage: typeof phase) => {
        if (phase === stage) {
          controller.abort(resolved);
        }
      };
      const waitForApproval = vi.fn<HostCapabilities["waitForApproval"]>(async () => {
        resolveDuring("decision");
        return undefined;
      });
      const params = createParams({
        runBeforeToolCall: async ({ params: toolParams }) => {
          resolveDuring("policy");
          return { blocked: false, params: toolParams };
        },
        requestApproval: async ({ signal }) => {
          expect(signal).toBe(controller.signal);
          resolveDuring("registration");
          return { id: "plugin:approval-resolved" };
        },
        waitForApproval,
      });
      resolveDuring("before dispatch");
      const result = await handleCodexAppServerApprovalRequest({
        method: "item/fileChange/requestApproval",
        requestParams: { ...codexTestTurnIds(), itemId: "patch-resolved" },
        paramsForRun: params,
        ...codexTestTurnIds(),
        defaultCwd: "/tmp/openclaw-approval-scope",
        signal: controller.signal,
        onNativeToolFailureDisposition,
      });
      expect(result).toBeUndefined();
      expect(onNativeToolFailureDisposition).not.toHaveBeenCalled();
      expect(params.onAgentEvent).not.toHaveBeenCalledWith({
        stream: "approval",
        data: expect.objectContaining({ phase: "resolved" }),
      });
      expect(waitForApproval).toHaveBeenCalledTimes(phase === "decision" ? 1 : 0);
    },
  );

  it("retains approval correlation and transport failure when the client closes during registration", async () => {
    const controller = new AbortController();
    const onNativeToolFailureDisposition = vi.fn();
    const params = createParams({
      requestApproval: async () => {
        controller.abort("client_closed");
        return { id: "plugin:approval-cancelled" };
      },
    });
    const response = await handleCodexAppServerApprovalRequest({
      method: "item/fileChange/requestApproval",
      requestParams: { ...codexTestTurnIds(), itemId: "patch-cancelled" },
      paramsForRun: params,
      ...codexTestTurnIds(),
      defaultCwd: "/tmp/openclaw-approval-scope",
      signal: controller.signal,
      onNativeToolFailureDisposition,
    });
    expect(response).toEqual({ decision: "cancel" });
    expect(onNativeToolFailureDisposition).toHaveBeenCalledWith("patch-cancelled", "failed");
    expect(params.onAgentEvent).toHaveBeenCalledWith({
      stream: "approval",
      data: expect.objectContaining({
        phase: "resolved",
        status: "failed",
        approvalId: "plugin:approval-cancelled",
        approvalSlug: "plugin:approval-cancelled",
      }),
    });
  });
});
