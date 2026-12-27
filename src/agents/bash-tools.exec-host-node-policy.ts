import { isDeepStrictEqual } from "node:util";
import { readRuntimeConfig } from "../config/runtime-snapshot.js";
import { resolveSshNodeCommands } from "../gateway/node-command-policy.js";
import type { ExecAsk, ExecSecurity } from "../infra/exec-approvals.js";
import type { ExecuteNodeHostCommandParams } from "./bash-tools.exec-host-node.types.js";
import * as execHostShared from "./bash-tools.exec-host-shared.js";
import type { ExecMachine } from "./bash-tools.exec-ssh.js";
import { describeMissingSshAccess, resolveAgentSshNodes } from "./tools/ssh-nodes.js";

export type NodeGatewayDispatchAuthority =
  | "current-policy"
  | "human-approval"
  | "auto-review"
  | "ask-fallback";

export type NodeGatewayPolicyCheckpoint = {
  hostSecurity: ExecSecurity;
  hostAsk: ExecAsk;
  askFallback: ExecSecurity;
};

export async function assertCurrentNodeGatewayPolicyAllowsDispatch(params: {
  request: ExecuteNodeHostCommandParams;
  machine?: ExecMachine;
  authority: NodeGatewayDispatchAuthority;
  currentPolicyAllows?: (policy: { hostSecurity: ExecSecurity; hostAsk: ExecAsk }) => boolean;
  fallbackPolicy?: NodeGatewayPolicyCheckpoint;
}): Promise<void> {
  if (params.machine) {
    const config = readRuntimeConfig();
    const current = resolveAgentSshNodes(config, params.request.agentId)?.[params.machine.name];
    if (
      !isDeepStrictEqual(current, params.machine.settings) ||
      !resolveSshNodeCommands(config).includes("system.run")
    ) {
      throw execHostShared.execDeniedError(
        [
          "exec denied: SSH destination or command access changed",
          describeMissingSshAccess(config, params.request.agentId),
        ]
          .filter(Boolean)
          .join(". "),
        { deniedReason: "ssh-access-changed" },
      );
    }
  }
  if (params.request.bypassHostApprovalFloors) {
    return;
  }
  const current = await execHostShared.resolveExecHostApprovalContext({
    agentId: params.request.agentId,
    security: params.request.security,
    ask: params.request.ask,
    host: "node",
  });
  if (current.hostSecurity === "deny") {
    throw execHostShared.execDeniedError("exec denied: host=node security=deny");
  }
  if (params.authority === "human-approval") {
    return;
  }
  if (params.authority === "auto-review") {
    if (current.hostAsk === "always") {
      throw new Error("exec denied: host=node ask=always requires human approval");
    }
    return;
  }
  if (params.authority === "ask-fallback") {
    const expected = params.fallbackPolicy;
    if (
      !expected ||
      current.hostSecurity !== expected.hostSecurity ||
      current.hostAsk !== expected.hostAsk ||
      current.askFallback !== expected.askFallback
    ) {
      throw new Error("exec denied: host=node fallback policy changed before dispatch");
    }
    return;
  }
  if (!params.currentPolicyAllows?.(current)) {
    throw new Error("exec denied: host=node policy changed before dispatch");
  }
}
