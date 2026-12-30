import type { ExecPolicyOverrides } from "../agents/exec-defaults.js";
import type { OperationalRunInstanceRef } from "../agents/operational-run-instance.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { racePromiseWithAbortSignal } from "./abort-signal.js";
import {
  type LoginShellPathInvocation,
  prepareShellPathFromLoginShell,
  resolveShellEnvFallbackTimeoutMs,
} from "./shell-env.js";

type LocalRun = {
  agentId: string;
  run: OperationalRunInstanceRef;
  execOverrides?: ExecPolicyOverrides;
  assertActive: () => void;
};

type Preparation = Promise<
  { path: string; permits?: (agentId?: string) => boolean; permission: string } | { error: string }
>;
let gateway: Preparation | undefined;
const localRuns = new WeakMap<OperationalRunInstanceRef, Preparation>();
const unavailable =
  "Login PATH is unavailable. Check the service account’s login files and shell timeout, then restart the Gateway or retry the local run.";

const permissionRequired =
  "Login PATH needs separate shell permission. With ask=always, startup cannot ask for approval or use a saved rule. Use a trusted system login shell such as /bin/sh. Otherwise check the shell and working directory in the exec PATH guide. Restart the Gateway or retry the local run.";

function prepare(cfg: OpenClawConfig, signal: AbortSignal, local?: LocalRun): Preparation {
  let failure = unavailable;
  let permission = permissionRequired;
  let permits: ((agentId?: string) => boolean) | undefined;
  const authorize = async ({ argv, cwd, env }: LoginShellPathInvocation) => {
    const [
      { listAgentIds, resolveAgentConfig },
      { resolveConfiguredToolPolicies },
      { resolveExecDefaults },
      { isToolAllowedByPolicyName },
      { loadExecApprovalsReadOnlyAsync },
      { resolveExecApprovalsFromFileInternal },
      { buildCwdBoundHashedArgPattern },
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
    const enabled = agents.filter((agentId) => {
      const agent = resolveAgentConfig(cfg, agentId);
      const sandboxMode = agent?.sandbox?.mode ?? cfg.agents?.defaults?.sandbox?.mode;
      const policy = resolveExecDefaults({
        cfg,
        agentId,
        sandboxAvailable: sandboxMode === "all",
        execApprovals: file,
        execOverrides: local ? local.execOverrides : { host: "gateway" },
      });
      return (
        policy.effectiveHost === "gateway" &&
        policy.security !== "deny" &&
        resolveConfiguredToolPolicies({
          cfg,
          agentId,
          agentTools: agent?.tools,
          sandboxMode,
        }).every((rule) => isToolAllowedByPolicyName("exec", rule))
      );
    });
    if (!enabled.length) {
      failure =
        "Gateway host execution was disabled at startup. Check the host policy and restart the Gateway or retry the local run.";
      throw new Error(failure);
    }
    const directory = await captureApprovedCwdSnapshot(cwd);
    const receiver = await prepareShellReceiver({ argv, cwd, env });
    if (!directory.ok || !receiver.ok) {
      throw new Error(unavailable);
    }
    if (!receiver.installed) {
      permission += " Lookup argPattern " + buildCwdBoundHashedArgPattern(argv, cwd);
      const current = await loadExecApprovalsReadOnlyAsync();
      const allowed = enabled.filter((agentId) => {
        const { agent, allowlist } = resolveExecApprovalsFromFileInternal({
          file: current,
          agentId,
        });
        return (
          agent.security !== "deny" &&
          agent.ask !== "always" &&
          matchShellReceiver(allowlist, receiver.realPath, argv, cwd)
        );
      });
      if (!allowed.length) {
        failure = permission;
        throw new Error(failure);
      }
      permits = (agentId) => (agentId ? allowed.includes(agentId) : agents.length === 1);
    }
    if (
      !(await revalidateSystemRunMutableFileBinding({ binding: receiver.binding, cwd, env })).ok ||
      !(await revalidateApprovedCwdSnapshot(directory.snapshot))
    ) {
      throw new Error(unavailable);
    }
    local?.assertActive();
    signal.throwIfAborted();
    const { dev, ino } = directory.snapshot.stat;
    return JSON.stringify([String(dev), String(ino), receiver.binding]);
  };
  return prepareShellPathFromLoginShell(
    { env: process.env, timeoutMs: resolveShellEnvFallbackTimeoutMs(process.env) },
    authorize,
  ).then(
    (path) => (path ? { path, permits, permission } : { error: failure }),
    () => ({ error: failure }),
  );
}

export function startGatewayShellPath(cfg: OpenClawConfig, signal: AbortSignal) {
  if (process.platform === "win32" || signal.aborted) {
    return;
  }
  const pending = prepare(cfg, signal);
  gateway = pending;
  signal.addEventListener(
    "abort",
    () => {
      if (gateway === pending) {
        gateway = undefined;
      }
    },
    { once: true },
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
  const pending = gateway ?? (run && localRuns.get(run));
  if (!pending) {
    if (process.platform === "win32") {
      return undefined;
    }
    throw new Error(
      "Login PATH has no active owner. Restart the Gateway or retry with openclaw agent --local.",
    );
  }
  const ready = await racePromiseWithAbortSignal(pending, signal);
  if ("error" in ready) {
    throw new Error(ready.error);
  }
  if (ready.permits && !ready.permits(agentId)) {
    throw new Error(ready.permission);
  }
  return ready.path;
}
