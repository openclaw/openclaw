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
import {
  isGeneratedHashedArgPattern,
  LOGIN_APPROVAL_PREFIX,
  requiresExecApprovalRenewal,
} from "./exec-command-resolution.js";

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
      })
    ) {
      throw new Error("Exec approval changed before execution");
    }
    return;
  }
  const durable = params.authorization.requireDurableAllowlistApproval;
  const login = params.authorization.loginRule;
  if (
    !params.authorization.allowlistSatisfied ||
    ((durable || login) && params.matchKeys.size === 0)
  ) {
    throw new Error("Exec approval changed before execution");
  }
  const entries = login
    ? (current.file.agents?.[params.agentId ?? ""]?.allowlist ?? [])
    : current.allowlist;
  const currentKeys = new Set(
    entries
      .filter(
        (entry) =>
          (!login ||
            (!entry.source &&
              entry.id === login.id &&
              entry.loginStartup?.binding === login.binding &&
              (entry.loginStartup.expiresAt === undefined ||
                entry.loginStartup.expiresAt > Date.now()))) &&
          (!entry.pattern.startsWith(LOGIN_APPROVAL_PREFIX) ||
            (entry.source === "allow-always" &&
              entry.argPattern === undefined &&
              entry.commandText === undefined)) &&
          (!durable || entry.source === "allow-always") &&
          !requiresExecApprovalRenewal(entry),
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
  authorization: ExecApprovalUsageAuthorization;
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
  const login = params.authorization.loginRule;
  for (const key of login || target === "*" ? [target] : ["*", target]) {
    const existing = agents[key];
    if (!existing?.allowlist) {
      continue;
    }
    let entryChanged = false;
    const nextAllowlist = existing.allowlist.map((entry) => {
      if (
        (login && entry.id !== login.id) ||
        requiresExecApprovalRenewal(entry) ||
        !keys.has(buildAllowlistEntryMatchKey(entry))
      ) {
        return entry;
      }
      changed = true;
      entryChanged = true;
      return Object.assign({}, entry, {
        id: entry.id ?? crypto.randomUUID(),
        lastUsedAt: Date.now(),
        lastUsedCommand:
          isGeneratedHashedArgPattern(entry.argPattern) ||
          entry.pattern.startsWith(LOGIN_APPROVAL_PREFIX)
            ? undefined
            : params.command,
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
