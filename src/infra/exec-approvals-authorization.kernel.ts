// Applies exec authority and usage changes to an authoritative policy snapshot.
import {
  applyAllowAlwaysDecision,
  buildAllowlistEntryMatchKey,
  createExecApprovalPolicySnapshot,
  hasExactCommandDurableExecApproval,
  isExecApprovalPolicySnapshotCurrent,
} from "./exec-approvals-allow-always.js";
import type {
  ExecApprovalUsageAuthorization,
  ExecAuthorizationCommitInput,
} from "./exec-approvals-contracts.js";
import type { ExecApprovalsFile } from "./exec-approvals-core.js";
import { maxAsk, minSecurity } from "./exec-approvals-policy.js";
import { resolveExecApprovalsFromFileInternal } from "./exec-approvals-resolver.js";
import { isGeneratedHashedArgPattern } from "./exec-command-resolution.js";
import { evaluateExecCommandRules } from "./exec-command-rules.js";

export function assertCurrentUsageAuthorization(params: {
  file: ExecApprovalsFile;
  agentId: string | undefined;
  command: string;
  matchKeys: ReadonlySet<string>;
  authorization: ExecApprovalUsageAuthorization;
  allowAlwaysDecision?: ExecAuthorizationCommitInput["allowAlwaysDecision"];
}): void {
  const current = resolveExecApprovalsFromFileInternal({
    file: params.file,
    agentId: params.agentId,
    overrides: {
      security: params.authorization.security,
      ask: params.authorization.ask,
    },
  });
  // Full-session floor bypass survives an explicit ask; the delayed decision
  // still binds to the policy snapshot below, so policy changes invalidate it.
  const security = params.authorization.bypassHostApprovalFloors
    ? params.authorization.security
    : minSecurity(params.authorization.security, current.agent.security);
  const ask = params.authorization.bypassHostApprovalFloors
    ? params.authorization.ask
    : maxAsk(params.authorization.ask, current.agent.ask);
  if (security === "deny") {
    throw new Error("Exec approval changed before execution");
  }
  // Human and model decisions are delayed authority. Bind both one-shot and
  // persistent decisions to the persisted policy they were evaluated against.
  const delayedAuthorization =
    params.authorization.source === "explicit-approval" ||
    params.authorization.source === "auto-review";
  if (delayedAuthorization) {
    const expectedPolicy = params.authorization.policySnapshot;
    if (
      !expectedPolicy ||
      !isExecApprovalPolicySnapshotCurrent(
        expectedPolicy,
        createExecApprovalPolicySnapshot({ file: params.file, agentId: params.agentId }),
      )
    ) {
      throw new Error("Exec approval changed before execution");
    }
  }
  if (current.commandRules?.length) {
    const analysis = params.authorization.commandAnalysis;
    const snapshot = params.authorization.policySnapshot;
    if (
      !analysis ||
      !snapshot ||
      !isExecApprovalPolicySnapshotCurrent(
        snapshot,
        createExecApprovalPolicySnapshot({ file: params.file, agentId: params.agentId }),
      )
    ) {
      throw new Error("Exec command-rule evaluation is unavailable or changed before execution");
    }
    const decision = evaluateExecCommandRules({ rules: current.commandRules, ...analysis });
    if (decision.action === "deny") {
      throw new Error("Exec command denied by configured command rule");
    }
    if (
      decision.action === "require-human-approval" &&
      (params.authorization.source !== "explicit-approval" ||
        (params.allowAlwaysDecision && params.allowAlwaysDecision.kind !== "one-shot"))
    ) {
      throw new Error("Exec command rule requires one-shot human approval");
    }
  }
  if (params.authorization.source === "explicit-approval") {
    return;
  }
  if (params.authorization.source === "auto-review") {
    if (ask === "always") {
      throw new Error("Exec approval changed before execution");
    }
    return;
  }
  let authorizationSecurity = security;
  if (params.authorization.source === "ask-fallback") {
    const askFallback = minSecurity(security, current.agent.askFallback);
    // The execution plan was built for the evaluated fallback mode. If policy
    // tightened, fail closed instead of reusing a broader argv plan.
    if (askFallback === "deny" || askFallback !== params.authorization.security) {
      throw new Error("Exec approval changed before execution");
    }
    if (askFallback === "full") {
      return;
    }
    authorizationSecurity = askFallback;
  } else if (
    // A current-policy plan may only survive policy broadening. Tightening from
    // full to allowlist requires a newly bound command, not the stale raw plan.
    security !== params.authorization.security ||
    ask !== params.authorization.ask
  ) {
    throw new Error("Exec approval changed before execution");
  }
  if (authorizationSecurity !== "allowlist") {
    return;
  }
  if (params.authorization.requireExactCommandApproval) {
    if (
      !hasExactCommandDurableExecApproval({
        allowlist: current.allowlist,
        commandText: params.command,
      })
    ) {
      throw new Error("Exec approval changed before execution");
    }
    return;
  }
  if (params.authorization.requireDurableAllowlistApproval) {
    const durableKeys = new Set(
      current.allowlist
        .filter((entry) => entry.source === "allow-always")
        .map(buildAllowlistEntryMatchKey),
    );
    if (params.matchKeys.size === 0 || [...params.matchKeys].some((key) => !durableKeys.has(key))) {
      throw new Error("Exec approval changed before execution");
    }
  }
  if (!params.authorization.allowlistSatisfied) {
    throw new Error("Exec approval changed before execution");
  }
  const currentKeys = new Set(current.allowlist.map(buildAllowlistEntryMatchKey));
  if ([...params.matchKeys].some((key) => !currentKeys.has(key))) {
    throw new Error("Exec approval changed before execution");
  }
  if (params.authorization.requireAutoAllowSkills && !current.agent.autoAllowSkills) {
    throw new Error("Exec approval changed before execution");
  }
}

function applyRecordedAllowlistMetadata(params: {
  file: ExecApprovalsFile;
  agentId: string | undefined;
  keys: ReadonlySet<string>;
  command: string;
  resolvedPath?: string;
  matches: ExecAuthorizationCommitInput["matches"];
}): ExecApprovalsFile | null {
  const { keys } = params;
  if (keys.size === 0) {
    return null;
  }
  if (!params.agentId) {
    throw new Error("Exec allowlist metadata update requires an explicit agent id.");
  }
  const matchedPaths = new Map(
    params.matches
      .filter((match) => match.resolvedPath !== undefined)
      .map((match) => [buildAllowlistEntryMatchKey(match), match.resolvedPath]),
  );
  const target = params.agentId;
  const agents = params.file.agents ?? {};
  let changed = false;
  const nextAgents = { ...agents };
  for (const key of target === "*" ? [target] : ["*", target]) {
    const existing = agents[key];
    if (!existing?.allowlist) {
      continue;
    }
    let entryChanged = false;
    const nextAllowlist = existing.allowlist.map((entry) => {
      if (!keys.has(buildAllowlistEntryMatchKey(entry))) {
        return entry;
      }
      changed = true;
      entryChanged = true;
      return Object.assign({}, entry, {
        id: entry.id ?? crypto.randomUUID(),
        lastUsedAt: Date.now(),
        lastUsedCommand: isGeneratedHashedArgPattern(entry.argPattern) ? undefined : params.command,
        lastResolvedPath:
          matchedPaths.get(buildAllowlistEntryMatchKey(entry)) ?? params.resolvedPath,
      });
    });
    if (entryChanged) {
      nextAgents[key] = { ...existing, allowlist: nextAllowlist };
    }
  }
  return changed
    ? {
        ...params.file,
        agents: nextAgents,
      }
    : null;
}

export function applyExecAuthorizationCommit(
  file: ExecApprovalsFile,
  params: ExecAuthorizationCommitInput,
): ExecApprovalsFile | null {
  if (params.allowAlwaysDecision && params.allowAlwaysDecision.kind !== "one-shot") {
    if (params.authorization.source !== "explicit-approval") {
      throw new Error("Allow-always persistence requires explicit approval");
    }
  }
  const matchKeys = new Set(
    params.matches.filter((entry) => entry.pattern).map(buildAllowlistEntryMatchKey),
  );

  assertCurrentUsageAuthorization({
    file,
    agentId: params.agentId,
    command: params.command,
    matchKeys,
    authorization: params.authorization,
    allowAlwaysDecision: params.allowAlwaysDecision,
  });

  const granted =
    params.allowAlwaysDecision && params.allowAlwaysDecision.kind !== "one-shot"
      ? applyAllowAlwaysDecision({
          file,
          agentId: params.agentId,
          decision: params.allowAlwaysDecision,
        })
      : null;
  return (
    applyRecordedAllowlistMetadata({ ...params, file: granted ?? file, keys: matchKeys }) ?? granted
  );
}
