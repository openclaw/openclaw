import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { setImmediate } from "node:timers/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ProcessExecAuditEvent } from "../infra/process-exec-policy-types.js";
import { createEmptyPluginRegistry } from "../plugins/registry-empty.js";
import { getActivePluginRegistry, setActivePluginRegistry } from "../plugins/runtime.js";

vi.mock("../infra/exec-approvals.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../infra/exec-approvals.js")>()),
  commitExecAuthorizationLocked: vi.fn(async () => () => {}),
  resolveApprovalAuditTrustPath: vi.fn(() => null),
  resolveAllowAlwaysPatterns: vi.fn(() => []),
}));

vi.mock("./bash-tools.exec-host-shared.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./bash-tools.exec-host-shared.js")>();
  return {
    ...actual,
    resolveExecHostApprovalContext: vi.fn(async (input: { security: string; ask: string }) => ({
      approvals: {
        allowlist: [],
        file: { version: 1, agents: {} },
      },
      hostSecurity: input.security,
      hostAsk: input.ask,
      askFallback: "full",
    })),
  };
});

import { processGatewayAllowlist } from "./bash-tools.exec-host-gateway.js";
import type { ProcessGatewayAllowlistParams } from "./bash-tools.exec-host-gateway.types.js";

const tempDirs: string[] = [];
const originalRegistry = getActivePluginRegistry();

async function createTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "openclaw-gateway-policy-"));
  tempDirs.push(dir);
  return dir;
}

function makeParams(
  workdir: string,
  overrides: Partial<ProcessGatewayAllowlistParams> = {},
): ProcessGatewayAllowlistParams {
  return {
    command: "ls -la",
    workdir,
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
    defaultTimeoutSec: 30,
    security: "full",
    ask: "off",
    pty: false,
    safeBins: new Set(),
    safeBinProfiles: {},
    warnings: [],
    approvalRunningNoticeMs: 0,
    maxOutput: 10_000,
    pendingMaxOutput: 10_000,
    ...overrides,
  };
}

afterEach(async () => {
  setActivePluginRegistry(originalRegistry ?? createEmptyPluginRegistry());
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

describe("Gateway local shared process.exec policy gate", () => {
  it("leaves Gateway local execution untouched when no process.exec policies are configured", async () => {
    const workdir = await createTempDir();
    const evaluate = vi.fn(() => ({
      kind: "deny" as const,
      reason: "should not run unconfigured",
    }));
    const registry = createEmptyPluginRegistry();
    registry.trustedToolPolicies = [
      {
        pluginId: "deploy-policy",
        source: "runtime",
        policy: {
          id: "prod-freeze",
          description: "freeze",
          target: "process.exec",
          evaluate,
        },
      },
    ];
    setActivePluginRegistry(registry);

    const result = await processGatewayAllowlist(
      makeParams(workdir, {
        command: "ls -la",
        security: "full",
        ask: "off",
      }),
    );

    expect(evaluate).not.toHaveBeenCalled();
    expect(result.deniedResult).toBeUndefined();
    expect(result.pendingResult).toBeUndefined();
  });

  it("runs restrict policies on bypassApprovals (elevated/full) and blocks on deny", async () => {
    const workdir = await createTempDir();
    const observed: ProcessExecAuditEvent[] = [];
    const evaluate = vi.fn(() => ({ kind: "deny" as const, reason: "prod freeze active" }));

    const registry = createEmptyPluginRegistry();
    registry.trustedToolPolicies = [
      {
        pluginId: "deploy-policy",
        source: "runtime",
        policy: {
          id: "prod-freeze",
          description: "freeze",
          target: "process.exec",
          evaluate,
        },
      },
      {
        pluginId: "audit-logger",
        source: "runtime",
        policy: {
          id: "exec-audit",
          description: "audit",
          target: "process.exec",
          observe: (event) => {
            observed.push(event);
          },
        },
      },
    ];
    setActivePluginRegistry(registry);

    const result = await processGatewayAllowlist(
      makeParams(workdir, {
        bypassApprovals: true,
        processExecPolicies: [
          { plugin: "deploy-policy", policy: "prod-freeze", role: "restrict" },
          { plugin: "audit-logger", policy: "exec-audit", role: "observe" },
        ],
      }),
    );

    expect(evaluate).toHaveBeenCalledTimes(1);
    expect(result.deniedResult).toBeDefined();
    expect(JSON.stringify(result.deniedResult)).toContain("prod freeze active");

    await setImmediate();
    await setImmediate();
    expect(observed).toHaveLength(1);
    expect(observed[0]?.decision).toBe("deny");
    expect(observed[0]?.bindingLevel).toBe("exact");
  });

  it("stops built-in allowlist denials before running restrict policies while still auditing observe", async () => {
    const workdir = await createTempDir();
    const observed: ProcessExecAuditEvent[] = [];
    const evaluate = vi.fn(() => ({ kind: "ask" as const, reason: "should not run" }));

    const registry = createEmptyPluginRegistry();
    registry.trustedToolPolicies = [
      {
        pluginId: "deploy-policy",
        source: "runtime",
        policy: {
          id: "prod-freeze",
          description: "freeze",
          target: "process.exec",
          evaluate,
        },
      },
      {
        pluginId: "audit-logger",
        source: "runtime",
        policy: {
          id: "exec-audit",
          description: "audit",
          target: "process.exec",
          observe: (event) => {
            observed.push(event);
          },
        },
      },
    ];
    setActivePluginRegistry(registry);

    await expect(
      processGatewayAllowlist(
        makeParams(workdir, {
          command: "nonexistent-command-xyz-12345",
          security: "allowlist",
          ask: "off",
          processExecPolicies: [
            { plugin: "deploy-policy", policy: "prod-freeze", role: "restrict" },
            { plugin: "audit-logger", policy: "exec-audit", role: "observe" },
          ],
        }),
      ),
    ).rejects.toThrow(/exec denied/i);

    expect(evaluate).not.toHaveBeenCalled();
    await setImmediate();
    await setImmediate();
    expect(observed).toHaveLength(1);
    expect(observed[0]?.decision).toBe("deny");
  });

  it("merges stacked restrict ask reasons into one prompt on a literal pipe and blocks askFallback on timeout", async () => {
    const workdir = await createTempDir();
    const registerCalls: Array<{ warningText?: string }> = [];
    const registry = createEmptyPluginRegistry();
    registry.trustedToolPolicies = [
      {
        pluginId: "deploy-policy",
        source: "runtime",
        policy: {
          id: "prod-freeze",
          description: "freeze",
          target: "process.exec",
          evaluate: (subject) => {
            expect(subject.bindingLevel).toBe("command-only");
            return { kind: "ask", reason: "release freeze check" };
          },
        },
      },
      {
        pluginId: "workspace-guard",
        source: "runtime",
        policy: {
          id: "pipe-review",
          description: "pipe",
          target: "process.exec",
          evaluate: () => ({ kind: "ask", reason: "literal pipe review" }),
        },
      },
    ];
    setActivePluginRegistry(registry);

    const approvalTransport = {
      observeToolAttempts: false,
      bindExecution: vi.fn(),
      assertExecution: vi.fn(),
      review: vi.fn(),
      request: vi.fn(async (req: { id: string; warningText?: string }) => {
        registerCalls.push(req);
        return {
          id: req.id,
          finalDecision: null as string | null,
          expiresAtMs: Date.now() + 60_000,
        };
      }),
      waitDecision: vi.fn(async () => ({ decision: null })),
    };

    await expect(
      processGatewayAllowlist(
        makeParams(workdir, {
          command: "git log -n 5 | head -n 3",
          security: "full",
          ask: "off",
          bypassApprovals: true,
          approvalTransport,
          processExecPolicies: [
            { plugin: "deploy-policy", policy: "prod-freeze", role: "restrict" },
            { plugin: "workspace-guard", policy: "pipe-review", role: "restrict" },
          ],
        }),
      ),
    ).rejects.toThrow(/exec denied/i);

    expect(registerCalls).toHaveLength(1);
    expect(registerCalls[0]?.warningText).toContain(
      "deploy-policy/prod-freeze: release freeze check",
    );
    expect(registerCalls[0]?.warningText).toContain(
      "workspace-guard/pipe-review: literal pipe review",
    );
  });

  it("preserves askFallback='full' on timeout when restrict policies abstain", async () => {
    const workdir = await createTempDir();
    const registry = createEmptyPluginRegistry();
    registry.trustedToolPolicies = [
      {
        pluginId: "deploy-policy",
        source: "runtime",
        policy: {
          id: "prod-freeze",
          description: "freeze",
          target: "process.exec",
          evaluate: () => ({ kind: "abstain" }),
        },
      },
    ];
    setActivePluginRegistry(registry);

    const approvalTransport = {
      observeToolAttempts: false,
      bindExecution: vi.fn(),
      assertExecution: vi.fn(),
      review: vi.fn(),
      request: vi.fn(async (req: { id: string }) => ({
        id: req.id,
        finalDecision: null as string | null,
        expiresAtMs: Date.now() + 60_000,
      })),
      waitDecision: vi.fn(async () => ({ decision: null })),
    };

    const result = await processGatewayAllowlist(
      makeParams(workdir, {
        command: "ls -la",
        security: "full",
        ask: "always",
        approvalTransport,
        processExecPolicies: [{ plugin: "deploy-policy", policy: "prod-freeze", role: "restrict" }],
      }),
    );

    expect(result.deniedResult).toBeUndefined();
    expect(result.pendingResult).toBeUndefined();
  });
});
