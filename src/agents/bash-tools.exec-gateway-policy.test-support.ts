import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type {
  ExecAllowlistEntry,
  ExecApprovalsDefaults,
  ExecApprovalsFile,
  ExecAsk,
  ExecCommandSegment,
  ExecSecurity,
  ExecSegmentSatisfiedBy,
} from "../infra/exec-approvals.js";
import { planShellAuthorization } from "../infra/exec-authorization-plan.js";
import type { ExecAuthorizationPlan } from "../infra/exec-authorization-plan.js";
import { buildAuthorizedShellCommandFromPlan } from "../infra/exec-authorization-render.js";
import type { ExecApprovalFollowupOutcome } from "./bash-tools.exec-result.types.js";
type MockAllowlistSegment = Omit<ExecCommandSegment, "raw"> & { raw?: string };
export type MockAllowlistResult = {
  allowlistMatches: unknown[];
  analysisOk: boolean;
  allowlistSatisfied: boolean;
  segments: MockAllowlistSegment[];
  segmentAllowlistEntries: unknown[];
  segmentSatisfiedBy?: ExecSegmentSatisfiedBy[];
  authorizationPlan?: ExecAuthorizationPlan;
};
export type MockExecHostApprovalContext = {
  approvals: {
    allowlist: ExecAllowlistEntry[];
    file: ExecApprovalsFile;
    agent?: Required<ExecApprovalsDefaults>;
  };
  hostSecurity: ExecSecurity;
  hostAsk: ExecAsk;
  askFallback?: ExecSecurity;
};

export const INLINE_EVAL_HIT = {
  executable: "python3",
  normalizedExecutable: "python3",
  flag: "-c",
  argv: ["python3", "-c", "print(1)"],
};

export function exactCommandMarker(command: string): string {
  return `=command:${crypto.createHash("sha256").update(command.trim()).digest("hex").slice(0, 16)}`;
}

export async function requireAuthorizationPlan(
  params: Parameters<typeof planShellAuthorization>[0],
) {
  const authorizationPlan = await planShellAuthorization(params);
  if (!authorizationPlan.ok) {
    throw new Error(authorizationPlan.reason);
  }
  return authorizationPlan;
}

export async function planAllowlistedNodeVersion() {
  const command = "node --version";
  const authorizationPlan = await requireAuthorizationPlan({ command, env: process.env });
  const segments = authorizationPlan.groups.flatMap((group) =>
    group.candidates.map((candidate) => candidate.sourceSegment),
  );
  const enforced = buildAuthorizedShellCommandFromPlan({
    plan: authorizationPlan,
    mode: "enforced",
    segmentSatisfiedBy: ["allowlist"],
  });
  if (!enforced.ok) {
    throw new Error(enforced.reason);
  }
  return { command, authorizationPlan, segments, enforcedCommand: enforced.command };
}

export const completedOutcome = (aggregated = "done"): ExecApprovalFollowupOutcome => ({
  status: "completed",
  exitCode: 0,
  timedOut: false,
  aggregated,
});

export async function withLoginShellScript(
  mockAllowlist: (overrides: Partial<MockAllowlistResult>) => void,
  run: (workdir: string, script: string) => Promise<void>,
) {
  const workdir = fs.mkdtempSync(path.join(os.tmpdir(), "openclaw-gateway-login-script-"));
  const script = path.join(workdir, "report.sh");
  try {
    fs.writeFileSync(script, "#!/bin/sh\necho report\n", { mode: 0o755 });
    mockAllowlist({
      segments: [{ resolution: null, argv: ["/bin/bash", "-lc", "./report.sh"] }],
      segmentSatisfiedBy: [],
    });
    await run(workdir, script);
  } finally {
    fs.rmSync(workdir, { recursive: true, force: true });
  }
}

export function buildHostPolicy(
  overrides: Partial<MockExecHostApprovalContext> = {},
): MockExecHostApprovalContext {
  return {
    approvals: { allowlist: [], file: { version: 1, agents: {} } },
    hostSecurity: "allowlist",
    hostAsk: "off",
    askFallback: "deny",
    ...overrides,
  };
}
export function buildAllowlist(overrides: Partial<MockAllowlistResult> = {}): MockAllowlistResult {
  return {
    allowlistMatches: [],
    analysisOk: true,
    allowlistSatisfied: false,
    segments: [],
    segmentAllowlistEntries: [],
    ...overrides,
  };
}
