import type { WorkerToolSurface } from "../../packages/gateway-protocol/src/schema/worker-gateway-tool.js";
import type { ExecToolDefaults } from "../agents/bash-tools.exec-types.js";
import { createCoreCodingTools } from "../agents/core-coding-tools.js";
import type { PreparedGitHubToolEnvironment } from "../agents/github-tool-identity.types.js";
import { projectEffectiveExecPolicy } from "../agents/session-permission-exec-mode.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { SkillSnapshot } from "../skills/types.js";
import type { WorkerLaunchPlan, WorkerToolAuthority } from "./launch-descriptor.js";
import type { NodeExecutionContext } from "./node-execution-context.js";

export const WORKER_TOOL_CONFIG = { plugins: { enabled: false } } satisfies OpenClawConfig;

/** Gateway definition preparation and placement execution use the same constructors. */
export function createWorkerPlacementTools(params: {
  policy: WorkerToolSurface["policy"];
  cwd: string;
  containmentRoot: string;
  execAuthority: WorkerToolAuthority["exec"];
  permissionMode?: WorkerLaunchPlan["assignment"]["permissionMode"];
  agentId: string;
  sessionKey: string;
  sessionId: string;
  runId: string;
  github?: PreparedGitHubToolEnvironment;
  nodeExecution?: NodeExecutionContext;
  skillsSnapshot?: SkillSnapshot;
  createApprovalTransport?: ExecToolDefaults["createApprovalTransport"];
}) {
  // Workers have no node/sandbox execution transport; host approval grants are not portable.
  const execUnavailable =
    params.execAuthority === undefined ||
    params.execAuthority.host === "sandbox" ||
    params.execAuthority.host === "node";
  const execAuthority = params.execAuthority ?? {
    host: "gateway" as const,
    security: "deny" as const,
    ask: "off" as const,
  };
  const policy = projectEffectiveExecPolicy({
    base: execAuthority,
    overrides: execAuthority,
    permissionPolicy: params.permissionMode ? { mode: params.permissionMode } : undefined,
  });
  const processOwner = {
    agentId: params.agentId,
    sessionKey: params.sessionKey,
    scopeKey: params.sessionKey,
  };
  return createCoreCodingTools({
    ...params.policy,
    skillsSnapshot: params.skillsSnapshot,
    codingRoot: params.cwd,
    containmentRoot: params.containmentRoot,
    includeBaseCodingTools: true,
    shellTools: execUnavailable ? "patch-only" : "full",
    execDefaults: {
      ...params.policy.execDefaults,
      // Only the node can authorize an executable directory on its own filesystem.
      pathPrepend: params.policy.execDefaults?.pathPrepend?.filter((dir) =>
        params.nodeExecution?.pathPrepend?.includes(dir),
      ),
      ...(params.nodeExecution && {
        preparedLocalToolEnv: {
          ...(params.nodeExecution.gitConfigFile && {
            GIT_CONFIG_SYSTEM: params.nodeExecution.gitConfigFile,
          }),
          ...(params.nodeExecution.toolData && {
            OPENCLAW_WORKER_TOOL_DATA: JSON.stringify(params.nodeExecution.toolData),
          }),
        },
      }),
      ...policy,
      workerMemoryBoundary: params.execAuthority?.memoryBoundary,
      strictInlineEval: execAuthority.strictInlineEval,
      safeBins: execAuthority.safeBins ?? [],
      node: execAuthority.host === "node" ? execAuthority.node : undefined,
      createApprovalTransport: params.createApprovalTransport,
      autoReviewer: () => {
        throw new Error("Worker automatic review requires the Gateway approval transport");
      },
      // Definition preparation has no connection; it must never fall back to local RPC.
      nonInteractiveApproval: !params.createApprovalTransport,
      approvalFollowupText:
        "Worker exec approval is unavailable. Reconnect to an updated Gateway and retry.",
      config: WORKER_TOOL_CONFIG,
      // The Gateway secret store is not delegated to the worker's scratch state.
      preparedStoreEnvironment: {},
      // Synthetic worker keys have no lineage in the Gateway's session database.
      preparedSubagentExecution: false,
      ...(params.github ? { preparedRunEnvironment: params.github } : {}),
      commandHighlighting: false,
      ...processOwner,
      allowBackground: true,
      runId: params.runId,
      notifySessionKey: params.sessionKey,
      sessionId: params.sessionId,
      eventRouting: { preserveSessionKey: false },
    },
    processDefaults: { ...processOwner, includeAncestors: false },
  });
}
