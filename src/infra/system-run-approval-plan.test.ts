import { describe, expect, it } from "vitest";
import { normalizeSystemRunApprovalPlan } from "./system-run-approval-plan.js";

describe("normalizeSystemRunApprovalPlan", () => {
  it("preserves an identity-only executable binding without a sha256", () => {
    const plan = {
      argv: ["/bin/sh", "-c", "'/bin/ls'"],
      cwd: null,
      commandText: "/bin/sh -c /bin/ls",
      transportCommandText: "/bin/sh -c '/bin/ls'",
      transportShellPayload: "/bin/ls",
      executableBinding: {
        commands: [["/bin/ls"]],
        operands: [
          {
            kind: "identity",
            argv: ["/bin/ls"],
            snapshot: { argvIndex: 0, path: "/usr/bin/ls" },
            executable: true,
            invocationPath: "/bin/ls",
          },
        ],
      },
    };
    expect(normalizeSystemRunApprovalPlan(plan)).toEqual({
      ...plan,
      commandPreview: null,
      agentId: null,
      sessionKey: null,
      mutableFileOperand: undefined,
    });
  });

  it("still requires sha256 for mutable executable bindings", () => {
    const plan = {
      argv: ["/tmp/tool"],
      cwd: null,
      commandText: "/tmp/tool",
      executableBinding: {
        commands: [["/tmp/tool"]],
        operands: [
          {
            kind: "mutable",
            argv: ["/tmp/tool"],
            snapshot: { argvIndex: 0, path: "/tmp/tool" },
            executable: true,
            invocationPath: "/tmp/tool",
          },
        ],
      },
    };
    expect(normalizeSystemRunApprovalPlan(plan)).toBeNull();
  });
});
