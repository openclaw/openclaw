import type { ExecPolicyOverrides } from "../agents/exec-defaults.js";
import type { OperationalRunInstanceRef } from "../agents/operational-run-instance.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { readNativeSessionCatalogPreference } from "../plugins/native-session-catalog-config.js";
import type { PluginRegistry } from "../plugins/registry-types.js";
import { racePromiseWithAbortSignal } from "./abort-signal.js";
import {
  type LoginShellPathInvocation,
  prepareShellPathFromLoginShell,
  resolveShellEnvFallbackTimeoutMs,
  withPreparedShellPath,
} from "./shell-env.js";

type LocalRun = {
  agentId: string;
  run: OperationalRunInstanceRef;
  execOverrides?: ExecPolicyOverrides;
  assertActive: () => void;
};

type Permission = (agentId?: string, catalog?: boolean) => boolean;

type Preparation = Promise<
  | {
      path: string;
      catalogOnly: boolean;
      permits?: Permission;
      permission: string;
    }
  | { error: string }
>;
type Gateway = {
  signal: AbortSignal;
  pending: Preparation;
  catalog: boolean;
};
let gateway: Gateway | undefined;
const localRuns = new WeakMap<OperationalRunInstanceRef, Preparation>();
const disabled =
  "Gateway host execution is disabled. Check the host policy and retry after enabling exec.";
const unavailable =
  "Login PATH is unavailable. Check the service account’s login files and shell timeout, then restart the Gateway or retry the local run.";

const permissionRequired =
  "Login PATH needs separate shell permission. With ask=always, startup cannot ask for approval or use a saved rule. Use a trusted system login shell such as /bin/sh. Otherwise check the shell and working directory in the exec PATH guide. Restart the Gateway or retry the local run.";

function prepare(
  cfg: OpenClawConfig,
  signal: AbortSignal,
  local?: LocalRun,
  catalog = false,
): Preparation {
  let failure = unavailable;
  let catalogOnly = false;
  let permission = permissionRequired;
  let permits: Permission | undefined;
  const authorize = async ({ argv, cwd, env }: LoginShellPathInvocation) => {
    const [
      { listAgentIds, resolveAgentConfig },
      { resolveConfiguredToolPolicies },
      { resolveExecDefaults },
      { isToolAllowedByPolicyName },
      { loadExecApprovalsReadOnlyAsync },
      { resolveExecApprovalsFromFileInternal },
      { buildCwdBoundHashedArgPattern, matchesCwdBoundArgPattern },
      { prepareShellReceiver, matchShellReceiver, revalidateSystemRunMutableFileBinding },
      { captureApprovedCwdSnapshot, revalidateApprovedCwdSnapshot },
    ] = await Promise.all([
      import("../agents/agent-scope.js"),
      import("../agents/agent-tools.policy.js"),
      import("../agents/exec-defaults.js"),
      import("../agents/tool-policy-match.js"),
      import("./exec-approvals-store.js"),
      import("./exec-approvals-resolver.js"),
      import("./exec-command-resolution.js"),
      import("./system-run-approval-binding.js"),
      import("./system-run-cwd-binding.js"),
    ]);
    const agents = local ? [local.agentId] : listAgentIds(cfg);
    const file = await loadExecApprovalsReadOnlyAsync();
    const enabled = new Set<string>();
    const candidates = agents.filter((agentId) => {
      const agent = resolveAgentConfig(cfg, agentId);
      const sandboxMode = agent?.sandbox?.mode ?? cfg.agents?.defaults?.sandbox?.mode;
      const policy = resolveExecDefaults({
        cfg,
        agentId,
        sandboxAvailable: sandboxMode === "all",
        execApprovals: file,
        execOverrides: local ? local.execOverrides : { host: "gateway" },
      });
      if (policy.effectiveHost !== "gateway" || policy.security === "deny") {
        return false;
      }
      if (
        resolveConfiguredToolPolicies({
          cfg,
          agentId,
          agentTools: agent?.tools,
          sandboxMode,
        }).every((rule) => isToolAllowedByPolicyName("exec", rule))
      ) {
        enabled.add(agentId);
        return true;
      }
      return catalog && policy.ask !== "always";
    });
    catalogOnly = enabled.size === 0;
    if (catalogOnly && !catalog) {
      failure = disabled;
      throw new Error(failure);
    }
    const directory = await captureApprovedCwdSnapshot(cwd);
    const receiver = await prepareShellReceiver({ argv, cwd, env });
    if (!directory.ok || !receiver.ok) {
      throw new Error(unavailable);
    }
    if (!receiver.installed) {
      const lookup = buildCwdBoundHashedArgPattern(argv, cwd);
      permission += " Lookup argPattern " + lookup;
      const current = await loadExecApprovalsReadOnlyAsync();
      const allowed = candidates.filter((agentId) => {
        const { agent, allowlist } = resolveExecApprovalsFromFileInternal({
          file: current,
          agentId,
        });
        const rules = enabled.has(agentId)
          ? allowlist
          : allowlist.filter((entry) => matchesCwdBoundArgPattern(entry, lookup));
        return (
          agent.security !== "deny" &&
          agent.ask !== "always" &&
          matchShellReceiver(rules, receiver.realPath, argv, cwd)
        );
      });
      if (!allowed.length) {
        failure = catalogOnly ? disabled : permission;
        throw new Error(failure);
      }
      permits = (agentId, forCatalog) => {
        const id = agentId ?? (agents.length === 1 ? agents[0] : undefined);
        return Boolean(id && allowed.includes(id) && (forCatalog || enabled.has(id)));
      };
    }
    if (
      !(await revalidateSystemRunMutableFileBinding({ binding: receiver.binding, cwd, env })).ok ||
      !(await revalidateApprovedCwdSnapshot(directory.snapshot))
    ) {
      throw new Error(unavailable);
    }
    local?.assertActive();
    signal.throwIfAborted();
    if (!local && gateway?.pending !== pending) {
      throw new Error(unavailable);
    }
    const { dev, ino } = directory.snapshot.stat;
    return JSON.stringify([String(dev), String(ino), receiver.binding]);
  };
  const pending: Preparation = prepareShellPathFromLoginShell(
    { env: process.env, timeoutMs: resolveShellEnvFallbackTimeoutMs(process.env) },
    authorize,
  ).then(
    (path) => (path ? { path, permits, permission, catalogOnly } : { error: failure }),
    () => ({ error: failure }),
  );
  return pending;
}

type Catalogs = readonly Pick<
  PluginRegistry["sessionCatalogs"][number],
  "pluginId" | "loginShellPath"
>[];

export function catalogNeedsLoginShellPath(cfg: OpenClawConfig, catalogs: Catalogs) {
  return (
    cfg.plugins?.enabled !== false &&
    catalogs.some(
      ({ pluginId, loginShellPath }) =>
        loginShellPath &&
        cfg.plugins?.entries?.[pluginId]?.enabled !== false &&
        (loginShellPath.nativeDefault === undefined ||
          (readNativeSessionCatalogPreference(cfg, pluginId) ?? loginShellPath.nativeDefault)),
    )
  );
}

export function startGatewayShellPath(
  cfg: OpenClawConfig,
  signal: AbortSignal,
  catalogs: Catalogs = [],
) {
  if (process.platform === "win32" || signal.aborted) {
    return;
  }
  const catalog = catalogNeedsLoginShellPath(cfg, catalogs);
  gateway = { signal, pending: prepare(cfg, signal, undefined, catalog), catalog };
  signal.addEventListener(
    "abort",
    () => {
      if (gateway?.signal === signal) {
        gateway = undefined;
      }
    },
    { once: true },
  );
}

export function reloadGatewayShellPath(
  cfg: OpenClawConfig,
  catalogs: Catalogs,
  policyChanged = false,
) {
  if (!gateway) {
    return;
  }
  const catalog = catalogNeedsLoginShellPath(cfg, catalogs);
  if (policyChanged || gateway.catalog !== catalog) {
    gateway.catalog = catalog;
    gateway.pending = prepare(cfg, gateway.signal, undefined, catalog);
  }
}

export async function withGatewayCatalogPath<T>(agentId: string, operation: () => Promise<T>) {
  const pending = gateway?.pending;
  const ready = await pending;
  return withPreparedShellPath(
    () =>
      gateway?.pending === pending &&
      ready &&
      "path" in ready &&
      (!ready.permits || ready.permits(agentId, true))
        ? ready.path
        : null,
    operation,
  );
}

export function startLocalShellPath(cfg: OpenClawConfig, signal: AbortSignal, local: LocalRun) {
  if (process.platform !== "win32" && !gateway && !signal.aborted && !localRuns.has(local.run)) {
    localRuns.set(local.run, prepare(cfg, signal, local));
  }
}

export async function readGatewayShellPath(
  run?: OperationalRunInstanceRef,
  agentId?: string,
  signal?: AbortSignal,
) {
  const pending = gateway?.pending ?? (run && localRuns.get(run));
  if (!pending) {
    if (process.platform === "win32") {
      return undefined;
    }
    throw new Error(
      "Login PATH has no active owner. Restart the Gateway or retry with openclaw agent --local.",
    );
  }
  const ready = await racePromiseWithAbortSignal(pending, signal);
  if (pending !== gateway?.pending && pending !== (run && localRuns.get(run))) {
    throw new Error("Gateway login PATH policy changed. Retry the command.");
  }
  if ("error" in ready) {
    throw new Error(ready.error);
  }
  if (ready.catalogOnly) {
    throw new Error(disabled);
  }
  if (ready.permits && !ready.permits(agentId)) {
    throw new Error(ready.permission);
  }
  return ready.path;
}
