import { assert, expect, it } from "vitest";
import { NODE_WORKER_ENVIRONMENT_STOP_COMMAND } from "../../infra/node-commands.js";
import {
  parseNodeWorkerWorkspaceExecInput,
  type NodeWorkerWorkspaceExecInput,
} from "../../worker/node-workspace-protocol.js";
import {
  NODE_WORKSPACE_GIT_INSPECTION_COMMAND,
  workerGitInspectionArgv,
} from "../../worker/workspace-git-policy.js";
import {
  createManager,
  environment,
  startRequest,
  transport,
  withWorkspaceDrain,
  workspaceReply,
  workspaceTransfer,
} from "./node-worker-tunnel.test-support.js";

it("negotiates node-owned inspections before dispatch", async () => {
  const nodeTransport = transport();
  const [node] = await nodeTransport.listCurrentNodes();
  assert(node);
  let supported = false;
  nodeTransport.getCurrentNode = async () => ({
    ...node,
    workerHost: {
      ...node.workerHost,
      ...(supported ? { workspaceGitInspection: 1 as const } : {}),
    },
  });
  const requests: NodeWorkerWorkspaceExecInput[] = [];
  nodeTransport.invoke = withWorkspaceDrain(async ({ command, params, onDispatchReady }) => {
    onDispatchReady?.("workspace-invoke");
    if (command === NODE_WORKER_ENVIRONMENT_STOP_COMMAND) {
      return { ok: true, payloadJSON: "null" };
    }
    requests.push(parseNodeWorkerWorkspaceExecInput(JSON.stringify(params)));
    return workspaceReply("/node/workspace", { stdout: "inspected\n" });
  });
  const manager = createManager(environment(), {
    getTransport: () => nodeTransport,
    workspaceTransfer: workspaceTransfer({ prepareRepository: async () => {} }),
  });
  manager.bindWorkspaceBindingResolver(async () => ({
    source: {
      kind: "repository",
      baseCommit: "a".repeat(40),
      baseManifestRef: "sha256:" + "b".repeat(64),
    },
    manifestRef: "sha256:" + "b".repeat(64),
    remoteWorkspaceDir: "/node/workspace",
  }));
  const handle = await manager.start(startRequest());
  const base = "a".repeat(40);
  try {
    for (const operation of ["head", "staged"] as const) {
      const run = () =>
        handle.runWorkspaceCommand({
          argv: workerGitInspectionArgv("/node/workspace", base, operation),
          transportRetry: "never",
        });
      supported = false;
      const before = requests.length;
      await expect(run()).rejects.toThrow("update and reconnect the node host");
      expect(requests).toHaveLength(before);
      supported = true;
      await expect(run()).resolves.toMatchObject({ code: 0, stdout: "inspected\n" });
      expect(requests.at(-1)?.argv).toEqual([
        NODE_WORKSPACE_GIT_INSPECTION_COMMAND,
        "/node/workspace",
        base,
        operation,
      ]);
    }
  } finally {
    await handle.stop();
  }
});
