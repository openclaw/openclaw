import { setImmediate } from "node:timers/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import { observeAgentRunApprovalWait } from "../agents/agent-run-approval-wait.js";
import {
  onAgentEventForRun,
  resetAgentEventsForTest,
  type AgentEventPayload,
} from "../infra/agent-events.js";
import {
  isRfc9562Uuid,
  type ProcessExecAuditEvent,
  type ProcessExecutionSubjectV1,
} from "../infra/process-exec-policy-types.js";
import {
  dispatchProcessExecAudit,
  evaluateProcessExecRestrictPolicies,
} from "./process-exec-policy.js";
import { createEmptyPluginRegistry } from "./registry-empty.js";
import { registrationFixture } from "./registry-registration.test-support.js";
import {
  getTrustedToolPolicyMatcherScope,
  hasTrustedToolPolicies,
  runTrustedToolPolicies,
} from "./trusted-tool-policy.js";

function makeSubject(
  overrides: Partial<ProcessExecutionSubjectV1> = {},
): ProcessExecutionSubjectV1 {
  return {
    version: 1,
    capability: "process.exec",
    requestId: "req-1",
    origin: { adapter: "gateway-exec" },
    process: { invocation: "shell", shell: "/bin/sh", command: "ls -la" },
    cwd: "/tmp",
    bindingLevel: "exact",
    riskSignals: {
      hasPipeline: false,
      hasCwdChange: false,
      hasDynamicExpansion: false,
      hasInlineEval: false,
      hasScriptOperand: false,
      hasShellStartupEnv: false,
    },
    environment: { mode: "replace", names: ["PATH"], valuesDigest: "sha256:0000" },
    subjectDigest: "sha256:1111",
    ...overrides,
  };
}

afterEach(() => {
  resetAgentEventsForTest();
});

describe("trusted-tool-policy silent-drop fix & target: process.exec", () => {
  it("merges stacked requireApproval results instead of dropping the second policy", async () => {
    const onRes1 = vi.fn();
    const onRes2 = vi.fn();
    const registry = createEmptyPluginRegistry();
    registry.trustedToolPolicies = [
      {
        pluginId: "policy-a",
        source: "runtime",
        policy: {
          id: "a",
          description: "first policy",
          evaluate: () => ({
            requireApproval: {
              title: "Policy A",
              description: "First reason",
              severity: "info",
              timeoutMs: 30_000,
              allowedDecisions: ["allow-once", "allow-always", "deny"],
              onResolution: onRes1,
            },
          }),
        },
      },
      {
        pluginId: "policy-b",
        source: "runtime",
        policy: {
          id: "b",
          description: "second policy",
          evaluate: () => ({
            requireApproval: {
              title: "Policy B",
              description: "Second reason",
              severity: "critical",
              timeoutMs: 10_000,
              allowedDecisions: ["allow-once", "deny"],
              onResolution: onRes2,
            },
          }),
        },
      },
    ];

    const result = await runTrustedToolPolicies(
      { toolName: "read", params: { path: "README.md" } },
      { toolName: "read" },
      { registry },
    );
    expect(result?.requireApproval?.description).toContain("First reason");
    expect(result?.requireApproval?.description).toContain("Policy B: Second reason");
    expect(result?.requireApproval?.severity).toBe("critical");
    expect(result?.requireApproval?.timeoutMs).toBe(10_000);
    expect(result?.requireApproval?.allowedDecisions).toEqual(["allow-once", "deny"]);

    await result?.requireApproval?.onResolution?.("allow-once");
    expect(onRes1).toHaveBeenCalledWith("allow-once");
    expect(onRes2).toHaveBeenCalledWith("allow-once");
  });

  it("ignores target: process.exec registrations during before_tool_call policy runs", async () => {
    const evaluate = vi.fn(() => ({ kind: "deny" as const }));
    const registry = createEmptyPluginRegistry();
    registry.trustedToolPolicies = [
      {
        pluginId: "exec-guard",
        source: "runtime",
        policy: {
          id: "prod-freeze",
          description: "exec policy",
          target: "process.exec",
          evaluate,
        },
      },
    ];

    expect(hasTrustedToolPolicies(registry)).toBe(false);
    expect(getTrustedToolPolicyMatcherScope(registry)).toBeUndefined();
    const res = await runTrustedToolPolicies(
      { toolName: "exec", params: { command: "ls" } },
      { toolName: "exec" },
      { registry },
    );
    expect(res).toBeUndefined();
    expect(evaluate).not.toHaveBeenCalled();
  });

  it("requires contracts.trustedToolPolicies for target: process.exec and allows observe-only policies", () => {
    const { register, registry } = registrationFixture();
    register(
      {
        id: "undeclared-exec-plugin",
        origin: "global",
        enabled: true,
        explicitlyEnabled: true,
        contracts: {},
      },
      (api) => {
        api.registerTrustedToolPolicy({
          id: "prod-freeze",
          description: "deny prod deploys",
          target: "process.exec",
          evaluate: () => ({ kind: "abstain" }),
        });
      },
    );
    expect(registry.trustedToolPolicies).toHaveLength(0);

    register(
      {
        id: "audit-logger",
        origin: "global",
        enabled: true,
        explicitlyEnabled: true,
        contracts: { trustedToolPolicies: ["exec-audit"] },
      },
      (api) => {
        api.registerTrustedToolPolicy({
          id: "exec-audit",
          description: "observe exec audit events",
          target: "process.exec",
          observe: () => {},
        });
      },
    );
    expect(registry.trustedToolPolicies).toHaveLength(1);
    expect(registry.trustedToolPolicies[0]?.policy.target).toBe("process.exec");
  });
});

describe("evaluateProcessExecRestrictPolicies & dispatchProcessExecAudit", () => {
  it("merges stacked ask reasons, lets deny win, and blocks on invalid return or missing plugin", async () => {
    const registry = createEmptyPluginRegistry();
    registry.trustedToolPolicies = [
      {
        pluginId: "deploy-policy",
        source: "runtime",
        policy: {
          id: "prod-freeze",
          description: "freeze",
          target: "process.exec",
          evaluate: () => ({ kind: "ask", reason: "release freeze active" }),
        },
      },
      {
        pluginId: "workspace-guard",
        source: "runtime",
        policy: {
          id: "pipe-review",
          description: "pipe",
          target: "process.exec",
          evaluate: () => ({ kind: "ask", reason: "review pipeline" }),
        },
      },
      {
        pluginId: "strict-blocker",
        source: "runtime",
        policy: {
          id: "hard-stop",
          description: "stop",
          target: "process.exec",
          evaluate: () => ({ kind: "deny", reason: "forbidden command" }),
        },
      },
      {
        pluginId: "bad-plugin",
        source: "runtime",
        policy: {
          id: "bad-return",
          description: "invalid",
          target: "process.exec",
          // Deliberately return an invalid non-restrict payload to verify fail-closed runtime guard.
          evaluate: () => ({ kind: "allow" }) as unknown as { kind: "abstain" },
        },
      },
    ];

    const mergedAsk = await evaluateProcessExecRestrictPolicies({
      policies: [
        { plugin: "deploy-policy", policy: "prod-freeze", role: "restrict" },
        { plugin: "workspace-guard", policy: "pipe-review", role: "restrict" },
      ],
      subject: makeSubject({ bindingLevel: "command-only" }),
      proposedOutcome: "allow",
      registry,
    });
    expect(mergedAsk).toEqual({
      decision: "ask",
      reasons: [
        "deploy-policy/prod-freeze: release freeze active",
        "workspace-guard/pipe-review: review pipeline",
      ],
      policyIds: ["deploy-policy/prod-freeze", "workspace-guard/pipe-review"],
    });

    const denyWins = await evaluateProcessExecRestrictPolicies({
      policies: [
        { plugin: "deploy-policy", policy: "prod-freeze", role: "restrict" },
        { plugin: "strict-blocker", policy: "hard-stop", role: "restrict" },
      ],
      subject: makeSubject(),
      proposedOutcome: "allow",
      registry,
    });
    expect(denyWins.decision).toBe("deny");
    if (denyWins.decision === "deny") {
      expect(denyWins.reason).toContain("forbidden command");
    }

    const invalidBlocks = await evaluateProcessExecRestrictPolicies({
      policies: [{ plugin: "bad-plugin", policy: "bad-return", role: "restrict" }],
      subject: makeSubject(),
      proposedOutcome: "allow",
      registry,
    });
    expect(invalidBlocks.decision).toBe("deny");

    const missingBlocks = await evaluateProcessExecRestrictPolicies({
      policies: [{ plugin: "missing-plugin", policy: "missing", role: "restrict" }],
      subject: makeSubject(),
      proposedOutcome: "allow",
      registry,
    });
    expect(missingBlocks.decision).toBe("deny");

    const requireExactBlocks = await evaluateProcessExecRestrictPolicies({
      policies: [
        {
          plugin: "deploy-policy",
          policy: "prod-freeze",
          role: "restrict",
          requireExactBinding: true,
        },
      ],
      subject: makeSubject({ bindingLevel: "command-only" }),
      proposedOutcome: "allow",
      registry,
    });
    expect(requireExactBlocks.decision).toBe("deny");
  });

  it("emits waiting-policy to pause turn timers without emitting waiting-approval and blocks on timeout", async () => {
    const runId = "run-policy-wait-test";
    const approvalWait = observeAgentRunApprovalWait({ runId });
    const lifecyclePhases: string[] = [];
    const unsubscribe = onAgentEventForRun(runId, (event: AgentEventPayload) => {
      if (event.stream === "lifecycle" && typeof event.data.phase === "string") {
        lifecyclePhases.push(event.data.phase);
      }
    });

    let sawPendingDuringEval = false;
    const registry = createEmptyPluginRegistry();
    registry.trustedToolPolicies = [
      {
        pluginId: "slow-policy",
        source: "runtime",
        policy: {
          id: "slow-check",
          description: "slow",
          target: "process.exec",
          evaluate: async () => {
            sawPendingDuringEval = approvalWait.pending;
            await new Promise<void>((resolve) => {
              setTimeout(resolve, 60);
            });
            return { kind: "abstain" };
          },
        },
      },
    ];

    try {
      const ok = await evaluateProcessExecRestrictPolicies({
        policies: [
          { plugin: "slow-policy", policy: "slow-check", role: "restrict", timeoutMs: 2_000 },
        ],
        subject: makeSubject(),
        proposedOutcome: "allow",
        runId,
        registry,
      });
      expect(ok.decision).toBe("abstain");
      expect(sawPendingDuringEval).toBe(true);
      expect(approvalWait.pending).toBe(false);
      expect(lifecyclePhases).toEqual(["waiting-policy", "policy-resolved"]);
      expect(lifecyclePhases).not.toContain("waiting-approval");

      const timedOut = await evaluateProcessExecRestrictPolicies({
        policies: [
          { plugin: "slow-policy", policy: "slow-check", role: "restrict", timeoutMs: 10 },
        ],
        subject: makeSubject(),
        proposedOutcome: "allow",
        runId,
        registry,
      });
      expect(timedOut.decision).toBe("deny");
      if (timedOut.decision === "deny") {
        expect(timedOut.reason).toContain("slow-policy/slow-check");
        expect(timedOut.reason).toContain("timed out");
      }
    } finally {
      unsubscribe();
      approvalWait.dispose();
    }
  });

  it("validates RFC 9562 UUID decisionRef and dispatches async observe listeners without blocking", async () => {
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
      {
        pluginId: "broken-observer",
        source: "runtime",
        policy: {
          id: "throws",
          description: "throws",
          target: "process.exec",
          observe: () => {
            throw new Error("observer crash should not block");
          },
        },
      },
    ];

    const uuidV7 = "019b7a2c-4e10-7d3a-8c1f-2a9e6d4b1f03";
    expect(isRfc9562Uuid(uuidV7)).toBe(true);
    expect(isRfc9562Uuid("not-a-uuid-proof-blob")).toBe(false);

    const validAudit = dispatchProcessExecAudit({
      policies: [
        { plugin: "audit-logger", policy: "exec-audit", role: "observe" },
        { plugin: "broken-observer", policy: "throws", role: "observe" },
      ],
      subject: makeSubject({ bindingLevel: "command-only" }),
      decision: "allow",
      decisionRef: uuidV7,
      registry,
    });
    expect(validAudit.decisionRef).toBe(uuidV7);

    const strippedAudit = dispatchProcessExecAudit({
      policies: [{ plugin: "audit-logger", policy: "exec-audit", role: "observe" }],
      subject: makeSubject(),
      decision: "deny",
      decisionRef: "raw-proof-payload-rejected",
      registry,
    });
    expect(strippedAudit.decisionRef).toBeUndefined();

    await setImmediate();
    await setImmediate();
    expect(observed).toHaveLength(2);
    expect(observed[0]?.subjectDigest).toBe("sha256:1111");
    expect(observed[0]?.bindingLevel).toBe("command-only");
    expect(observed[0]?.decisionRef).toBe(uuidV7);
  });
});
