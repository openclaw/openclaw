import {
  applyAllowAlwaysDecision,
  buildAllowlistEntryMatchKey,
  createExecApprovalPolicySnapshot,
  hasExactCommandDurableExecApproval,
  hasNodeCommandAllowAlwaysMarker,
  isExecApprovalPolicySnapshotCurrent,
} from "./exec-approvals-allow-always.js";
import type {
  ExecApprovalUsageAuthorization,
  ExecAuthorizationCommitInput,
} from "./exec-approvals-contracts.js";
import type { ExecApprovalsFile } from "./exec-approvals-core.js";
import { maxAsk, minSecurity } from "./exec-approvals-policy.js";
import { resolveExecApprovalsFromFileInternal } from "./exec-approvals-resolver.js";
import {
  classifyExecAllowlistScope,
  isGeneratedHashedArgPattern,
  requiresExecApprovalRenewal,
} from "./exec-command-resolution.js";

function isActiveMatch(
  entry: ExecAuthorizationCommitInput["matches"][number],
  authorization: ExecApprovalUsageAuthorization,
): boolean {
  return (
    !requiresExecApprovalRenewal(entry) &&
    (!authorization.requireSavedNodeInvocation || entry.source === "allow-always") &&
    (authorization.nodeReceiverKeys === undefined ||
      classifyExecAllowlistScope(entry) !== "inactive")
  );
}

export function assertCurrentUsageAuthorization(params: {
  file: ExecApprovalsFile;
  agentId: string | undefined;
  command: string;
  matchKeys: ReadonlySet<string>;
  authorization: ExecApprovalUsageAuthorization;
}): void {
  const current = resolveExecApprovalsFromFileInternal({
    file: params.file,
    agentId: params.agentId,
    overrides: {
      security: params.authorization.security,
      ask: params.authorization.ask,
    },
  });
  const security = params.authorization.bypassHostApprovalFloors
    ? params.authorization.security
    : minSecurity(params.authorization.security, current.agent.security);
  const ask = params.authorization.bypassHostApprovalFloors
    ? params.authorization.ask
    : maxAsk(params.authorization.ask, current.agent.ask);
  if (security === "deny") {
    throw new Error("Exec approval changed before execution");
  }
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
    if (askFallback === "deny" || askFallback !== params.authorization.security) {
      throw new Error("Exec approval changed before execution");
    }
    if (askFallback === "full") {
      return;
    }
    authorizationSecurity = askFallback;
  } else if (security !== params.authorization.security || ask !== params.authorization.ask) {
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
      }) ||
      params.authorization.nodeReceiverKeys?.some(
        (key) =>
          !current.allowlist.some(
            (entry) =>
              buildAllowlistEntryMatchKey(entry) === key &&
              isActiveMatch(entry, params.authorization),
          ),
      )
    ) {
      throw new Error("Exec approval changed before execution");
    }
    return;
  }
  const durable = params.authorization.requireDurableAllowlistApproval;
  const receivers = params.authorization.nodeReceiverKeys;
  if (
    !params.authorization.allowlistSatisfied ||
    (params.authorization.requireSavedNodeInvocation &&
      !hasNodeCommandAllowAlwaysMarker({
        allowlist: current.allowlist,
        commandText: params.command,
      })) ||
    (durable && ![...params.matchKeys].some((key) => !receivers?.includes(key)))
  ) {
    throw new Error("Exec approval changed before execution");
  }
  const currentKeys = new Set(
    current.allowlist
      .filter(
        (entry) =>
          (!durable ||
            entry.source === "allow-always" ||
            receivers?.includes(buildAllowlistEntryMatchKey(entry))) &&
          isActiveMatch(entry, params.authorization),
      )
      .map(buildAllowlistEntryMatchKey),
  );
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
  keys: Set<string>;
  command: string;
  resolvedPath?: string;
  matches: ExecAuthorizationCommitInput["matches"];
  authorization: ExecApprovalUsageAuthorization;
}): ExecApprovalsFile | null {
  const { keys } = params;
  if (keys.size === 0) {
    return null;
  }
  const exactNodeCommand =
    params.authorization.requireExactCommandApproval &&
    params.authorization.nodeReceiverKeys !== undefined &&
    params.matches.every((entry) => classifyExecAllowlistScope(entry) === "command text");
  const target = params.agentId || (exactNodeCommand ? "*" : undefined);
  if (!target) {
    throw new Error("Exec allowlist metadata update requires an explicit agent id.");
  }
  const matchedPaths = new Map(
    params.matches
      .filter((match) => match.resolvedPath !== undefined)
      .map((match) => [buildAllowlistEntryMatchKey(match), match.resolvedPath]),
  );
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
      const matchKey = buildAllowlistEntryMatchKey(entry);
      if (!keys.has(matchKey) || !isActiveMatch(entry, params.authorization)) {
        return entry;
      }
      const commandMarker = classifyExecAllowlistScope(entry) === "command text";
      if (exactNodeCommand) {
        if (!commandMarker) {
          return entry;
        }
        keys.delete(matchKey);
      }
      changed = true;
      entryChanged = true;
      return Object.assign({}, entry, {
        id: entry.id ?? crypto.randomUUID(),
        lastUsedAt: Date.now(),
        lastUsedCommand:
          isGeneratedHashedArgPattern(entry.argPattern) || commandMarker
            ? undefined
            : params.command,
        lastResolvedPath: matchedPaths.get(matchKey) ?? params.resolvedPath,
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
