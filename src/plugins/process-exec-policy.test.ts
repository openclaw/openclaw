import { setImmediate } from "node:timers/promises";
import { afterEach, assert, describe, expect, expectTypeOf, it, vi } from "vitest";
import { observeAgentRunApprovalWait } from "../agents/agent-run-approval-wait.js";
import {
  onAgentEventForRun,
  resetAgentEventsForTest,
  type AgentEventPayload,
} from "../infra/agent-events.js";
import { prepareExecApprovalPresentation } from "../infra/approval-presentation.js";
import {
  sanitizeExecApprovalDisplayText,
  sanitizeExecApprovalWarningText,
} from "../infra/exec-approval-text-sanitize.js";
import type {
  ProcessExecAuditEvent,
  ProcessExecRestrictEvaluation,
  ProcessExecutionSubjectV1,
} from "../infra/process-exec-policy-types.js";
import type { PluginTrustedProcessExecPolicyRegistration } from "./host-hooks.js";
import {
  dispatchProcessExecAudit,
  evaluateProcessExecRestrictPolicies,
} from "./process-exec-policy.js";
import { projectPluginContributions } from "./registry-contributions.js";
import { createEmptyPluginRegistry } from "./registry-empty.js";
import { markPluginRegistryRetired, revokePluginRecord } from "./registry-lifecycle.js";
import { registrationFixture } from "./registry-registration.test-support.js";
import type { PluginRecord, PluginRegistry } from "./registry-types.js";
import { getActivePluginRegistry, setActivePluginRegistry } from "./runtime.js";
import { createPluginRecord } from "./status.test-helpers.js";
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

const originalRegistry = getActivePluginRegistry();

afterEach(() => {
  setActivePluginRegistry(originalRegistry ?? createEmptyPluginRegistry());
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

  it.each([
    ["first", "one", true],
    ["first", "two", false],
    ["second", "one", false],
  ] as const)(
    "limits durable approvals by owner %s and scope %s",
    async (owner, target, compatible) => {
      const registry = createEmptyPluginRegistry();
      const scopes = [
        ["first", "one"],
        [owner, target],
      ] as const;
      registry.trustedToolPolicies = scopes.map(([pluginId, scope], index) => ({
        pluginId,
        source: "runtime",
        policy: {
          id: String(index),
          description: "scope",
          evaluate: () => ({
            requireApproval: {
              title: "review",
              description: "review",
              scope: { kind: "external-post", visibility: "public", target: scope },
              allowedDecisions: ["allow-once", "allow-always", "deny"],
            },
          }),
        },
      }));
      const result = await runTrustedToolPolicies(
        { toolName: "read", params: {} },
        { toolName: "read" },
        { registry },
      );
      expect(result?.requireApproval?.pluginId).toBe(owner === "first" ? "first" : "openclaw");
      expect(result?.requireApproval?.allowedDecisions?.includes("allow-always")).toBe(compatible);
      expect(result?.requireApproval?.scope).toEqual(
        compatible ? { kind: "external-post", visibility: "public", target: "one" } : undefined,
      );
    },
  );

  it("bounds merged requireApproval text, normalizes default timeout/decisions, and isolates onResolution callbacks", async () => {
    const onRes2 = vi.fn();
    const onRes3 = vi.fn();
    const registry = createEmptyPluginRegistry();
    registry.trustedToolPolicies = [
      {
        pluginId: "policy-default-timeout",
        source: "runtime",
        policy: {
          id: "default-timeout",
          description: "default timeout policy",
          evaluate: () => ({
            requireApproval: {
              title: "T".repeat(120),
              description: "A".repeat(400),
              onResolution: () => {
                throw new Error("first callback exploded");
              },
            },
          }),
        },
      },
      {
        pluginId: "policy-long-timeout",
        source: "runtime",
        policy: {
          id: "long-timeout",
          description: "longer timeout policy",
          evaluate: () => ({
            requireApproval: {
              title: "Policy 2",
              description: "B".repeat(400),
              timeoutMs: 180_000,
              allowedDecisions: ["allow-once", "deny"],
              onResolution: () => new Promise<void>(() => {}),
            },
          }),
        },
      },
      {
        pluginId: "policy-third",
        source: "runtime",
        policy: {
          id: "third",
          description: "third policy",
          evaluate: () => ({
            requireApproval: {
              title: "Policy 3",
              description: "Final note",
              onResolution: onRes3,
            },
          }),
        },
      },
    ];
    registry.trustedToolPolicies.push({
      pluginId: "policy-fourth",
      source: "runtime",
      policy: {
        id: "fourth",
        description: "fourth policy",
        evaluate: () => ({
          requireApproval: {
            title: "Policy 4",
            description: "Extra note",
            onResolution: onRes2,
          },
        }),
      },
    });

    const result = await runTrustedToolPolicies(
      { toolName: "read", params: { path: "README.md" } },
      { toolName: "read" },
      { registry },
    );
    expect(result?.requireApproval?.title.length).toBeLessThanOrEqual(80);
    expect(result?.requireApproval?.description.length).toBeLessThanOrEqual(512);
    expect(result?.requireApproval?.description).toContain("Policy 2: BBB");
    expect(result?.requireApproval?.description).toContain("Policy 3: Final note");
    expect(result?.requireApproval?.description).toContain("Extra note");
    expect(result?.requireApproval?.pluginId).toBe("openclaw");
    expect(result?.requireApproval?.timeoutMs).toBe(120_000);
    expect(result?.requireApproval?.allowedDecisions).toEqual(["allow-once", "deny"]);

    await result?.requireApproval?.onResolution?.("deny");
    await setImmediate();
    expect(onRes3).toHaveBeenCalledWith("deny");
    expect(onRes2).toHaveBeenCalledWith("deny");
  });

  it("budgets merged reasons in the Gateway display representation", async () => {
    const registry = createEmptyPluginRegistry();
    const space = String.fromCodePoint(160);
    const firstTitle = "Review" + (space + "file").repeat(8);
    const label = "Second" + space + "reason";
    const visibleLabel = sanitizeExecApprovalDisplayText(label);
    const requests = [
      { title: firstTitle, description: "First reason" + (space + "item").repeat(40) },
      { title: label, description: visibleLabel + ": details" + (space + "item").repeat(40) },
    ];
    registry.trustedToolPolicies = requests.map((requireApproval, index) => ({
      pluginId: "display-" + index,
      source: "runtime",
      policy: {
        id: String(index),
        description: "Check the requested file",
        evaluate: () => ({ requireApproval }),
      },
    }));
    const result = await runTrustedToolPolicies(
      { toolName: "read", params: { path: "README.md" } },
      { toolName: "read" },
      { registry },
    );
    const approval = result?.requireApproval;
    assert.isDefined(approval);
    expect(approval.title).toBe(sanitizeExecApprovalDisplayText(approval.title));
    expect(approval.description).toBe(sanitizeExecApprovalWarningText(approval.description));
    expect(approval.description.split(visibleLabel)).toHaveLength(2);
    expect(approval.description).toContain("First reason");
    expect(approval.description).toContain(visibleLabel + ": details");
    expect(
      prepareExecApprovalPresentation("plugin", approval, approval.allowedDecisions),
    ).toMatchObject({
      title: approval.title,
      description: approval.description,
      allowedDecisions: ["allow-once", "deny"],
    });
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
          // @ts-expect-error verify runtime rejection of non-restrict decision kinds
          evaluate: () => ({ kind: "allow" }),
        },
      },
    ];

    registry.plugins = registry.trustedToolPolicies.map(({ pluginId: id, source }) =>
      createPluginRecord({ id, source }),
    );
    setActivePluginRegistry(registry);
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
      isCurrent: expect.any(Function),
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

  it("requires explicit evaluator decisions and shares the deadline across restrictions", async () => {
    type Evaluator = NonNullable<PluginTrustedProcessExecPolicyRegistration["evaluate"]>;
    expectTypeOf<Evaluator>().returns.toEqualTypeOf<
      ProcessExecRestrictEvaluation | Promise<ProcessExecRestrictEvaluation>
    >();
    vi.useFakeTimers();
    try {
      const registry = createEmptyPluginRegistry();
      const second = vi.fn(() => ({ kind: "abstain" as const }));
      registry.trustedToolPolicies = [
        {
          pluginId: "guard",
          source: "runtime",
          policy: {
            target: "process.exec",
            id: "first",
            description: "first",
            evaluate: () => {
              vi.setSystemTime(Date.now() + 100);
              return { kind: "abstain" };
            },
          },
        },
        {
          pluginId: "guard",
          source: "runtime",
          policy: {
            target: "process.exec",
            id: "second",
            description: "second",
            evaluate: second,
          },
        },
      ];
      registry.plugins.push(createPluginRecord({ id: "guard", source: "runtime" }));
      setActivePluginRegistry(registry);
      const result = await evaluateProcessExecRestrictPolicies({
        policies: [
          { plugin: "guard", policy: "first", role: "restrict" },
          { plugin: "guard", policy: "second", role: "restrict" },
        ],
        subject: makeSubject(),
        proposedOutcome: "allow",
        registry,
        combinedTimeoutMs: 100,
      });
      expect(result).toMatchObject({
        decision: "deny",
        reason: expect.stringContaining("combined policy timeout"),
      });
      expect(second).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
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

    registry.plugins.push(createPluginRecord({ id: "slow-policy", source: "runtime" }));
    setActivePluginRegistry(registry);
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

  it("aborts uncooperative policies immediately", async () => {
    const runId = "run-policy-abort-test";
    const approvalWait = observeAgentRunApprovalWait({ runId });
    const controller = new AbortController();
    const uncooperativeRegistry = createEmptyPluginRegistry();
    uncooperativeRegistry.trustedToolPolicies = [
      {
        pluginId: "hanging-policy",
        source: "runtime",
        policy: {
          id: "never-resolves",
          description: "ignores abortSignal",
          target: "process.exec",
          evaluate: () => new Promise(() => {}),
        },
      },
    ];

    uncooperativeRegistry.plugins.push(
      createPluginRecord({ id: "hanging-policy", source: "runtime" }),
    );
    setActivePluginRegistry(uncooperativeRegistry);
    try {
      const pending = evaluateProcessExecRestrictPolicies({
        policies: [
          {
            plugin: "hanging-policy",
            policy: "never-resolves",
            role: "restrict",
            timeoutMs: 5_000,
          },
        ],
        subject: makeSubject(),
        proposedOutcome: "allow",
        runId,
        abortSignal: controller.signal,
        registry: uncooperativeRegistry,
      });
      await setImmediate();
      expect(approvalWait.pending).toBe(true);
      controller.abort(new Error("user cancelled turn"));
      await expect(pending).rejects.toThrow("user cancelled turn");
      expect(approvalWait.pending).toBe(false);
    } finally {
      approvalWait.dispose();
    }
  });

  function evaluateAcrossReload(
    change: (registry: PluginRegistry, owner: PluginRecord) => void,
    kind: "ask" | "abstain" = "abstain",
  ) {
    const registry = createEmptyPluginRegistry();
    const owner = createPluginRecord({ id: "reload-policy" });
    registry.plugins.push(owner, createPluginRecord({ id: "sibling" }));
    const evaluate = vi.fn(() => {
      change(registry, owner);
      return { kind };
    });
    registry.trustedToolPolicies.push({
      pluginId: owner.id,
      source: owner.source,
      policy: { target: "process.exec", id: "check", description: "check", evaluate },
    });
    setActivePluginRegistry(registry);
    const pending = evaluateProcessExecRestrictPolicies({
      policies: [{ plugin: owner.id, policy: "check", role: "restrict" }],
      subject: makeSubject(),
      proposedOutcome: "allow",
    });
    return { pending, evaluate };
  }

  it.each(["abstain", "ask"] as const)("keeps %s when only a sibling is replaced", async (kind) => {
    const { pending, evaluate } = evaluateAcrossReload((registry, owner) => {
      const next = createEmptyPluginRegistry();
      next.plugins.push(owner, createPluginRecord({ id: "sibling" }));
      projectPluginContributions(registry, owner, next);
      setActivePluginRegistry(next);
    }, kind);
    await expect(pending).resolves.toMatchObject({
      decision: kind,
      policyIds: ["reload-policy/check"],
    });
    expect(evaluate).toHaveBeenCalledTimes(1);
  });

  it.each(["unload", "replace owner", "replace registration", "revoke", "retire", "disable"])(
    "blocks a restriction that loses its binding during evaluation: %s",
    async (change) => {
      const { pending, evaluate } = evaluateAcrossReload((registry, owner) => {
        switch (change) {
          case "unload":
            setActivePluginRegistry(createEmptyPluginRegistry());
            break;
          case "replace owner":
            registry.plugins[0] = createPluginRecord({ id: owner.id });
            break;
          case "replace registration":
            registry.trustedToolPolicies = registry.trustedToolPolicies.map((entry) => ({
              ...entry,
            }));
            break;
          case "revoke":
            revokePluginRecord(registry, owner);
            break;
          case "retire":
            markPluginRegistryRetired(registry);
            break;
          case "disable":
            owner.enabled = false;
        }
      });
      await expect(pending).resolves.toMatchObject({
        decision: "deny",
        reason: expect.stringContaining("unloaded or reloaded"),
      });
      expect(evaluate).toHaveBeenCalledTimes(1);
    },
  );

  it.each([
    "missing",
    "ambiguous",
    "disabled",
    "revoked",
    "wrong source",
    "duplicate policy",
    "null registry",
  ])("does not invoke an unbound restriction in an explicit registry: %s", async (state) => {
    const registry = createEmptyPluginRegistry();
    const owner = createPluginRecord({ id: "guard", enabled: state !== "disabled" });
    if (state !== "missing") {
      registry.plugins.push(owner);
    }
    if (state === "ambiguous") {
      registry.plugins.push(createPluginRecord({ id: owner.id }));
    }
    const evaluate = vi.fn(() => ({ kind: "abstain" as const }));
    registry.trustedToolPolicies.push({
      pluginId: owner.id,
      source: state === "wrong source" ? `${owner.source}-other` : owner.source,
      policy: { target: "process.exec", id: "check", description: "check", evaluate },
    });
    setActivePluginRegistry(registry);
    if (state === "revoked") {
      revokePluginRecord(registry, owner);
    }
    if (state === "duplicate policy") {
      registry.trustedToolPolicies.push(...registry.trustedToolPolicies);
    }
    const result = await evaluateProcessExecRestrictPolicies({
      policies: [{ plugin: owner.id, policy: "check", role: "restrict" }],
      subject: makeSubject(),
      proposedOutcome: "allow",
      registry: state === "null registry" ? null : registry,
    });
    expect(result.decision).toBe("deny");
    expect(evaluate).not.toHaveBeenCalled();
  });

  it.each(["earlier", "later"] as const)("pins the %s policy in a stack", async (which) => {
    const registry = createEmptyPluginRegistry();
    const owner = createPluginRecord({ id: "guard" });
    registry.plugins.push(owner);
    const original = vi.fn(() => ({ kind: "abstain" as const }));
    const replacement = vi.fn(() => ({ kind: "abstain" as const }));
    const selected = {
      pluginId: owner.id,
      source: owner.source,
      policy: {
        target: "process.exec" as const,
        id: "pin",
        description: "pin",
        evaluate: original,
      },
    };
    const change = vi.fn(() => {
      selected.policy = { ...selected.policy, evaluate: replacement };
      return { kind: "abstain" as const };
    });
    registry.trustedToolPolicies.push(selected, {
      pluginId: owner.id,
      source: owner.source,
      policy: { target: "process.exec", id: "change", description: "change", evaluate: change },
    });
    setActivePluginRegistry(registry);
    const order = which === "earlier" ? ["pin", "change"] : ["change", "pin"];
    const result = await evaluateProcessExecRestrictPolicies({
      policies: order.map((policy) => ({ plugin: owner.id, policy, role: "restrict" })),
      subject: makeSubject(),
      proposedOutcome: "allow",
      registry,
    });
    expect(result.decision).toBe("deny");
    expect(change).toHaveBeenCalledOnce();
    expect(original).toHaveBeenCalledTimes(which === "earlier" ? 1 : 0);
    expect(replacement).not.toHaveBeenCalled();
  });

  it("delivers only structured audit data asynchronously despite observer failure", async () => {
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

    const validAudit = dispatchProcessExecAudit({
      policies: [
        { plugin: "audit-logger", policy: "exec-audit", role: "observe" },
        { plugin: "broken-observer", policy: "throws", role: "observe" },
      ],
      subject: makeSubject({ bindingLevel: "command-only" }),
      decision: "allow",
      registry,
    });
    expect(validAudit.stage).toBe("final");
    expect(observed).toHaveLength(0);
    await setImmediate();
    await setImmediate();
    expect(observed).toHaveLength(1);
    expect(observed[0]?.subjectDigest).toBe("sha256:1111");
    expect(observed[0]?.bindingLevel).toBe("command-only");
    expect(observed[0]).toEqual(validAudit);
  });
});
