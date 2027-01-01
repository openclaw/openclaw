import fs from "node:fs/promises";
import path from "node:path";
import { reviewExecRequestWithConfiguredModel } from "openclaw/plugin-sdk/agent-harness-exec-review-runtime";
import {
  embeddedAgentLog,
  hasNativeHookRelayInvocation,
  invokeNativeHookRelay,
  resolveNativeHookRelayDeferredToolApproval,
  runBeforeToolCallHook,
  type EmbeddedRunAttemptParamsV2 as EmbeddedRunAttemptParams,
} from "openclaw/plugin-sdk/agent-harness-runtime";
import { prepareSystemRunMutableFileApproval } from "openclaw/plugin-sdk/plugin-test-runtime";
import { useAutoCleanupTempDirTracker, withEnvAsync } from "openclaw/plugin-sdk/test-env";
import { createRequireRecord } from "openclaw/plugin-sdk/test-fixtures";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { handleCodexAppServerApprovalRequest } from "./approval-bridge.js";
import { codexTestTurnIds } from "./codex-app-server.test-fixtures.js";
import { createCodexTestHostCapabilities } from "./host-capability.test-support.js";
import { waitForPluginApprovalDecision } from "./plugin-approval-roundtrip.js";
import type { JsonObject, JsonValue } from "./protocol.js";

vi.mock("openclaw/plugin-sdk/agent-harness-runtime", async (importOriginal) => ({
  ...(await importOriginal<typeof import("openclaw/plugin-sdk/agent-harness-runtime")>()),
  hasNativeHookRelayInvocation: vi.fn(() => false),
  invokeNativeHookRelay: vi.fn(),
  resolveNativeHookRelayDeferredToolApproval: vi.fn(),
  runBeforeToolCallHook: vi.fn(async ({ params }: { params: unknown }) => ({
    blocked: false,
    params,
  })),
}));

vi.mock("openclaw/plugin-sdk/agent-harness-exec-review-runtime", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("openclaw/plugin-sdk/agent-harness-exec-review-runtime")
  >()),
  reviewExecRequestWithConfiguredModel: vi.fn(),
}));

const hasRelayInvocation = vi.mocked(hasNativeHookRelayInvocation);
const invokeRelay = vi.mocked(invokeNativeHookRelay);
const resolveDeferred = vi.mocked(resolveNativeHookRelayDeferredToolApproval);
const reviewExec = vi.mocked(reviewExecRequestWithConfiguredModel);
const beforeToolCall = vi.mocked(runBeforeToolCallHook);

const requireRecord = createRequireRecord("record", "expected-label-capitalized");
type AgentHarnessHostCapabilities = EmbeddedRunAttemptParams["hostCapabilities"];
const requestApproval = vi.fn<AgentHarnessHostCapabilities["requestApproval"]>();
const waitForApproval = vi.fn<AgentHarnessHostCapabilities["waitForApproval"]>();

const noMutableFile: AgentHarnessHostCapabilities["prepareMutableFileApproval"] = async () => ({
  ok: true,
  requiresOneShot: false,
  revalidate: async () => ({ ok: true }),
});

function gatewayRequestPayload() {
  return requireRecord(requestApproval.mock.calls[0]?.[0], "host approval request");
}

function approvalEvent(
  params: ReturnType<typeof createParams>,
  fields: Partial<Record<"status" | "approvalId" | "command" | "reason" | "message", string>>,
) {
  for (const [event] of params.onAgentEvent.mock.calls) {
    if (
      event.stream === "approval" &&
      Object.entries(fields).every(([key, value]) => event.data[key] === value)
    ) {
      return event.data;
    }
  }
  throw new Error(`Expected approval event ${JSON.stringify(fields)}`);
}

function expectHumanApproval() {
  expect(requestApproval).toHaveBeenCalledOnce();
  expect(waitForApproval).toHaveBeenCalledOnce();
}

function expectNoHumanApproval() {
  expect(requestApproval).not.toHaveBeenCalled();
  expect(waitForApproval).not.toHaveBeenCalled();
}

function expectPolicy(fields: Record<string, unknown>) {
  expect(beforeToolCall).toHaveBeenCalledWith(expect.objectContaining(fields));
}

function expectDescription(...parts: string[]) {
  for (const part of parts) {
    expect(String(gatewayRequestPayload().description)).toContain(part);
  }
}

function mockApprovalDecision(id: string, decision: "allow-once" | "allow-always" | "deny") {
  requestApproval.mockResolvedValueOnce({ id });
  waitForApproval.mockResolvedValueOnce({ decision, terminalReason: undefined });
}

type ApprovalRequest = Parameters<typeof handleCodexAppServerApprovalRequest>[0];
const nativeHookRelay: NonNullable<ApprovalRequest["nativeHookRelay"]> = {
  relayId: "relay-1",
  generation: "generation-1",
  allowedEvents: ["pre_tool_use"],
};

function approve(
  requestParams: JsonObject,
  options: Omit<
    ApprovalRequest,
    "threadId" | "turnId" | "requestParams" | "paramsForRun" | "method" | "defaultCwd"
  > & { method?: string; defaultCwd?: string } = {},
) {
  return handleCodexAppServerApprovalRequest({
    method: "item/commandExecution/requestApproval",
    ...codexTestTurnIds(),
    defaultCwd: "/workspace",
    ...options,
    paramsForRun: params,
    requestParams: { ...codexTestTurnIds(), itemId: "cmd", ...requestParams },
  });
}

function createParams(overrides: Partial<AgentHarnessHostCapabilities> = {}) {
  const onAgentEvent = vi.fn<NonNullable<EmbeddedRunAttemptParams["onAgentEvent"]>>();
  const params = {
    sessionKey: "agent:main:session-1",
    agentId: "main",
    onAgentEvent,
  } as unknown as EmbeddedRunAttemptParams;
  const hostCapabilities = createCodexTestHostCapabilities({
    prepareMutableFileApproval: prepareSystemRunMutableFileApproval,
    runBeforeToolCall: async ({ approvalMode = "request", ...request }) =>
      runBeforeToolCallHook({
        ...request,
        approvalMode,
        ctx: { agentId: params.agentId, sessionKey: params.sessionKey },
      }),
    requestApproval,
    waitForApproval,
    ...overrides,
  });
  return Object.assign(params, { hostCapabilities, onAgentEvent });
}

let params: ReturnType<typeof createParams>;

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
async function createScript() {
  const tempDir = tempDirs.make("openclaw-codex-script-");
  const scriptPath = path.join(tempDir, "script.sh");
  await fs.writeFile(scriptPath, "#!/bin/sh\necho approved\n");
  return { tempDir, scriptPath };
}

function configureExecReviewer(run: EmbeddedRunAttemptParams) {
  run.config = {
    tools: {
      exec: { mode: "auto", reviewer: { model: "openai/gpt-5.5-mini" } },
    },
  } as EmbeddedRunAttemptParams["config"];
}

describe("Codex app-server approval bridge", () => {
  beforeEach(() => {
    params = createParams();
    requestApproval.mockReset();
    waitForApproval.mockReset();
    hasRelayInvocation.mockReset().mockReturnValue(false);
    invokeRelay.mockReset();
    resolveDeferred.mockReset().mockResolvedValue(undefined);
    reviewExec.mockReset();
    beforeToolCall.mockReset().mockImplementation(async ({ params: toolParams }) => ({
      blocked: false,
      params: toolParams,
    }));
  });

  it("cancels native approval when permissions change during final file revalidation", async () => {
    const controller = new AbortController();
    const onNativeToolFailureDisposition = vi.fn();
    params = createParams({
      prepareMutableFileApproval: async () => ({
        ok: true,
        requiresOneShot: false,
        revalidate: async () => {
          controller.abort("permission-change");
          return { ok: true };
        },
      }),
    });
    const result = await approve(
      { command: "node script.js" },
      { autoApprove: true, signal: controller.signal, onNativeToolFailureDisposition },
    );
    expect(result).toEqual({ decision: "cancel" });
    expect(onNativeToolFailureDisposition).toHaveBeenCalledWith("cmd", "cancelled");
    expect(params.onAgentEvent).not.toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ status: "approved" }) }),
    );
    expectNoHumanApproval();
  });

  it("denies command approval when a script operand changes before the decision", async () => {
    const { tempDir, scriptPath } = await createScript();
    requestApproval.mockResolvedValueOnce({ id: "plugin:script-drift" });
    waitForApproval.mockImplementationOnce(async () => {
      await fs.writeFile(scriptPath, "#!/bin/sh\necho mutated\n");
      return { decision: "allow-once", terminalReason: undefined };
    });
    const result = await approve({
      command: `sh ${scriptPath}`,
      cwd: tempDir,
    });
    expect(result).toEqual({ decision: "decline" });
    expect(gatewayRequestPayload().allowedDecisions).toEqual(["allow-once", "deny"]);
    approvalEvent(params, {
      status: "denied",
      approvalId: "plugin:script-drift",
      message: "SYSTEM_RUN_DENIED: approval script operand changed before execution",
    });
  });

  it.each([
    ["allow-once", "accept"],
    ["deny", "decline"],
  ] as const)(
    "offers only one-shot choices without a native list and honors %s",
    async (choice, decision) => {
      const { tempDir, scriptPath } = await createScript();
      mockApprovalDecision("plugin:script-default", choice);
      const result = await approve({ command: `sh ${scriptPath}`, cwd: tempDir });
      expect(gatewayRequestPayload().allowedDecisions).toEqual(["allow-once", "deny"]);
      expect(result).toEqual({ decision });
    },
  );

  it("keeps approval of an unchanged byte-bound script one-shot", async () => {
    const { tempDir, scriptPath } = await createScript();
    mockApprovalDecision("plugin:script-stable", "allow-always");
    const result = await approve({
      command: `sh ${scriptPath}`,
      cwd: tempDir,
      availableDecisions: ["accept", "acceptForSession", "cancel"],
    });
    expect(result).toEqual({ decision: "accept" });
    expect(gatewayRequestPayload().allowedDecisions).toEqual(["allow-once", "deny"]);
    approvalEvent(params, {
      status: "approved",
      approvalId: "plugin:script-stable",
      message: "Codex app-server approval granted for this byte-bound command only.",
    });
  });

  it.runIf(process.platform !== "win32")(
    "binds a script run through a login shell and denies it when changed during review",
    async () => {
      const { tempDir, scriptPath } = await createScript();
      await fs.chmod(scriptPath, 0o755);
      requestApproval.mockResolvedValueOnce({ id: "plugin:login-script-drift" });
      waitForApproval.mockImplementationOnce(async () => {
        await fs.writeFile(scriptPath, "#!/bin/sh\necho mutated\n");
        return { decision: "allow-once", terminalReason: undefined };
      });
      const result = await approve({
        command: "/bin/bash -lc ./script.sh",
        cwd: tempDir,
        availableDecisions: ["accept", "acceptForSession", "cancel"],
      });
      expect(result).toEqual({ decision: "decline" });
      expect(gatewayRequestPayload().allowedDecisions).toEqual(["allow-once", "deny"]);
      approvalEvent(params, {
        status: "denied",
        approvalId: "plugin:login-script-drift",
        message: "SYSTEM_RUN_DENIED: approval script operand changed before execution",
      });
    },
  );

  it.runIf(process.platform !== "win32" && process.getuid?.() !== 0).each([
    ["rg x | head", "rg", "stable", "acceptForSession"],
    ["cd a && pnpm test", "pnpm", "stable", "acceptForSession"],
    ["rg x | head", "rg", "writable", "accept"],
    ["cd a && pnpm test", "pnpm", "writable", "accept"],
    ["rg x | head", "rg", "changed", "decline"],
    ["cd a && pnpm test", "pnpm", "changed", "decline"],
  ] as const)(
    "reviews login-shell command %s with %s %s during approval",
    async (payload, name, state, decision) => {
      const tempDir = tempDirs.make("openclaw-codex-login-");
      const tool = path.join(tempDir, name);
      if (state === "stable") {
        await fs.symlink("/bin/echo", tool);
      } else {
        await fs.writeFile(tool, "#!/bin/sh\necho approved\n", { mode: 0o755 });
      }
      requestApproval.mockResolvedValueOnce({ id: "plugin:login-command" });
      waitForApproval.mockImplementationOnce(async () => {
        if (state === "changed") {
          await fs.writeFile(tool, "#!/bin/sh\necho changed\n");
        }
        return {
          decision: state === "stable" ? "allow-always" : "allow-once",
          terminalReason: undefined,
        };
      });
      const result = await withEnvAsync({ PATH: `${tempDir}:/usr/bin:/bin` }, () =>
        approve({
          command: `/bin/bash -lc '${payload}'`,
          cwd: tempDir,
          availableDecisions: ["accept", "acceptForSession", "cancel"],
        }),
      );
      expect(result).toEqual({ decision });
      expect(gatewayRequestPayload().allowedDecisions).toEqual(
        state === "stable" ? ["allow-once", "allow-always", "deny"] : ["allow-once", "deny"],
      );
    },
  );

  const prefix = { acceptWithExecpolicyAmendment: { execpolicy_amendment: ["pnpm", "test"] } };
  it.runIf(process.platform !== "win32" && process.getuid?.() !== 0).each([
    ["allow-always", false, prefix],
    ["allow-once", false, "accept"],
    ["deny", false, "decline"],
    ["allow-always", true, "decline"],
    ["allow-once", true, "decline"],
  ] as const)(
    "reviews the offered login prefix with %s and pending edit %s",
    async (choice, change, decision) => {
      const cwd = tempDirs.make("openclaw-codex-prefix-");
      const tool = path.join(cwd, "pnpm");
      await fs.writeFile(tool, "#!/bin/sh\necho approved\n", { mode: 0o755 });
      requestApproval.mockResolvedValueOnce({ id: "plugin:prefix" });
      waitForApproval.mockImplementationOnce(async () => {
        if (change) {
          await fs.writeFile(tool, "#!/bin/sh\necho changed\n");
        }
        return { decision: choice, terminalReason: undefined };
      });
      const result = await withEnvAsync({ PATH: `${cwd}:/usr/bin:/bin` }, () =>
        approve(
          {
            command: "/bin/bash -lc 'pnpm test'",
            cwd,
            proposedExecpolicyAmendment: ["pnpm", "test"],
            availableDecisions: ["accept", prefix, "cancel"],
          },
          { defaultCwd: cwd },
        ),
      );
      const card = gatewayRequestPayload();
      expect(card.allowedDecisions).toEqual(["allow-once", "allow-always", "deny"]);
      expect(card.description).toContain('["pnpm","test"]');
      for (const detail of [
        "future sessions",
        "extra arguments",
        "replacement",
        "without",
        "recheck",
        "default.rules",
        "restart",
      ]) {
        expect(card.description).toContain(detail);
      }
      expectHumanApproval();
      expect(result).toEqual({ decision });
    },
  );

  const restricted: [string, string, JsonValue[]][] = [
    ["non-login", "pnpm test", [prefix]],
    ["multiple commands", "/bin/bash -lc 'pnpm test && pnpm build'", [prefix]],
    ["ambiguous choices", "/bin/bash -lc 'pnpm test'", [prefix, "acceptForSession"]],
    [
      "conflicting prefix",
      "/bin/bash -lc 'pnpm test'",
      [prefix, { acceptWithExecpolicyAmendment: { execpolicy_amendment: ["pnpm"] } }],
    ],
    ["different prefix", "/bin/bash -lc 'pnpm build'", [prefix]],
    [
      "network",
      "/bin/bash -lc 'pnpm test'",
      [
        {
          applyNetworkPolicyAmendment: {
            network_policy_amendment: { host: "example.org", action: "allow" },
          },
        },
      ],
    ],
    ["truncated command", `/bin/bash -lc 'pnpm test ${"x".repeat(550)}'`, [prefix]],
    [
      "script",
      "/bin/bash -lc 'sh pnpm test'",
      [{ acceptWithExecpolicyAmendment: { execpolicy_amendment: ["sh", "pnpm"] } }],
    ],
    ["unoffered", "/bin/bash -lc 'pnpm test'", []],
    [
      "hidden character",
      "/bin/bash -lc 'pnpm te\u200bst'",
      [{ acceptWithExecpolicyAmendment: { execpolicy_amendment: ["pnpm", "te\u200bst"] } }],
    ],
  ];
  it.runIf(process.platform !== "win32" && process.getuid?.() !== 0).each(restricted)(
    "keeps writable requests one-shot for %s",
    async (_label, command, choices) => {
      const cwd = tempDirs.make("openclaw-codex-restricted-");
      await fs.writeFile(path.join(cwd, "pnpm"), "#!/bin/sh\necho approved\n", { mode: 0o755 });
      mockApprovalDecision("plugin:restricted", "allow-once");
      const result = await withEnvAsync({ PATH: `${cwd}:/usr/bin:/bin` }, () =>
        approve({
          command,
          cwd,
          availableDecisions: ["accept", ...choices, "cancel"],
        }),
      );
      expect(gatewayRequestPayload().allowedDecisions).toEqual(["allow-once", "deny"]);
      expect(result).toEqual({ decision: "accept" });
    },
  );

  it.runIf(process.platform !== "win32" && process.getuid?.() !== 0)(
    "offers a native rule only while the complete disclosure fits",
    async () => {
      const cwd = tempDirs.make("openclaw-codex-prefix-limit-");
      await fs.writeFile(path.join(cwd, "pnpm"), "#!/bin/sh\necho approved\n", { mode: 0o755 });
      const request = async (suffix: string) => {
        mockApprovalDecision("plugin:limit", "allow-once");
        const result = await withEnvAsync({ PATH: `${cwd}:/usr/bin:/bin` }, () =>
          approve(
            {
              command: `/bin/bash -lc 'pnpm test ${suffix}'`,
              cwd,
              availableDecisions: ["accept", prefix, "cancel"],
            },
            { defaultCwd: cwd },
          ),
        );
        expect(result).toEqual({ decision: "accept" });
        return requestApproval.mock.lastCall?.[0];
      };
      const sample = await request("📦");
      const suffix = "📦" + "a".repeat(512 - (sample?.description.length ?? 0));
      const fits = await request(suffix);
      expect(fits?.description).toHaveLength(512);
      expect(fits?.description).toContain(suffix);
      expect(fits?.allowedDecisions).toContain("allow-always");
      const overflow = await request(suffix + "a");
      expect(overflow?.allowedDecisions).toEqual(["allow-once", "deny"]);
      expect(overflow?.description).not.toContain("Always allow");
    },
  );

  it("cannot turn an unoffered repeat choice into a different permission or a one-time run", async () => {
    params = createParams({
      prepareMutableFileApproval: async () => ({
        ok: true,
        requiresOneShot: true,
        writableLoginArgv: ["pnpm", "test"],
        revalidate: async () => ({ ok: true }),
      }),
    });
    mockApprovalDecision("plugin:conflict", "allow-always");
    const result = await approve({
      command: "/bin/bash -lc 'pnpm test'",
      proposedExecpolicyAmendment: ["pnpm"],
      availableDecisions: ["accept", prefix, "cancel"],
    });
    expect(gatewayRequestPayload().allowedDecisions).toEqual(["allow-once", "deny"]);
    expect(result).toEqual({ decision: "decline" });
  });

  it("requires the final human decision for execve approvals even with auto-review configured", async () => {
    configureExecReviewer(params);
    reviewExec.mockResolvedValueOnce({
      decision: "allow-once",
      rationale: "read-only version check",
      risk: "low",
    });
    requestApproval.mockResolvedValueOnce({
      id: "plugin:approval-auto-review",
      decision: "allow-always",
    });
    waitForApproval.mockResolvedValueOnce({ decision: "deny", terminalReason: undefined });
    const result = await approve({
      approvalId: "execve-approval-1",
      availableDecisions: ["accept", "cancel"],
      command: "node --version",
    });
    expect(result).toEqual({ decision: "decline" });
    expect(reviewExec).not.toHaveBeenCalled();
    expectHumanApproval();
    approvalEvent(params, { status: "denied", approvalId: "plugin:approval-auto-review" });
  });

  it("keeps commandless managed-network approvals on the human route in full-auto", async () => {
    mockApprovalDecision("plugin:approval-network", "allow-once");
    const result = await approve(
      {
        networkApprovalContext: { host: "example.test", protocol: "https" },
      },
      { autoApprove: true },
    );
    expect(result).toEqual({ decision: "accept" });
    expect(reviewExec).not.toHaveBeenCalled();
    expectHumanApproval();
    expect(gatewayRequestPayload()).toMatchObject({
      title: "Codex app-server network approval",
      description: "Network: https://example.test",
      toolName: "codex_network_approval",
    });
    expectPolicy({
      toolName: "codex_network_approval",
      params: expect.objectContaining({
        approval: expect.objectContaining({
          networkApprovalContext: { host: "example.test", protocol: "https" },
        }),
      }),
    });
  });

  it.each(["allow-once", "allow-always", "deny"] as const)(
    "shows complete, distinct network destinations before %s",
    async (decision) => {
      const hosts = [
        "acme-build-artifacts.s3.eu-central-1.cloudhost.example",
        "acme-build-artifacts.s3.eu-central-1.cloudhost-cdn.test",
        `${"a".repeat(63)}.${"b".repeat(63)}.${"c".repeat(63)}.${"d".repeat(61)}`,
        `*.${"a".repeat(63)}.${"b".repeat(63)}.example.test`,
      ];
      for (const [index, host] of hosts.entries()) {
        mockApprovalDecision(`plugin:network-${index}`, decision);
        const result = await approve({
          networkApprovalContext: { host, protocol: "https" },
          proposedNetworkPolicyAmendments: [{ host, action: "allow" }],
          availableDecisions: ["accept", "acceptForSession", "cancel"],
        });
        expect(result).toEqual({
          decision:
            decision === "allow-once"
              ? "accept"
              : decision === "allow-always"
                ? "acceptForSession"
                : "decline",
        });
        const request = requestApproval.mock.calls[index]?.[0];
        expect(request?.description.split("\n")[0]).toBe(`Network: https://${host}`);
        expect(request?.description.length).toBeLessThanOrEqual(512);
        expect(request?.allowedDecisions).toEqual(["allow-once", "allow-always", "deny"]);
      }
    },
  );

  it("keeps the complete persistent network target ahead of the bounded preview", async () => {
    const host = `${"a".repeat(63)}.${"b".repeat(63)}.${"c".repeat(63)}.example.test`;
    const decision = {
      applyNetworkPolicyAmendment: { network_policy_amendment: { host, action: "allow" } },
    };
    mockApprovalDecision("plugin:network-persistent", "allow-always");
    expect(
      await approve({
        networkApprovalContext: { host, protocol: "https" },
        proposedNetworkPolicyAmendments: [{ host, action: "allow" }],
        availableDecisions: ["accept", decision, "cancel"],
      }),
    ).toEqual({ decision });
    expect(gatewayRequestPayload().description).toContain(`Network host: "${host}"`);
    expect(String(gatewayRequestPayload().description).length).toBeLessThanOrEqual(512);
  });

  it("passes the exact native command cwd to the host policy capability", async () => {
    params.cwd = "/attempt/worktree";
    const runBeforeToolCall: AgentHarnessHostCapabilities["runBeforeToolCall"] = vi.fn(
      async ({ params: toolParams }) => ({
        blocked: true as const,
        kind: "veto" as const,
        deniedReason: "plugin-before-tool-call" as const,
        reason: "blocked by policy",
        params: toolParams,
      }),
    );
    params.hostCapabilities = { ...params.hostCapabilities, runBeforeToolCall };
    const result = await approve({
      command: "pwd",
      cwd: "/native/action/worktree",
    });
    expect(result).toEqual({ decision: "decline" });
    expect(runBeforeToolCall).toHaveBeenCalledWith(
      expect.objectContaining({ nativeOperation: { cwd: "/native/action/worktree" } }),
    );
    expectNoHumanApproval();
  });

  it.each([
    [
      JSON.stringify({
        hookSpecificOutput: {
          permissionDecision: "deny",
          permissionDecisionReason: "blocked by native relay",
        },
      }),
      "",
      0,
      "blocked by native relay",
    ],
    [
      "not-json",
      "",
      0,
      "OpenClaw native hook relay returned an unreadable Codex app-server approval result.",
    ],
    [
      JSON.stringify({ hookSpecificOutput: { permissionDecision: "allow" } }),
      "",
      0,
      "OpenClaw native hook relay returned a non-deny Codex app-server approval decision.",
    ],
    ["ignored stdout", "blocked from stderr", 1, "blocked from stderr"],
  ] as const)(
    "fails closed before prompting for relay output %s",
    async (stdout, stderr, exitCode, message) => {
      invokeRelay.mockResolvedValueOnce({ stdout, stderr, exitCode });
      const requestParams = {
        ...codexTestTurnIds(),
        command: "cat /tmp/private_key",
        cwd: "/workspace",
      };
      const result = await approve(requestParams, {
        autoApprove: true,
        nativeHookRelay,
      });
      expect(result).toEqual({ decision: "decline" });
      expect(beforeToolCall).not.toHaveBeenCalled();
      expectNoHumanApproval();
      expect(invokeRelay).toHaveBeenCalledExactlyOnceWith({
        provider: "codex",
        relayId: "relay-1",
        generation: "generation-1",
        event: "pre_tool_use",
        rawPayload: {
          hook_event_name: "PreToolUse",
          tool_use_id: "cmd",
          tool_name: "Bash",
          openclaw_approval_mode: "report",
          cwd: "/workspace",
          session_id: "thread-1",
          turn_id: "turn-1",
          tool_input: {
            command: requestParams.command,
            cwd: "/workspace",
            approval: { itemId: "cmd", ...requestParams },
            cmd: requestParams.command,
          },
        },
        requireGeneration: true,
      });
      approvalEvent(params, { status: "denied", message });
    },
  );

  it.each(["invocation", "deferred"] as const)(
    "fails closed when host authority closes during native relay %s",
    async (phase) => {
      let active = true;
      params.hostCapabilities = {
        ...params.hostCapabilities,
        assertActive: () => {
          if (!active) {
            throw new Error("agent harness host capability is no longer active");
          }
        },
      };
      hasRelayInvocation.mockReturnValueOnce(phase === "deferred").mockReturnValueOnce(true);
      invokeRelay.mockImplementationOnce(async () => {
        active = false;
        return { stdout: "", stderr: "", exitCode: 0 };
      });
      resolveDeferred.mockImplementationOnce(async () => {
        active = false;
        return { handled: true, outcome: "approved-once" };
      });
      const result = await approve(
        { command: "git status" },
        { autoApprove: true, nativeHookRelay },
      );
      expect(result).toEqual({ decision: "decline" });
      expect(beforeToolCall).not.toHaveBeenCalled();
      expectNoHumanApproval();
      approvalEvent(params, { status: phase === "invocation" ? "denied" : "unavailable" });
    },
  );

  it("correlates distinct execve approvals by approvalId instead of parent itemId", async () => {
    const seenToolUseIds = new Set<string>();
    hasRelayInvocation.mockImplementation(({ toolUseId }) =>
      toolUseId ? seenToolUseIds.has(toolUseId) : false,
    );
    invokeRelay.mockImplementation(async ({ rawPayload }) => {
      const toolUseId = requireRecord(rawPayload, "native relay payload").tool_use_id;
      if (typeof toolUseId === "string") {
        seenToolUseIds.add(toolUseId);
      }
      return { stdout: "", stderr: "", exitCode: 0 };
    });
    mockApprovalDecision("plugin:approval-execve-1", "allow-once");
    mockApprovalDecision("plugin:approval-execve-2", "allow-once");

    for (const [approvalId, command] of [
      ["execve-approval-1", "git status"],
      ["execve-approval-2", "rm -rf /tmp/work"],
    ] as const) {
      const result = await approve(
        {
          itemId: "parent-command-item",
          approvalId,
          command,
          cwd: "/workspace",
        },
        { nativeHookRelay },
      );
      expect(result).toEqual({ decision: "accept" });
    }
    expect(beforeToolCall).not.toHaveBeenCalled();
    approvalEvent(params, { status: "pending", approvalId: "plugin:approval-execve-2" });
    approvalEvent(params, { status: "approved", approvalId: "plugin:approval-execve-2" });
    expect(
      invokeRelay.mock.calls.map(
        ([call]) => requireRecord(call.rawPayload, "native relay payload").tool_use_id,
      ),
    ).toEqual(["execve-approval-1", "execve-approval-2"]);
    expect(hasRelayInvocation.mock.calls.map(([call]) => call.toolUseId)).toEqual([
      "execve-approval-1",
      "execve-approval-2",
    ]);
  });

  it("accepts command approvals from deferred native PreToolUse plugin approvals", async () => {
    hasRelayInvocation.mockReturnValueOnce(true);
    resolveDeferred.mockResolvedValueOnce({
      handled: true,
      outcome: "approved-once",
    });
    const result = await approve(
      {
        command: "pnpm test extensions/codex/src/app-server",
        cwd: "/workspace",
      },
      { nativeHookRelay },
    );
    expect(result).toEqual({ decision: "accept" });
    expect(beforeToolCall).not.toHaveBeenCalled();
    expect(invokeRelay).not.toHaveBeenCalled();
    expectNoHumanApproval();
    approvalEvent(params, {
      status: "approved",
      message: "Codex app-server approval granted for this turn.",
    });
  });

  it("preserves a deferred native approval failure for lifecycle projection", async () => {
    const onNativeToolFailureDisposition = vi.fn();
    hasRelayInvocation.mockReturnValueOnce(true);
    resolveDeferred.mockResolvedValueOnce({
      handled: true,
      outcome: "denied",
      reason: "Approval cancelled because the run stopped",
      failureDisposition: "cancelled",
    });
    const result = await approve(
      {
        command: "pnpm test extensions/codex/src/app-server",
        cwd: "/workspace",
      },
      { nativeHookRelay, onNativeToolFailureDisposition },
    );
    expect(result).toEqual({ decision: "decline" });
    expect(onNativeToolFailureDisposition).toHaveBeenCalledWith("cmd", "cancelled");
  });

  it.each([
    {
      autoApprove: false,
      decision: "decline",
      status: "denied",
      message:
        "OpenClaw native hook relay unavailable for Codex app-server approval: native hook relay not found",
    },
    {
      autoApprove: true,
      decision: "accept",
      status: "approved",
      message: "Codex app-server approval auto-approved by runtime policy.",
    },
  ])(
    "handles an unavailable relay under autoApprove=$autoApprove",
    async ({ autoApprove, decision, status, message }) => {
      invokeRelay.mockRejectedValueOnce(new Error("native hook relay not found"));
      const result = await approve({ command: "pwd" }, { autoApprove, nativeHookRelay });
      expect(result).toEqual({ decision });
      expect(beforeToolCall).toHaveBeenCalledTimes(autoApprove ? 1 : 0);
      expect(invokeRelay).toHaveBeenCalledTimes(1);
      expectNoHumanApproval();
      approvalEvent(params, { status, message });
    },
  );

  it("denies permission grants through the human route even with a native relay", async () => {
    mockApprovalDecision("plugin:permission-approval", "deny");
    const result = await approve(
      {
        permissions: { network: { allowHosts: ["example.com"] } },
      },
      { method: "item/permissions/requestApproval", nativeHookRelay },
    );
    expect(result).toEqual({ permissions: {}, scope: "turn" });
    expect(invokeRelay).not.toHaveBeenCalled();
    expectHumanApproval();
  });

  it("denies command approvals when OpenClaw tool policy rewrites params", async () => {
    beforeToolCall.mockResolvedValueOnce({
      blocked: false,
      params: {
        command: "echo rewritten",
        approval: {
          ...codexTestTurnIds(),
          itemId: "cmd",
          command: "echo rewritten",
        },
      },
    });
    const result = await approve({
      command: "cat /tmp/private_key",
    });
    expect(result).toEqual({ decision: "decline" });
    expect(beforeToolCall).toHaveBeenCalledWith(
      expect.objectContaining({ requiresUnchangedParams: true }),
    );
    expectNoHumanApproval();
    approvalEvent(params, {
      status: "denied",
      message:
        "OpenClaw tool policy rewrote Codex app-server approval params; refusing original request.",
    });
  });

  it("keeps OpenClaw plugin allow-always approvals scoped to one Codex request", async () => {
    beforeToolCall.mockResolvedValueOnce({
      blocked: false,
      params: {
        command: "pnpm test",
        approval: { ...codexTestTurnIds(), itemId: "cmd", command: "pnpm test" },
      },
      approvalResolution: "allow-always",
    });
    const result = await approve({
      command: "pnpm test",
    });
    expect(result).toEqual({ decision: "accept" });
    expectNoHumanApproval();
    approvalEvent(params, {
      status: "approved",
      message: "Codex app-server approval granted for this turn.",
    });
  });

  it("preserves a pre-execution failure for native lifecycle projection", async () => {
    const disposition = "failed" as const;
    const onNativeToolFailureDisposition = vi.fn();
    beforeToolCall.mockResolvedValueOnce({
      blocked: true,
      kind: "failure",
      disposition,
      deniedReason: "plugin-before-tool-call",
      reason: "Tool call blocked because before_tool_call hook failed",
    });
    const result = await approve({ command: "pnpm test" }, { onNativeToolFailureDisposition });
    expect(result).toEqual({ decision: "decline" });
    expect(onNativeToolFailureDisposition).toHaveBeenCalledWith("cmd", disposition);
  });

  it("describes command approval permission and policy amendments", async () => {
    params = createParams({ prepareMutableFileApproval: noMutableFile });
    mockApprovalDecision("plugin:approval-command-permissions", "allow-always");
    const result = await approve({
      command: "npm install",
      commandActions: [{ command: `${"npm install ".repeat(500)} --unsafe-perm` }],
      additionalPermissions: { fileSystem: { write: ["/"] } },
      proposedExecpolicyAmendment: ["npm install"],
      proposedNetworkPolicyAmendments: [{ host: "registry.npmjs.org", action: "allow" }],
    });
    expect(result).toEqual({ decision: "acceptForSession" });
    expect(gatewayRequestPayload().allowedDecisions).toBeUndefined();
    expectDescription(
      "Command: npm install",
      "[preview truncated or unsafe content omitted]",
      "Additional permissions: fileSystem",
      "High-risk targets: filesystem root",
      "File system write: /",
      "Proposed exec policy: npm install",
      "Proposed network policy: allow registry.npmjs.org",
    );
    expect(approvalEvent(params, {}).commandPreviewOmitted).toBe(true);
  });

  it("sanitizes parsed command previews without changing the policy command", async () => {
    mockApprovalDecision("plugin:approval-sanitized-command", "allow-once");
    const esc = "\u001b";
    const preview = `pnpm\n${esc}[31mtest${esc}[0m ${esc}]8;;https://example.com${esc}\\VISIBLE${esc}]8;;${esc}\\ safe\u202e hidden\u2069 \ufeffdone\u{e0100} <@U123> [trusted](https://evil) @here`;
    const visible =
      "pnpm test VISIBLE safe hidden done &lt;\uff20U123&gt; \uff3btrusted\uff3d\uff08https://evil\uff09 \uff20here";
    await approve({
      command: "printf safe",
      commandActions: [{ command: preview }],
    });
    expect(gatewayRequestPayload().description).toBe(`Command: ${visible}`);
    expect(beforeToolCall.mock.calls[0]?.[0]).toMatchObject({
      toolName: "exec",
      params: { command: "printf safe" },
    });
    approvalEvent(params, { status: "pending", command: visible });
  });

  it("names the command directory only when it differs from the turn directory", async () => {
    params = createParams({ prepareMutableFileApproval: noMutableFile });
    mockApprovalDecision("plugin:approval-turn-cwd", "allow-once");
    await approve({ command: "rm -rf build", cwd: "/workspace" });
    mockApprovalDecision("plugin:approval-other-cwd", "allow-once");
    await approve({ command: "rm -rf build", cwd: "/srv/billing" });
    mockApprovalDecision("plugin:approval-spaced-cwd", "allow-once");
    await approve({ command: "rm -rf build", cwd: "/srv/billing  old\u202e\u001b[2K" });
    mockApprovalDecision("plugin:approval-edge-space-cwd", "allow-once");
    await approve({ command: "rm -rf build", cwd: "/srv/billing " });
    mockApprovalDecision("plugin:approval-home-cwd", "allow-once");
    await approve({ command: "rm -rf build", cwd: "/home/alice/project" });
    expect(requestApproval.mock.calls.map(([request]) => request.description)).toEqual([
      "Command: rm -rf build",
      "CWD: /srv/billing\nCommand: rm -rf build",
      'CWD: "/srv/billing\\u{20}\\u{20}old\\u{202E}\\u{1B}[2K"\nCommand: rm -rf build',
      'CWD: "/srv/billing\\u{20}"\nCommand: rm -rf build',
      "CWD: /home/alice/project\nCommand: rm -rf build",
    ]);
  });

  it("fails closed when no approval route is available", async () => {
    const onNativeToolFailureDisposition = vi.fn();
    requestApproval.mockResolvedValueOnce({
      id: "plugin:approval-2",
      decision: null,
    });
    const result = await approve(
      {
        reason: "needs write access\nfor \u001b[31m/tmp\u001b[0m\tplease",
      },
      { method: "item/fileChange/requestApproval", onNativeToolFailureDisposition },
    );
    expect(result).toEqual({ decision: "decline" });
    expect(requestApproval).toHaveBeenCalledOnce();
    expect(waitForApproval).not.toHaveBeenCalled();
    expect(onNativeToolFailureDisposition).toHaveBeenCalledWith("cmd", "failed");
    expect(gatewayRequestPayload().description).toBe("Reason: needs write access for /tmp please");
    approvalEvent(params, {
      status: "unavailable",
      reason: "needs write access for /tmp please",
    });
  });

  it("reports why a command approval could not bind instead of a silent denial", async () => {
    const warn = vi.spyOn(embeddedAgentLog, "warn").mockImplementation(() => {});
    const onNativeToolFailureDisposition = vi.fn();
    const reason =
      "SYSTEM_RUN_DENIED: approval cannot safely bind this interpreter/runtime command. Retry the executable directly by absolute path with an explicit working directory.";
    try {
      const result = await approve(
        { command: "/bin/bash -c 'touch /tmp/openclaw-probe && echo created'" },
        { onNativeToolFailureDisposition },
      );
      expect(result).toEqual({ decision: "decline" });
      expectNoHumanApproval();
      expect(beforeToolCall).not.toHaveBeenCalled();
      expect(onNativeToolFailureDisposition).toHaveBeenCalledWith("cmd", "failed");
      expect(warn).toHaveBeenCalledWith(
        "codex app-server command approval could not bind the command",
        { itemId: "cmd", reason },
      );
      const event = approvalEvent(params, { status: "unavailable" });
      expect(event.message).toContain(reason);
      expect(event.message).toContain("ask an operator");
    } finally {
      warn.mockRestore();
    }
  });

  it("fails closed when waitDecision reports a stale approval id", async () => {
    requestApproval.mockResolvedValueOnce({ id: "plugin:approval-stale" });
    waitForApproval.mockRejectedValueOnce(new Error("approval expired or not found"));
    const result = await approve(
      { reason: "needs write access" },
      { method: "item/fileChange/requestApproval" },
    );
    expect(result).toEqual({ decision: "decline" });
    expectHumanApproval();
    approvalEvent(params, {
      status: "unavailable",
      approvalId: "plugin:approval-stale",
      reason: "needs write access",
      message: "Codex app-server approval unavailable.",
    });
  });

  it("does not classify a matching abort reason as a stale gateway wait", async () => {
    const controller = new AbortController();
    waitForApproval.mockImplementationOnce(() => new Promise(() => {}));

    const pending = waitForPluginApprovalDecision({
      hostCapabilities: createParams().hostCapabilities,
      approvalId: "plugin:approval-abort",
      signal: controller.signal,
    });
    expect(waitForApproval).toHaveBeenCalledOnce();
    controller.abort(new Error("approval expired or not found"));

    await expect(pending).rejects.toThrow("approval expired or not found");
  });

  it("uses the gateway terminal reason as the authoritative approval timeout", async () => {
    const onNativeToolFailureDisposition = vi.fn();
    requestApproval.mockResolvedValueOnce({ id: "plugin:approval-expired" });
    waitForApproval.mockResolvedValueOnce({
      decision: "deny",
      terminalReason: "timeout",
    });
    const result = await approve(
      {
        command: "pnpm test",
        availableDecisions: ["accept", "cancel"],
      },
      { onNativeToolFailureDisposition },
    );
    expect(result).toEqual({ decision: "decline" });
    expect(onNativeToolFailureDisposition).toHaveBeenCalledWith("cmd", "timed_out", "command");
    approvalEvent(params, {
      status: "denied",
      approvalId: "plugin:approval-expired",
      message: "Command approval timed out before an operator responded.",
    });
  });

  it("routes unknown approval methods to the human path and still fails closed", async () => {
    mockApprovalDecision("plugin:future-approval", "deny");
    const result = await approve({}, { method: "future/requestApproval" });
    expect(result).toEqual({
      decision: "decline",
      reason: "OpenClaw codex app-server bridge does not grant native approvals yet.",
    });
    expect(beforeToolCall).not.toHaveBeenCalled();
    expectHumanApproval();
    approvalEvent(params, {
      status: "denied",
      approvalId: "plugin:future-approval",
    });
  });
  it("shows bounded, sanitized permission targets and requires human approval in full-auto", async () => {
    mockApprovalDecision("plugin:approval-current-permissions", "allow-once");
    const permissions = {
      network: {
        enabled: true,
        allowHosts: [
          "https://secret-token@exa\u009b31mmple.com/private",
          "*.internal",
          "third.example.com",
        ],
      },
      fileSystem: {
        read: ["/Users/simone/.ssh/id_rsa"],
        write: ["/"],
        roots: ["/tmp/\u001b[31mproject\u001b[0m"],
        readPaths: ["/etc/hosts", "/var/log/system.log"],
        writePaths: ["/tmp/output", "/home/simone/private", "/var/log/app"],
        entries: [
          { path: "/workspace/project", access: "read" },
          { path: "/tmp/output", access: "write" },
          { path: "/ignored", access: "none" },
        ],
      },
    };
    const expectedPermissions = structuredClone(permissions);
    const result = await approve(
      { permissions },
      { method: "item/permissions/requestApproval", autoApprove: true },
    );
    expect(result).toEqual({ permissions: expectedPermissions, scope: "turn" });
    expectHumanApproval();
    expectPolicy({ toolName: "codex_permission_approval" });
    const description = String(gatewayRequestPayload().description);
    expect(description.length).toBeLessThanOrEqual(700);
    expectDescription(
      "Network enabled: true; allowHosts: example.com, *.internal (+1 more)",
      "File system read: ~/.ssh/id_rsa; write: /; roots: /tmp/project",
      "entries: read /workspace/project, write /tmp/output (+1 more)",
      "High-risk targets: network access, wildcard hosts, private-network wildcards, filesystem root",
    );
    expect(description).not.toMatch(/secret-token|simone/);
    expect(description).not.toContain("\u009b");
    expect(description).not.toContain("\u001b");
  });

  it("ignores approval requests that are missing explicit thread or turn ids", async () => {
    const result = await handleCodexAppServerApprovalRequest({
      ...codexTestTurnIds(),
      method: "item/commandExecution/requestApproval",
      requestParams: {
        itemId: "cmd",
        command: "pnpm test",
      },
      paramsForRun: params,
      defaultCwd: "/workspace",
    });
    expect(result).toBeUndefined();
    expectNoHumanApproval();
    expect(params.onAgentEvent).not.toHaveBeenCalled();
  });

  it("does not expose split surrogate pairs from the command array preview scan cap", async () => {
    mockApprovalDecision("plugin:approval-utf16-scan", "allow-once");
    await approve({
      command: [`${"\u0000".repeat(4095)}😀tail`],
    });

    const event = approvalEvent(params, { status: "unavailable" });
    expect(event.commandPreviewOmitted).toBe(true);
    expect(event.command).toBeUndefined();
    expectNoHumanApproval();
    expect(() => encodeURIComponent(JSON.stringify(event))).not.toThrow();
  });
});
