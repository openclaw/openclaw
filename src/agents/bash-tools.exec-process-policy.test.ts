import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { validateConfigObject } from "../config/validation.js";
import { createTestApprovalManager } from "../gateway/exec-approval-manager.test-support.js";
import { commitExecAuthorizationLocked } from "../infra/exec-approvals.js";
import type { ProcessExecAuditEvent } from "../infra/process-exec-policy-types.js";
import { createEmptyPluginRegistry } from "../plugins/registry-empty.js";
import { revokePluginRecord } from "../plugins/registry-lifecycle.js";
import type { PluginRegistry } from "../plugins/registry-types.js";
import { getActivePluginRegistry, setActivePluginRegistry } from "../plugins/runtime.js";
import { createPluginRecord } from "../plugins/status.test-helpers.js";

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
    sendExecApprovalFollowupResult: vi.fn(async () => {}),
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
import { createExecTool } from "./bash-tools.exec-run.js";

const tempDirs: string[] = [];
const originalRegistry = getActivePluginRegistry();

function activatePolicies(registry: PluginRegistry) {
  const ids = new Set(registry.trustedToolPolicies.map((entry) => entry.pluginId));
  registry.plugins = Array.from(ids, (id) => createPluginRecord({ id, source: "runtime" }));
  setActivePluginRegistry(registry);
}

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
    activatePolicies(registry);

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
    const auditReady = Promise.withResolvers<void>();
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
            auditReady.resolve();
          },
        },
      },
    ];
    activatePolicies(registry);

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

    await auditReady.promise;
    expect(observed).toHaveLength(1);
    expect(observed[0]?.decision).toBe("deny");
    expect(observed[0]?.bindingLevel).toBe("command-only");
    expect(observed[0]?.reasonCode).toBe("policy-denied");
    expect(JSON.stringify(observed)).not.toContain("prod freeze active");
  });

  it("stops built-in allowlist denials before running restrict policies while still auditing observe", async () => {
    const workdir = await createTempDir();
    const observed: ProcessExecAuditEvent[] = [];
    const auditReady = Promise.withResolvers<void>();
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
            auditReady.resolve();
          },
        },
      },
    ];
    activatePolicies(registry);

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
    await auditReady.promise;
    expect(observed).toHaveLength(1);
    expect(observed[0]?.decision).toBe("deny");
  });

  it("checks restrictions before committing an auto-review allow-once", async () => {
    const registry = createEmptyPluginRegistry();
    const evaluate = vi.fn(() => ({ kind: "deny" as const, reason: "review on hold" }));
    registry.trustedToolPolicies = [
      {
        pluginId: "guard",
        source: "runtime",
        policy: { target: "process.exec", id: "hold", description: "review", evaluate },
      },
    ];
    activatePolicies(registry);
    const autoReviewer = vi.fn<NonNullable<ProcessGatewayAllowlistParams["autoReviewer"]>>(
      async () => ({
        decision: "allow-once",
        risk: "low",
        rationale: "version check",
        userAuthorization: "high",
      }),
    );
    vi.mocked(commitExecAuthorizationLocked).mockClear();
    const result = await processGatewayAllowlist(
      makeParams(await createTempDir(), {
        command: "node --version",
        security: "allowlist",
        ask: "on-miss",
        autoReview: true,
        autoReviewer,
        processExecPolicies: [{ plugin: "guard", policy: "hold", role: "restrict" }],
      }),
    );
    expect(autoReviewer).toHaveBeenCalledTimes(1);
    expect(evaluate).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ proposedOutcome: "allow" }),
    );
    expect(JSON.stringify(result.deniedResult)).toContain("review on hold");
    expect(commitExecAuthorizationLocked).not.toHaveBeenCalled();
  });

  it.each(["auto-review", "ask-fallback"] as const)(
    "defers the %s audit until final admission and records one late refusal",
    async (source) => {
      const registry = createEmptyPluginRegistry();
      const observed: ProcessExecAuditEvent[] = [];
      const final = Promise.withResolvers<void>();
      registry.trustedToolPolicies.push({
        pluginId: "audit",
        source: "runtime",
        policy: {
          id: "log",
          description: "audit",
          target: "process.exec",
          observe(event) {
            observed.push(event);
            final.resolve();
          },
        },
      });
      activatePolicies(registry);
      const automatic = source === "auto-review";
      vi.mocked(commitExecAuthorizationLocked).mockClear();
      const result = await processGatewayAllowlist(
        makeParams(await createTempDir(), {
          command: "node --version",
          security: automatic ? "allowlist" : "full",
          ask: automatic ? "on-miss" : "always",
          autoReview: automatic,
          approvalTransport: {
            observeToolAttempts: false,
            bindExecution: vi.fn(),
            assertExecution: vi.fn(),
            review: async () => ({
              decision: "allow-once",
              risk: "low",
              rationale: "version check",
              userAuthorization: "high",
            }),
            request: async ({ id }) => ({
              id,
              expiresAtMs: Date.now() + 60000,
              finalDecision: null,
            }),
            waitDecision: vi.fn(),
          },
          processExecPolicies: [{ plugin: "audit", policy: "log", role: "observe" }],
        }),
      );
      expect(commitExecAuthorizationLocked).toHaveBeenCalledWith(
        expect.objectContaining({
          authorization: expect.objectContaining({ source }),
        }),
      );
      expect(result.settleLaunch).toBeTypeOf("function");
      expect(observed).toEqual([]);
      result.settleLaunch?.("binding-changed");
      result.settleLaunch?.("admitted");
      await final.promise;
      expect(observed).toEqual([
        expect.objectContaining({
          stage: "final",
          decision: "deny",
          reasonCode: "binding-changed",
        }),
      ]);
    },
  );

  it.each([false, true])(
    "retains abstaining restrictions through the spawn guard (bypass: %s)",
    async (bypassApprovals) => {
      const registry = createEmptyPluginRegistry();
      const evaluate = vi.fn(() => ({ kind: "abstain" as const }));
      registry.trustedToolPolicies.push({
        pluginId: "guard",
        source: "runtime",
        policy: { id: "check", target: "process.exec", description: "review", evaluate },
      });
      activatePolicies(registry);
      const [owner] = registry.plugins;
      if (!owner) {
        throw new Error("missing policy owner");
      }
      const result = await processGatewayAllowlist(
        makeParams(await createTempDir(), {
          bypassApprovals,
          processExecPolicies: [{ plugin: "guard", policy: "check", role: "restrict" }],
        }),
      );
      expect(result.assertCurrent).toBeTypeOf("function");
      expect(() => result.assertCurrent?.()).not.toThrow();
      revokePluginRecord(registry, owner);
      expect(() => result.assertCurrent?.()).toThrow("selected process policy");
      expect(evaluate).toHaveBeenCalledOnce();
    },
  );

  it("merges stacked restrict asks into one manager record and blocks full fallback on expiry", async (context) => {
    const workdir = await createTempDir();
    const command = "git log -n 5 | head -n 3";
    const manager = createTestApprovalManager(context);
    const requested = Promise.withResolvers<string>();
    const register = vi.spyOn(manager, "register");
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
    activatePolicies(registry);

    const approvalTransport = {
      observeToolAttempts: false,
      bindExecution: vi.fn(),
      assertExecution: vi.fn(),
      review: vi.fn(),
      request: vi.fn(async (req: { id: string; warningText?: string }) => {
        const record = manager.create({ command }, 60_000, req.id);
        await manager.register(record, 60_000);
        return { id: req.id, expiresAtMs: record.expiresAtMs };
      }),
      waitDecision: vi.fn(async ({ id }: { id: string }) => {
        const decision = manager.awaitDecision(id);
        if (!decision) {
          throw new Error("approval not registered");
        }
        requested.resolve(id);
        return { decision: await decision };
      }),
    };

    const pending = processGatewayAllowlist(
      makeParams(workdir, {
        command,
        security: "full",
        ask: "off",
        bypassApprovals: true,
        approvalTransport,
        processExecPolicies: [
          { plugin: "deploy-policy", policy: "prod-freeze", role: "restrict" },
          { plugin: "workspace-guard", policy: "pipe-review", role: "restrict" },
        ],
      }),
    );

    const id = await Promise.race([
      requested.promise,
      pending.then(() => {
        throw new Error("Stacked restrictions returned before the operator decision");
      }),
    ]);
    expect(register).toHaveBeenCalledTimes(1);
    const record = await manager.getSnapshot(id);
    expect(record?.id).toBe(id);
    expect(record?.resolvedAtMs).toBeUndefined();
    expect(await manager.expire(id)).toBe(true);
    const result = await pending;
    expect(await manager.getSnapshot(id)).toMatchObject({
      status: "expired",
      terminalReason: "timeout",
    });
    expect(approvalTransport.waitDecision).toHaveBeenCalledTimes(1);
    expect(result.deniedResult).toBeDefined();
    expect(JSON.stringify(result.deniedResult)).toContain("approval-timeout");
    expect(approvalTransport.request).toHaveBeenCalledTimes(1);
    const warning = approvalTransport.request.mock.calls[0]?.[0].warningText;
    expect(warning).toContain("deploy-policy/prod-freeze: release freeze check");
    expect(warning).toContain("workspace-guard/pipe-review: literal pipe review");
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
    activatePolicies(registry);

    const approvalTransport = {
      observeToolAttempts: false,
      bindExecution: vi.fn(),
      assertExecution: vi.fn(),
      review: vi.fn(),
      request: vi.fn(async (req: { id: string }) => ({
        id: req.id,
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

    expect(approvalTransport.waitDecision).toHaveBeenCalledTimes(1);
    expect(result.deniedResult).toBeUndefined();
    expect(result.pendingResult).toBeUndefined();
  });

  it("keeps observe-only bypass off the synchronous path and emits terminal audits for in-turn approval and early headless denial", async () => {
    const workdir = await createTempDir();
    const observed: ProcessExecAuditEvent[] = [];
    const registry = createEmptyPluginRegistry();
    registry.trustedToolPolicies = [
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
    activatePolicies(registry);

    const observeOnlyResult = await processGatewayAllowlist(
      makeParams(workdir, {
        command: "ls -la",
        bypassApprovals: true,
        processExecPolicies: [{ plugin: "audit-logger", policy: "exec-audit", role: "observe" }],
      }),
    );
    expect(observeOnlyResult.deniedResult).toBeUndefined();
    expect(observed).toHaveLength(0);
    expect(observeOnlyResult.settleLaunch).toBeTypeOf("function");
    observeOnlyResult.settleLaunch?.("admitted");
    await vi.waitFor(() => {
      expect(observed).toHaveLength(1);
    });
    expect(observed[0]?.decision).toBe("allow");

    const headlessResult = await processGatewayAllowlist(
      makeParams(workdir, {
        command: "ls -la",
        security: "full",
        ask: "always",
        nonInteractiveApproval: true,
        processExecPolicies: [{ plugin: "audit-logger", policy: "exec-audit", role: "observe" }],
      }),
    );
    expect(headlessResult.deniedResult).toBeDefined();
    await vi.waitFor(() => {
      expect(observed).toHaveLength(2);
    });
    expect(observed[1]?.decision).toBe("deny");
    expect(observed[1]?.reasonCode).toBe("non-interactive-approval");
  });

  it("uses the session agent's validated policies for Gateway execution", async () => {
    const config = validateConfigObject({
      agents: {
        entries: {
          ops: {
            tools: {
              exec: { policies: [{ plugin: "guard", policy: "review", role: "restrict" }] },
            },
          },
        },
      },
    });
    if (!config.ok) {
      throw new Error(JSON.stringify(config.issues));
    }
    const evaluate = vi.fn(() => ({ kind: "deny" as const, reason: "maintenance" }));
    const registry = createEmptyPluginRegistry();
    registry.trustedToolPolicies = [
      {
        pluginId: "guard",
        source: "runtime",
        policy: { target: "process.exec", id: "review", description: "review", evaluate },
      },
    ];
    activatePolicies(registry);
    const tool = createExecTool({
      config: config.config,
      host: "gateway",
      sessionKey: "agent:ops:main",
      security: "full",
      ask: "off",
      bypassHostApprovalFloors: true,
      cwd: await createTempDir(),
    });
    const result = await tool.execute("exec-test", { command: "printf ready" });
    expect(evaluate).toHaveBeenCalledWith(
      expect.objectContaining({ agentId: "ops" }),
      expect.objectContaining({ role: "restrict" }),
    );
    expect(JSON.stringify(result)).toContain("maintenance");
  });

  for (const mode of ["blocking", "detached"] as const) {
    it(`correlates ${mode} approval with the manager decision and emits one final outcome`, async (context) => {
      const manager = createTestApprovalManager(context);
      const stages = {
        pending: Promise.withResolvers<void>(),
        final: Promise.withResolvers<void>(),
      };
      const observed: ProcessExecAuditEvent[] = [];
      const registry = createEmptyPluginRegistry();
      registry.trustedToolPolicies = [
        {
          pluginId: "audit",
          source: "runtime",
          policy: {
            target: "process.exec",
            id: "log",
            description: "audit",
            observe: (event) => {
              observed.push(event);
              stages[event.stage].resolve();
            },
          },
        },
      ];
      activatePolicies(registry);
      const workdir = await createTempDir();
      const command = "printf ready";
      let approvalId = "";
      let waiting: ReturnType<typeof manager.register> | undefined;
      const approvalTransport = {
        observeToolAttempts: false,
        bindExecution: vi.fn(),
        assertExecution: vi.fn(),
        review: vi.fn(),
        request: async ({ id }: { id: string }) => {
          approvalId = id;
          const record = manager.create({ command }, 60_000, id);
          waiting = manager.register(record, 60_000);
          await waiting;
          return { id, expiresAtMs: record.expiresAtMs, hasAlternateDeliveryRoute: true as const };
        },
        waitDecision: async () => {
          if (!waiting) {
            throw new Error("approval not registered");
          }
          const decision = await (await waiting).decision;
          if (decision === "allow-once" && !(await manager.consumeAllowOnce(approvalId))) {
            throw new Error("approval not consumed");
          }
          return { decision };
        },
      };
      const pending = processGatewayAllowlist(
        makeParams(workdir, {
          command,
          security: "full",
          ask: "always",
          approvalTransport,
          approvalFollowupMode: mode === "detached" ? "direct" : undefined,
          processExecPolicies: [{ plugin: "audit", policy: "log", role: "observe" }],
        }),
      );
      await stages.pending.promise;
      expect(observed.map((event) => event.stage)).toEqual(["pending"]);
      expect(observed[0]?.decision).toBe("ask");
      if (mode === "detached") {
        expect((await pending).pendingResult).toBeDefined();
      }
      const decision = mode === "blocking" ? "allow-once" : "deny";
      expect(await manager.resolve(approvalId, decision, "operator")).toBe(true);
      const result = await pending;
      if (mode === "blocking") {
        expect(await result.revalidateBeforeExecution?.()).toBeUndefined();
        result.assertCurrent?.();
        expect(observed.map((event) => event.stage)).toEqual(["pending"]);
        expect(result.settleLaunch).toBeTypeOf("function");
        result.settleLaunch?.("admitted");
        result.settleLaunch?.("spawn-failed");
      }
      await stages.final.promise;
      expect(observed).toHaveLength(2);
      expect(observed[1]).toMatchObject({
        requestId: observed[0]?.requestId,
        subjectDigest: observed[0]?.subjectDigest,
        stage: "final",
        decision: mode === "blocking" ? "allow" : "deny",
      });
      if (mode === "blocking") {
        expect(result.deniedResult).toBeUndefined();
        expect(await manager.consumeAllowOnce(approvalId)).toBe(false);
        expect(commitExecAuthorizationLocked).toHaveBeenCalledWith(
          expect.objectContaining({
            authorization: expect.objectContaining({ source: "explicit-approval" }),
          }),
        );
      }
    });
  }

  it("preserves mutable-file binding failures instead of substituting an empty binding on restrict ask", async () => {
    const workdir = await createTempDir();
    const observed: ProcessExecAuditEvent[] = [];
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
            expect(subject.bindingLevel).toBe("dynamic");
            return { kind: "ask", reason: "dynamic command needs review" };
          },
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
    activatePolicies(registry);

    const request = vi.fn();
    const result = await processGatewayAllowlist(
      makeParams(workdir, {
        command: "echo $(date)",
        security: "full",
        ask: "off",
        bypassApprovals: true,
        approvalTransport: {
          observeToolAttempts: false,
          bindExecution: vi.fn(),
          assertExecution: vi.fn(),
          review: vi.fn(),
          request,
          waitDecision: vi.fn(),
        },
        processExecPolicies: [
          { plugin: "deploy-policy", policy: "prod-freeze", role: "restrict" },
          { plugin: "audit-logger", policy: "exec-audit", role: "observe" },
        ],
      }),
    );

    expect(request).not.toHaveBeenCalled();
    expect(result.deniedResult).toBeDefined();
    expect(JSON.stringify(result.deniedResult)).toContain("SYSTEM_RUN_DENIED");
    await vi.waitFor(() => {
      expect(observed).toHaveLength(1);
    });
    expect(observed[0]?.decision).toBe("deny");
    expect(observed[0]?.reasonCode).toBe("binding-unavailable");
  });
});
