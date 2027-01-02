import path from "node:path";
import type {
  ExecApprovalsFile,
  ExecAsk,
  ExecSecurity,
  ExecTarget,
} from "../infra/exec-approvals-core.js";
import { loadExecApprovalsReadOnlyAsync } from "../infra/exec-approvals-store.js";
import {
  evaluateShellAllowlistWithAuthorization,
  hasDurableExecApproval,
  maxAsk,
  minSecurity,
  resolveExecApprovalsFromFile,
} from "../infra/exec-approvals.js";
import { resolveExecSafeBinRuntimePolicy } from "../infra/exec-safe-bin-runtime-policy.js";
import { shellEscape } from "../shared/shell-quote.js";
import { getShellConfig } from "./shell-utils.js";

export async function resolveExecApprovalFloor(params: {
  agentId?: string;
  host?: ExecTarget;
  placed?: boolean;
  security?: ExecSecurity;
  ask?: ExecAsk;
  bypassHostApprovalFloors?: boolean;
  elevatedFull?: boolean;
  execApprovals?: ExecApprovalsFile;
}) {
  const baseSecurity = params.security ?? "full";
  const baseAsk = params.ask ?? "off";
  const approvals =
    (params.host === "sandbox" && !params.placed) || params.bypassHostApprovalFloors === true
      ? undefined
      : resolveExecApprovalsFromFile({
          file: params.execApprovals ?? (await loadExecApprovalsReadOnlyAsync()),
          agentId: params.agentId,
          overrides: { security: "full", ask: "off" },
        });
  const approvalPolicy = approvals?.agent;
  const security = minSecurity(baseSecurity, approvalPolicy?.security ?? baseSecurity);
  const hostAsk = maxAsk(baseAsk, approvalPolicy?.ask ?? baseAsk);
  const hostPolicyAllowsFullBypass =
    (approvalPolicy?.security ?? "full") === "full" && (approvalPolicy?.ask ?? "off") === "off";
  const bypassApprovals =
    (params.bypassHostApprovalFloors === true && baseAsk === "off") ||
    (params.elevatedFull === true &&
      baseSecurity === "full" &&
      baseAsk === "off" &&
      hostPolicyAllowsFullBypass);
  return {
    security,
    hostAsk,
    ask: bypassApprovals ? ("off" as const) : hostAsk,
    approvalPolicy,
    allowlist: approvals?.allowlist ?? [],
    bypassApprovals,
  };
}

const DOCS_SHELL_PROBE_PAGES = ["gateway/configuration.md", "concepts/system-prompt.md"] as const;

export async function isApprovedDocsShellCommand(params: {
  allowlist: Awaited<ReturnType<typeof resolveExecApprovalFloor>>["allowlist"];
  docsPath: string;
  cwd?: string;
  safeBinConfig?: Parameters<typeof resolveExecSafeBinRuntimePolicy>[0]["local"];
}): Promise<boolean> {
  const [safeBinPolicy, shell] = await Promise.all([
    resolveExecSafeBinRuntimePolicy({ local: params.safeBinConfig }),
    process.platform === "win32" ? undefined : getShellConfig(),
  ]);
  for (const page of DOCS_SHELL_PROBE_PAGES) {
    const command = `cat ${shellEscape(path.join(params.docsPath, page))}`;
    const evaluation = await evaluateShellAllowlistWithAuthorization({
      command,
      enforcePlannedArgv: true,
      shellArgv: shell && [shell.shell, ...shell.args],
      allowlist: params.allowlist,
      safeBins: safeBinPolicy.safeBins,
      safeBinProfiles: safeBinPolicy.safeBinProfiles,
      cwd: params.cwd,
      env: process.env,
      platform: process.platform,
      trustedSafeBinDirs: safeBinPolicy.trustedSafeBinDirs,
    });
    const approved =
      evaluation.analysisOk &&
      (evaluation.allowlistSatisfied ||
        hasDurableExecApproval({
          analysisOk: evaluation.analysisOk,
          segmentAllowlistEntries: evaluation.segmentAllowlistEntries,
          allowlist: params.allowlist,
          commandText: evaluation.uncertainCwd ? undefined : command,
        }));
    if (!approved) {
      return false;
    }
  }
  return true;
}
