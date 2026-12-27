import { z } from "zod";
import { WORKER_BUNDLE_PREWARM_VERSION } from "../../packages/gateway-protocol/src/schema/worker-admission.js";
import { parseWorkerCapacity } from "../../packages/gateway-protocol/src/worker-capacity.js";
import { workerProtocolObject } from "../worker/protocol-record.js";

export const NODE_RUNNER_INVENTORY_UPDATE_METHOD = "node.runnerInventory.update";
export const NODE_WORKER_SUPERVISOR_PROTOCOL_FEATURE = "node-worker-supervisor-v6";
const RETIRED_NODE_WORKER_SUPERVISOR_PROTOCOL_FEATURES = [
  "node-worker-supervisor-v1",
  "node-worker-supervisor-v2",
  "node-worker-supervisor-v3",
  "node-worker-supervisor-v4",
  "node-worker-supervisor-v5",
] as const;
export const NODE_WORKER_BUNDLE_RETENTION_VERSION = 1;
export const NODE_WORKER_BUNDLE_PREFETCH_VERSION = 1;
export const NODE_WORKER_BUNDLE_STATUS_VERSION = 1;
export const NODE_WORKER_PORTAL_STREAM_VERSION = 1;
export const NODE_WORKER_ENVIRONMENT_SESSION_VERSION = 1;
export const NODE_WORKER_STATUS_WAIT_VERSION = 1;
export const NODE_WORKER_REQUESTER_PROCESS_STOP_VERSION = 1;
export const NODE_WORKER_REQUESTER_PROCESS_STOP_LIFECYCLE_VERSION = 1;
export const NODE_WORKER_PREPARED_WORKSPACE_VERSION = 1;
export const NODE_WORKER_NATIVE_INFERENCE_VERSION = 1;
export const NODE_WORKER_INFERENCE_SETUP_ERROR =
  "Worker-local inference is not configured on this node. Add a compatible model under " +
  "models.providers with a usable credential in the node openclaw.json, set " +
  'nodeHost.workerRuns.isolation to "none", then restart the node host. ' +
  "If the node runs an older OpenClaw version, update it first.";
export const NODE_WORKER_PROMPT_CONTEXT_VERSION = 1;
export const NODE_WORKER_SANDBOX_EXEC_VERSION = 1;
export const NODE_WORKER_HOST_DISABLED_REASON_MAX_LENGTH = 1_024;
export const NODE_WORKSPACE_RESULT_VERSION = 2;
export const NODE_WORKSPACE_GIT_INSPECTION_VERSION = 1;
export const NODE_WORKER_WORKSPACE_QUIESCENCE_VERSION = 1;

export const NODE_RUNNER_UPDATE_REQUIRED_ISSUE = {
  code: "update-required",
  action: "update-and-reconnect",
  updateCommand: "openclaw update",
  headlessReconnectCommand: "openclaw node restart",
} as const;

export type NodeRunnerInventoryIssue =
  | typeof NODE_RUNNER_UPDATE_REQUIRED_ISSUE
  | { code: "worker-host-unavailable"; message: string };

export function nodeSandboxExecIsolationError(isolation: string): string {
  if (isolation === "windows") {
    return (
      "This device runs Windows, which OpenClaw device sessions don't support yet. " +
      "Use a Linux or macOS device, or run the session on the Gateway."
    );
  }
  return (
    `This device isolates sessions with nodeHost.workerRuns.isolation="${isolation}", ` +
    "which OpenClaw device sessions don't support yet. " +
    "Choose another approved device or run the session on the Gateway."
  );
}

export function resolveNodeSandboxExecIssue(workerHost: {
  sandboxExec?: number;
  sandboxExecIsolation?: string;
}): NodeRunnerInventoryIssue | undefined {
  if (workerHost.sandboxExec === NODE_WORKER_SANDBOX_EXEC_VERSION) {
    return undefined;
  }
  return workerHost.sandboxExecIsolation
    ? {
        code: "worker-host-unavailable",
        message: nodeSandboxExecIsolationError(workerHost.sandboxExecIsolation),
      }
    : NODE_RUNNER_UPDATE_REQUIRED_ISSUE;
}
const CapacitySnapshot = z.transform((value, context) => {
  const capacity = parseWorkerCapacity(value);
  if (!capacity) {
    context.addIssue({ code: "custom", message: "invalid worker capacity" });
    return z.NEVER;
  }
  return capacity;
});
const LaunchToolNames = z
  .array(z.string().min(1).max(64))
  .max(64)
  .refine((names) => new Set(names).size === names.length);
const WorkerHost = z
  .union([
    workerProtocolObject({
      enabled: z.literal(false),
      reason: z
        .string()
        .max(NODE_WORKER_HOST_DISABLED_REASON_MAX_LENGTH)
        .refine((value) => value.trim().length > 0)
        .optional(),
    }),
    workerProtocolObject({
      enabled: z.literal(true),
      capacity: CapacitySnapshot,
      bundlePrewarm: z.literal(WORKER_BUNDLE_PREWARM_VERSION).optional(),
      bundleRetention: z.literal(NODE_WORKER_BUNDLE_RETENTION_VERSION).optional(),
      bundlePrefetch: z.literal(NODE_WORKER_BUNDLE_PREFETCH_VERSION).optional(),
      bundleStatus: z.literal(NODE_WORKER_BUNDLE_STATUS_VERSION).optional(),
      portalStream: z.literal(NODE_WORKER_PORTAL_STREAM_VERSION).optional(),
      environmentSession: z.literal(NODE_WORKER_ENVIRONMENT_SESSION_VERSION).optional(),
      statusWait: z.literal(NODE_WORKER_STATUS_WAIT_VERSION).optional(),
      requesterProcessStop: z.literal(NODE_WORKER_REQUESTER_PROCESS_STOP_VERSION).optional(),
      requesterProcessStopLifecycle: z
        .literal(NODE_WORKER_REQUESTER_PROCESS_STOP_LIFECYCLE_VERSION)
        .optional(),
      deviceFolders: z.literal(true).optional(),
      preparedWorkspace: z.literal(NODE_WORKER_PREPARED_WORKSPACE_VERSION).optional(),
      capturedExecPolicy: z.literal(true).optional(),
      execMemoryBoundary: z.literal(true).optional(),
      workspaceResultVersion: z.literal(NODE_WORKSPACE_RESULT_VERSION).optional(),
      workspaceGitInspection: z.literal(NODE_WORKSPACE_GIT_INSPECTION_VERSION).optional(),
      publicationIntegration: z.literal(1).optional(),
      workspaceQuiescence: z.literal(NODE_WORKER_WORKSPACE_QUIESCENCE_VERSION).optional(),
      launchToolNames: LaunchToolNames.optional(),
      idleRetention: z.literal(true).optional(),
      localMcp: z.literal(true).optional(),
      nativeInference: z.literal(NODE_WORKER_NATIVE_INFERENCE_VERSION).optional(),
      promptContext: z.literal(NODE_WORKER_PROMPT_CONTEXT_VERSION).optional(),
      sandboxExec: z.literal(NODE_WORKER_SANDBOX_EXEC_VERSION).optional(),
      sandboxExecIsolation: z.enum(["filesystem", "container", "windows"]).optional(),
    }).refine(
      (host) =>
        (host.bundleStatus === undefined || host.bundleRetention !== undefined) &&
        (host.requesterProcessStopLifecycle === undefined || host.requesterProcessStop === 1) &&
        (host.capacity.reclaimableIdle === undefined || host.idleRetention === true) &&
        (host.sandboxExec === undefined || host.sandboxExecIsolation === undefined),
    ),
  ])
  .transform((host) => {
    for (const [key, value] of Object.entries(host)) {
      if (value === undefined) {
        Reflect.deleteProperty(host, key);
      }
    }
    return host;
  });
export type NodeWorkerCapacitySnapshot = Readonly<z.infer<typeof CapacitySnapshot>>;
export type NodeWorkerHostDeclaration = z.infer<typeof WorkerHost>;

const RunnerInventory = z.union([
  workerProtocolObject({ protocolFeatures: z.tuple([]).readonly() }),
  workerProtocolObject({
    protocolFeatures: z
      .tuple([z.enum(RETIRED_NODE_WORKER_SUPERVISOR_PROTOCOL_FEATURES)])
      .readonly(),
    workerRuns: z.unknown().optional(),
    workerHost: z.unknown().optional(),
  })
    .refine((value) => Object.keys(value).length <= 2)
    .transform(({ protocolFeatures }) => ({ protocolFeatures })),
  workerProtocolObject({
    protocolFeatures: z.tuple([z.literal(NODE_WORKER_SUPERVISOR_PROTOCOL_FEATURE)]).readonly(),
    workerHost: WorkerHost,
  }),
]);
export type NodeRunnerInventoryDeclaration = z.infer<typeof RunnerInventory>;

export function parseNodeRunnerInventoryDeclaration(
  value: unknown,
): NodeRunnerInventoryDeclaration | null {
  return RunnerInventory.safeParse(value).data ?? null;
}

export function formatNodeRunnerInventoryIssue(
  nodeId: string,
  issue: NodeRunnerInventoryIssue,
): string {
  return issue.code === "worker-host-unavailable"
    ? `device worker node ${nodeId} cannot host sessions: ${issue.message}`
    : `device worker node ${nodeId} requires an update before it can host sessions; stop the node, run ${issue.updateCommand}, then start the node again. If the update succeeds but the device is still refused, this Gateway may need a newer release than the device's update channel offers`;
}

export function createNodeRunnerInventoryIssueError(
  nodeId: string,
  issue: NodeRunnerInventoryIssue,
): Error {
  const error = new Error(formatNodeRunnerInventoryIssue(nodeId, issue));
  return issue.code === "update-required"
    ? Object.assign(error, {
        code: "node_runner_update_required",
        name: "NodeRunnerUpdateRequiredError",
      })
    : error;
}

export function resolveNodeWorkerExecutionIssue(
  workerHost: NodeWorkerHostDeclaration,
): NodeRunnerInventoryIssue | undefined {
  return workerHost.enabled &&
    (workerHost.capturedExecPolicy !== true ||
      workerHost.promptContext !== NODE_WORKER_PROMPT_CONTEXT_VERSION)
    ? NODE_RUNNER_UPDATE_REQUIRED_ISSUE
    : undefined;
}
