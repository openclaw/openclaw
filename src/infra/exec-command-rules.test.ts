import fs from "node:fs";
import path from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { createExecApprovalPolicySnapshot } from "./exec-approvals-allow-always.js";
import { applyExecAuthorizationCommit } from "./exec-approvals-authorization.kernel.js";
import type { ExecAuthorizationCommitInput } from "./exec-approvals-contracts.js";
import type { ExecApprovalsFile } from "./exec-approvals-core.js";
import { applyExecApprovalsUpdate } from "./exec-approvals-mutation.kernel.js";
import { resolveExecApprovalsFromFileInternal } from "./exec-approvals-resolver.js";
import type { ExecCommandRule } from "./exec-approvals.types.js";
import { analyzeArgvCommand } from "./exec-argv-analysis.js";
import type { ExecCommandAnalysis } from "./exec-command-analysis-types.js";
import { evaluateExecCommandRules } from "./exec-command-rules.js";

const executable = fs.realpathSync(process.execPath);
const human: ExecCommandRule = {
  id: "human-send",
  pattern: executable,
  argvPrefix: ["send"],
  action: "require-human-approval",
};
const denied: ExecCommandRule = { ...human, id: "deny-send", action: "deny" };
let analysis: ExecCommandAnalysis;
beforeAll(async () => {
  analysis = await analyzeArgvCommand({ argv: [process.execPath, "send", "recipient"] });
});

function decide(rules: ExecCommandRule[], parsed = analysis) {
  return evaluateExecCommandRules({
    rules,
    analysisOk: parsed.ok,
    segments: parsed.segments,
  });
}

describe("exec command rule matching", () => {
  it("leaves unknown commands alone when no exceptions are configured", () => {
    expect(decide([], { ok: false, segments: [] }).action).toBeUndefined();
  });

  it("matches the resolved executable and literal argument prefix", () => {
    expect(decide([human])).toEqual({
      action: "require-human-approval",
      ruleIds: ["human-send"],
    });
    expect(decide([{ ...human, argvPrefix: ["sender"] }]).action).toBeUndefined();
    expect(decide([{ ...human, pattern: executable + "-other" }]).action).toBeUndefined();
  });

  it("matches a resolved basename even when invoked by an absolute path", () => {
    expect(decide([{ ...human, pattern: path.basename(executable) }]).action).toBe(
      "require-human-approval",
    );
  });

  it("does not collapse empty or whitespace-only argv tokens into a prefix match", async () => {
    for (const token of ["", " ", "\t"]) {
      const parsed = await analyzeArgvCommand({ argv: [process.execPath, token, "send"] });
      expect(decide([human], parsed).action).toBeUndefined();
      expect(decide([{ ...human, argvPrefix: [token, "send"] }], parsed).action).toBe(
        "require-human-approval",
      );
    }
  });

  it("gives hard denial precedence regardless of rule ordering", () => {
    for (const rules of [
      [human, denied],
      [denied, human],
    ]) {
      expect(decide(rules).action).toBe("deny");
    }
  });

  it("checks later command segments and preserves known denial in incomplete analysis", async () => {
    const first = await analyzeArgvCommand({ argv: [process.execPath, "read"] });
    expect(
      decide([denied], { ok: true, segments: [...first.segments, ...analysis.segments] }).action,
    ).toBe("deny");
    expect(decide([denied], { ...analysis, ok: false }).action).toBe("deny");
  });

  it("requires review for unknown analysis and unresolved executable identity", () => {
    expect(decide([human], { ok: false, segments: [] }).action).toBe("require-human-approval");
    expect(
      decide([human], {
        ok: true,
        segments: [{ raw: "missing", argv: ["missing"], resolution: null }],
      }).action,
    ).toBe("require-human-approval");
  });

  it("accumulates host, wildcard and agent restrictions without narrowing them", () => {
    const policy: ExecApprovalsFile = {
      version: 2,
      commandRules: [denied],
      agents: { "*": { commandRules: [human] }, main: { commandRules: [] } },
    };
    const resolved = resolveExecApprovalsFromFileInternal({ file: policy, agentId: "main" });
    expect(resolved.commandRules).toEqual([denied, human]);
    expect(decide(resolved.commandRules ?? []).action).toBe("deny");
  });
});

describe("authoritative command-rule commit", () => {
  const policy = (rule = human): ExecApprovalsFile => ({
    version: 2,
    defaults: { security: "full", ask: "off", askFallback: "full" },
    commandRules: [rule],
  });

  function input(
    file: ExecApprovalsFile,
    source: ExecAuthorizationCommitInput["authorization"]["source"],
  ): ExecAuthorizationCommitInput {
    return {
      agentId: "main",
      command: "synthetic send",
      matches: [],
      authorization: {
        source,
        security: "full",
        ask: "always",
        bypassHostApprovalFloors: true,
        allowlistSatisfied: true,
        policySnapshot: createExecApprovalPolicySnapshot({ file, agentId: "main" }),
        commandAnalysis: { analysisOk: analysis.ok, segments: analysis.segments },
      },
    };
  }

  it.each(["current-policy", "ask-fallback", "auto-review"] as const)(
    "does not let %s satisfy a human-required exception",
    (source) => {
      const file = policy();
      expect(() => applyExecAuthorizationCommit(file, input(file, source))).toThrow(
        "one-shot human approval",
      );
    },
  );

  it("allows an explicit one-shot approval but refuses durable grant creation", () => {
    const file = policy();
    const request = input(file, "explicit-approval");
    expect(applyExecAuthorizationCommit(file, request)).toBeNull();
    expect(() =>
      applyExecAuthorizationCommit(file, {
        ...request,
        allowAlwaysDecision: { kind: "patterns", patterns: [{ pattern: executable }] },
      }),
    ).toThrow("one-shot human approval");
  });

  it("never lets an explicit approval override a hard deny", () => {
    const file = policy(denied);
    expect(() => applyExecAuthorizationCommit(file, input(file, "explicit-approval"))).toThrow(
      "denied by configured command rule",
    );
  });

  it("refuses native/plugin commits that cannot prove command analysis", () => {
    const file = policy();
    const request = input(file, "explicit-approval");
    delete request.authorization.commandAnalysis;
    expect(() => applyExecAuthorizationCommit(file, request)).toThrow(
      "evaluation is unavailable or changed",
    );
  });

  it("refuses a policy change after approval instead of reusing its permission", () => {
    const file = policy();
    const request = input(file, "explicit-approval");
    expect(() => applyExecAuthorizationCommit(policy(denied), request)).toThrow(
      "changed before execution",
    );
  });

  it("leaves the legacy full-mode commit valid without command rules", () => {
    expect(
      applyExecAuthorizationCommit(
        { version: 1 },
        {
          agentId: "main",
          command: "legacy",
          matches: [],
          authorization: {
            source: "current-policy",
            security: "full",
            ask: "off",
            allowlistSatisfied: false,
          },
        },
      ),
    ).toBeNull();
  });
});

describe("command-rule policy writer compatibility", () => {
  const file: ExecApprovalsFile = { version: 2, commandRules: [human] };

  it("rejects an old writer that preserves version 2 but drops unknown rule fields", () => {
    expect(() => applyExecApprovalsUpdate(file, { kind: "replace", file: { version: 2 } })).toThrow(
      "command-rules-aware writer",
    );
  });

  it("rejects a version downgrade even from a rules-aware writer", () => {
    expect(() =>
      applyExecApprovalsUpdate(file, {
        kind: "replace",
        file: { version: 1 },
        commandRulesVersion: 1,
      }),
    ).toThrow("cannot be downgraded");
  });

  it("permits an explicit rules-aware edit and preserves unrelated policy", () => {
    const next: ExecApprovalsFile = { ...file, defaults: { ask: "always" } };
    expect(
      applyExecApprovalsUpdate(file, {
        kind: "replace",
        file: next,
        commandRulesVersion: 1,
      }),
    ).toMatchObject(next);
  });
});
