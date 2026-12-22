import { testWorkerDescriptor } from "../node-host/node-worker-supervisor.test-support.js";
import type { WorkerLaunchDescriptor } from "./launch-descriptor.js";

export function createWorkerLaunchDescriptorForTest({
  admission,
  assignment,
  connectionEndpoint,
}: {
  admission?: Partial<WorkerLaunchDescriptor["admission"]>;
  assignment?: Partial<
    Omit<WorkerLaunchDescriptor["assignment"], "permissionMode" | "workerContainmentRoot">
  >;
  connectionEndpoint?: WorkerLaunchDescriptor["connectionEndpoint"];
} = {}): WorkerLaunchDescriptor {
  const descriptor = testWorkerDescriptor(
    "/tmp/openclaw-worker/workspace",
    "Inspect the workspace.",
  );
  return {
    ...descriptor,
    connectionEndpoint: connectionEndpoint ?? {
      kind: "unix",
      socketPath: "/tmp/openclaw-worker/gateway.sock",
    },
    admission: {
      ...descriptor.admission,
      credential: "worker-fixture-value",
      ownerEpoch: 1,
      handshake: { ...descriptor.admission.handshake, openclawVersion: "2026.7.12" },
      ...admission,
    },
    assignment: {
      ...descriptor.assignment,
      operationalRunInstance: { instanceId: "instance-run-1", runId: "run-1" },
      ...assignment,
    },
  };
}
