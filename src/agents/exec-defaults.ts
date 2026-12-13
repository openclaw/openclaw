import type { SessionEntry } from "../config/sessions.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { ExecToolConfig } from "../config/types.tools.js";
import {
  loadExecApprovals,
  loadExecApprovalsReadOnlyAsync,
  type ExecAsk,
  type ExecApprovalsFile,
  type ExecHost,
  type ExecMode,
  type ExecSecurity,
  type ExecTarget,
  maxAsk,
  minSecurity,
  normalizeExecTarget,
  resolveExecApprovalsFromFile,
  resolveExecModeFromPolicy,
  resolveExecModePolicy,
  resolveExecPolicyForMode,
} from "../infra/exec-approvals.js";
import { intersectExecPolicyCeilings, applyExecPolicyLayer } from "../infra/exec-policy.js";
import { resolveAgentConfig, resolveSessionAgentId } from "./agent-scope.js";
import { isRequestedExecTargetAllowed, resolveExecTarget } from "./bash-tools.exec-target.js";
import { participationPermission, type ParticipationCeiling } from "./participation-ceiling.js";
import {
  resolveSandboxRuntimeStatus,
  withSandboxRuntimeStatusInWorker,
} from "./sandbox/runtime-status.js";
import {
  applyExecModeCeiling,
  resolveSessionPermissionExecMode,
  resolveSessionPermissionExecPolicy,
} from "./session-permission-exec-mode.js";

/** Session-scoped exec fields that may be carried across an isolated runtime boundary. */
export type ExecSessionDefaults = Pick<
  SessionEntry,
  | "execHost"
  | "execNode"
  | "execCwd"
  | "permissionMode"
  | "sandbox"
  | "sandboxMode"
  | "createdActor"
>;

// Resolved exec config layers come from global config, agent config, and per-call overrides.
export type ExecPolicyOverrides = Pick<
  ExecToolConfig,
  "host" | "mode" | "security" | "ask" | "node"
>;

// Gather the shared config state once so exec resolution applies one
// agent/global/session precedence order.
export function resolveExecConfigState(
  params: Omit<
    ResolveExecDefaultsParams,
    "execApprovals" | "sandboxAvailable" | "elevatedRequested"
  >,
): {
  cfg: OpenClawConfig;
  host: ExecTarget;
  agentId: string | undefined;
  agentExec?: ExecPolicyOverrides;
  globalExec?: ExecPolicyOverrides;
} {
  const cfg = params.cfg ?? {};
  const resolvedAgentId =
    params.scope?.kind === "defaults"
      ? undefined
      : (params.agentId ??
        resolveSessionAgentId({
          sessionKey: params.sessionKey,
          config: cfg,
        }));
  const globalExec = cfg.tools?.exec;
  const agentExec = resolvedAgentId
    ? resolveAgentConfig(cfg, resolvedAgentId)?.tools?.exec
    : undefined;
  const host =
    params.execOverrides?.host ??
    normalizeExecTarget(params.sessionEntry?.execHost) ??
    (agentExec?.host as ExecTarget | undefined) ??
    (globalExec?.host as ExecTarget | undefined) ??
    "auto";
  return {
    cfg,
    host,
    agentId: resolvedAgentId,
    agentExec,
    globalExec,
  };
}

export function resolveNodeExecEligibility(
  params: Omit<ResolveExecDefaultsParams, "scope" | "elevatedRequested">,
  preparedDefaults?: ResolvedExecDefaults,
): { canExec: boolean; node?: string } {
  const defaults = preparedDefaults ?? resolveExecDefaults(params);
  const systemRunDenied = params.cfg?.gateway?.nodes?.commands?.deny?.some(
    (command) => command.trim() === "system.run",
  );
  return {
    canExec: defaults.canRequestNode && defaults.security !== "deny" && !systemRunDenied,
    ...(defaults.node ? { node: defaults.node } : {}),
  };
}

/** Resolve node availability without reading the approval store on the caller thread. */
export async function resolveNodeExecEligibilityAsync(
  params: Omit<ResolveExecDefaultsParams, "scope" | "elevatedRequested">,
): Promise<{ canExec: boolean; node?: string }> {
  return resolveNodeExecEligibility(params, await resolveExecDefaultsAsync(params));
}

export type ResolveExecDefaultsParams = {
  participationCeiling?: ParticipationCeiling;
  cfg?: OpenClawConfig;
  execApprovals?: ExecApprovalsFile;
  sessionEntry?: ExecSessionDefaults | null;
  execOverrides?: ExecPolicyOverrides;
  agentId?: string;
  sessionKey?: string;
  /** Resolve agents.defaults/tools.exec without applying any roster entry override. */
  scope?: { kind: "defaults" };
  sandboxAvailable?: boolean;
  elevatedRequested?: boolean;
  /** A derived grant cannot use session Full access to bypass configured approvals. */
  allowSessionFullAccess?: boolean;
};

export type ResolvedExecDefaults = {
  host: ExecTarget;
  effectiveHost: ExecHost;
  mode: ExecMode;
  security: ExecSecurity;
  ask: ExecAsk;
  denyMisses?: true;
  node?: string;
  canRequestNode: boolean;
};

type ExecDefaultsPreparation =
  | { kind: "resolved"; defaults: ResolvedExecDefaults }
  | {
      kind: "needs-approvals";
      suppliedApprovals: ExecApprovalsFile | undefined;
      resolve: (file: ExecApprovalsFile) => ResolvedExecDefaults;
    };

/** Resolve policy inputs first; only the host-floor branch requests approval state. */
export function prepareExecDefaults(
  params: ResolveExecDefaultsParams,
  preparedSandbox?: ReturnType<typeof resolveSandboxRuntimeStatus>,
): ExecDefaultsPreparation {
  const {
    cfg,
    host,
    agentId: resolvedAgentId,
    agentExec,
    globalExec,
  } = resolveExecConfigState(params);
  const sandboxRuntime = params.sessionKey
    ? (preparedSandbox ??
      resolveSandboxRuntimeStatus({
        cfg,
        agentId: resolvedAgentId,
        sessionKey: params.sessionKey,
        preparedSessionEntry: params.sessionEntry,
      }))
    : undefined;
  const sandboxRequired =
    params.sessionEntry?.sandbox === "required" || sandboxRuntime?.sandboxRequired === true;
  const sandboxAvailable = params.sandboxAvailable ?? sandboxRuntime?.sandboxed ?? false;
  const resolved = resolveExecTarget({
    configuredTarget: host,
    elevatedRequested: params.elevatedRequested === true && !sandboxRequired,
    sandboxAvailable,
    sandboxRequired,
  });
  // Sandboxes enforce isolation themselves; their implicit deny is not a participant file ceiling.
  const defaultSecurity =
    resolved.effectiveHost === "sandbox" && !params.participationCeiling ? "deny" : "full";
  const sessionMode = params.sessionEntry?.permissionMode;
  const sessionPermissionPolicy =
    sessionMode && (sessionMode !== "full" || params.allowSessionFullAccess !== false)
      ? resolveSessionPermissionExecPolicy({ mode: sessionMode }, params.execOverrides)
      : undefined;
  // Full sessions bypass host floors only while effective security remains full;
  // ask-only tightening still applies without restoring those floors.
  const bypassHostApprovalFloors =
    !params.participationCeiling &&
    params.sessionEntry?.permissionMode === "full" &&
    sessionPermissionPolicy?.security === "full";
  const resolve = (
    approvalDefaults: ReturnType<typeof resolveExecApprovalsFromFile>["agent"] | undefined,
  ): ResolvedExecDefaults => {
    let layeredPolicy = sessionPermissionPolicy ?? {
      security: approvalDefaults?.security ?? defaultSecurity,
      ask: approvalDefaults?.ask ?? "off",
    };
    if (!sessionPermissionPolicy) {
      for (const layer of [globalExec, agentExec, params.execOverrides]) {
        layeredPolicy = applyExecPolicyLayer(layeredPolicy, layer);
      }
    }
    const modePolicy = resolveExecModePolicy(layeredPolicy);
    // Approval files bound every policy source except explicit admin-only full sessions.
    let security =
      approvalDefaults?.security !== undefined
        ? minSecurity(modePolicy.security, approvalDefaults.security)
        : modePolicy.security;
    let ask =
      approvalDefaults?.ask !== undefined
        ? maxAsk(modePolicy.ask, approvalDefaults.ask)
        : modePolicy.ask;
    const capped = params.participationCeiling
      ? applyExecModeCeiling(
          { ...modePolicy, security, ask },
          resolveSessionPermissionExecMode({
            mode: participationPermission(params.participationCeiling),
          }),
        )
      : { ...modePolicy, security, ask };
    const exact = intersectExecPolicyCeilings(
      { security: capped.security ?? security, ask: capped.ask ?? ask },
      params.participationCeiling?.execPolicy,
    )!;
    security = exact.security;
    ask = exact.ask;
    const cappedModePolicy = capped.mode ? resolveExecPolicyForMode(capped.mode) : undefined;
    const mode =
      capped.mode && cappedModePolicy?.security === security && cappedModePolicy.ask === ask
        ? capped.mode
        : resolveExecModeFromPolicy({ security, ask });
    return {
      host: resolved.configuredTarget,
      effectiveHost: resolved.effectiveHost,
      mode,
      security,
      ask,
      ...(exact.denyMisses ? { denyMisses: true } : {}),
      node:
        params.execOverrides?.node ??
        params.sessionEntry?.execNode ??
        agentExec?.node ??
        globalExec?.node,
      canRequestNode: isRequestedExecTargetAllowed({
        configuredTarget: resolved.configuredTarget,
        requestedTarget: "node",
        sandboxAvailable,
      }),
    };
  };
  if (resolved.effectiveHost === "sandbox" || bypassHostApprovalFloors) {
    return { kind: "resolved", defaults: resolve(undefined) };
  }
  return {
    kind: "needs-approvals",
    suppliedApprovals: params.execApprovals,
    resolve: (file) =>
      resolve(
        resolveExecApprovalsFromFile({
          file,
          agentId: resolvedAgentId,
          overrides: { security: defaultSecurity, ask: "off" },
        }).agent,
      ),
  };
}

export function resolveExecDefaults(
  params: ResolveExecDefaultsParams,
  preparedSandbox?: ReturnType<typeof resolveSandboxRuntimeStatus>,
): ResolvedExecDefaults {
  const preparation = prepareExecDefaults(params, preparedSandbox);
  return preparation.kind === "resolved"
    ? preparation.defaults
    : preparation.resolve(preparation.suppliedApprovals ?? loadExecApprovals());
}

/** Prepare session classification and host approval floors through their existing workers. */
export async function resolveExecDefaultsAsync(
  params: ResolveExecDefaultsParams,
): Promise<ResolvedExecDefaults> {
  const { agentId } = resolveExecConfigState(params);
  const resolve = (sandbox: ReturnType<typeof resolveSandboxRuntimeStatus>) =>
    resolvePreparedExecDefaultsAsync(
      prepareExecDefaults(params, sandbox),
      loadExecApprovalsReadOnlyAsync,
    );
  if (params.sessionEntry !== undefined) {
    return resolve(
      resolveSandboxRuntimeStatus({
        cfg: params.cfg,
        agentId,
        sessionKey: params.sessionKey,
        preparedSessionEntry: params.sessionEntry,
      }),
    );
  }
  return withSandboxRuntimeStatusInWorker(
    { cfg: params.cfg, agentId, sessionKey: params.sessionKey },
    { env: process.env, cwd: process.cwd(), assertCurrent: () => {} },
    resolve,
  );
}

/** Called inside retained session-reader scopes, before synchronous tool construction. */
export async function resolvePreparedExecDefaultsAsync(
  preparation: ExecDefaultsPreparation,
  loadApprovals: () => Promise<ExecApprovalsFile>,
): Promise<ResolvedExecDefaults> {
  return preparation.kind === "resolved"
    ? preparation.defaults
    : preparation.resolve(preparation.suppliedApprovals ?? (await loadApprovals()));
}
