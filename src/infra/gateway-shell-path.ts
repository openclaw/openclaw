import type { ExecPolicyOverrides } from "../agents/exec-defaults.js";
import type { OperationalRunInstanceRef } from "../agents/operational-run-instance.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { readNativeSessionCatalogPreference } from "../plugins/native-session-catalog-config.js";
import type { PluginRegistry } from "../plugins/registry-types.js";
import { racePromiseWithAbortSignal } from "./abort-signal.js";
import type { ExecApprovalsFile } from "./exec-approvals-core.js";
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
  release?: () => void;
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
      { execApprovalsPublication },
      { captureOpenClawStateWorkerContext },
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
      import("./exec-approvals-publication.js"),
      import("../state/openclaw-state-worker-context.js"),
      import("./exec-approvals-resolver.js"),
      import("./exec-command-resolution.js"),
      import("./system-run-approval-binding.js"),
      import("./system-run-cwd-binding.js"),
    ]);
    const agents = local ? [local.agentId] : listAgentIds(cfg);
    const file = await loadExecApprovalsReadOnlyAsync();
    const candidates = agents.map((agentId) => {
      const agent = resolveAgentConfig(cfg, agentId);
      const sandboxMode = agent?.sandbox?.mode ?? cfg.agents?.defaults?.sandbox?.mode;
      const policyFor = (execApprovals: ExecApprovalsFile) =>
        resolveExecDefaults({
          cfg,
          agentId,
          sandboxAvailable: sandboxMode === "all",
          execApprovals,
          execOverrides: local ? local.execOverrides : { host: "gateway" },
        });
      const exec = resolveConfiguredToolPolicies({
        cfg,
        agentId,
        agentTools: agent?.tools,
        sandboxMode,
      }).every((rule) => isToolAllowedByPolicyName("exec", rule));
      return { agentId, exec, policyFor };
    });
    catalogOnly = !candidates.some(({ exec, policyFor }) => {
      if (!exec) {
        return false;
      }
      const policy = policyFor(file);
      return policy.effectiveHost === "gateway" && policy.security !== "deny";
    });
    if (catalogOnly && !catalog) {
      failure = disabled;
      throw new Error(failure);
    }
    const directory = await captureApprovedCwdSnapshot(cwd);
    const receiver = await prepareShellReceiver({ argv, cwd, env });
    if (!directory.ok || !receiver.ok) {
      throw new Error(unavailable);
    }
    let release: (() => void) | undefined;
    let privateAccess: Map<string, boolean> | undefined;
    if (!receiver.installed) {
      const lookup = buildCwdBoundHashedArgPattern(argv, cwd);
      permission += " Lookup argPattern " + lookup;
      const { admission } = captureOpenClawStateWorkerContext();
      const allowed = new Map<string, boolean>();
      const apply = (current: ExecApprovalsFile) => {
        allowed.clear();
        for (const { agentId, exec, policyFor } of candidates) {
          if (!exec && !catalog) {
            continue;
          }
          const policy = policyFor(current);
          if (
            policy.effectiveHost !== "gateway" ||
            policy.security === "deny" ||
            policy.ask === "always"
          ) {
            continue;
          }
          const { allowlist } = resolveExecApprovalsFromFileInternal({ file: current, agentId });
          const rules = exec
            ? allowlist
            : allowlist.filter((entry) => matchesCwdBoundArgPattern(entry, lookup));
          if (matchShellReceiver(rules, receiver.realPath, argv, cwd)) {
            allowed.set(agentId, exec);
          }
        }
      };
      let changed = false;
      release = execApprovalsPublication.subscribeFacts((change) => {
        if (
          change.kind === "committed" &&
          change.receipt.source.identity === admission.identity.key
        ) {
          const fact = change.receipt.facts.get("current");
          if (
            fact?.kind === "unchanged" ||
            (fact?.kind === "postimage" && fact.value.change === "usage")
          ) {
            return;
          }
          changed = true;
          allowed.clear();
          if (fact?.kind === "postimage") {
            apply(fact.value.file);
          }
        } else if (change.kind === "unknown" && change.identity === admission.identity.key) {
          changed = true;
          allowed.clear();
        }
      });
      privateAccess = allowed;
      try {
        const current = await loadExecApprovalsReadOnlyAsync();
        admission.assertCurrent();
        if (!changed) {
          apply(current);
        }
      } catch (error) {
        release();
        throw error;
      }
      permits = (agentId, forCatalog) => {
        const id = agentId ?? (agents.length === 1 ? agents[0] : undefined);
        return Boolean(
          admission.isCurrent() && id && (forCatalog ? allowed.has(id) : allowed.get(id)),
        );
      };
    }
    try {
      if (
        !(await revalidateSystemRunMutableFileBinding({ binding: receiver.binding, cwd, env }))
          .ok ||
        !(await revalidateApprovedCwdSnapshot(directory.snapshot))
      ) {
        throw new Error(unavailable);
      }
      local?.assertActive();
      signal.throwIfAborted();
      if (!local && gateway?.pending !== pending) {
        throw new Error(unavailable);
      }
      if (privateAccess && !privateAccess.size) {
        failure = catalogOnly ? disabled : permission;
        throw new Error(failure);
      }
      if (local && release) {
        signal.addEventListener("abort", release, { once: true });
      } else if (!local && gateway) {
        gateway.release = release;
      }
    } catch (error) {
      release?.();
      throw error;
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
  gateway?.release?.();
  gateway = { signal, pending: prepare(cfg, signal, undefined, catalog), catalog };
  signal.addEventListener(
    "abort",
    () => {
      if (gateway?.signal === signal) {
        gateway.release?.();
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
    gateway.release?.();
    gateway.release = undefined;
    gateway.catalog = catalog;
    gateway.pending = prepare(cfg, gateway.signal, undefined, catalog);
  }
}

export async function withGatewayCatalogPath<T>(
  agentId: string,
  operation: (isCurrent: () => boolean) => Promise<T>,
) {
  const pending = gateway?.pending;
  const ready = await pending;
  const available = () =>
    gateway?.pending === pending &&
    ready &&
    "path" in ready &&
    (!ready.permits || ready.permits(agentId, true))
      ? ready.path
      : null;
  let used = false;
  return withPreparedShellPath(
    () => {
      const path = available();
      used ||= path !== null;
      return path;
    },
    () => operation(() => !used || available() !== null),
  );
}

export function startLocalShellPath(cfg: OpenClawConfig, signal: AbortSignal, local: LocalRun) {
  if (process.platform !== "win32" && !gateway && !signal.aborted && !localRuns.has(local.run)) {
    localRuns.set(local.run, prepare(cfg, signal, local));
    signal.addEventListener("abort", () => localRuns.delete(local.run), { once: true });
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
