import { registerSecretValueForRedaction } from "../logging/secret-redaction-registry.js";
import type { WorkerLaunchDescriptor } from "../worker/launch-descriptor.js";
import { buildWorkerProcessTurn } from "../worker/worker-process-protocol.js";
import { nodeWorkerLaunchSecrets } from "./node-worker-child-secrets.js";
import { openNodeWorkerGatewayProxy } from "./node-worker-gateway-relay.js";
import type { NodeWorkerTerminalOutcome } from "./node-worker-launch-observation.js";
import { createNodeWorkerCredentialScrubber } from "./node-worker-output.js";
import type {
  NodeWorkerActiveTurn,
  NodeWorkerChildLifecycleOptions,
  NodeWorkerRunningChild,
} from "./node-worker-supervisor-ownership.js";

export function createNodeWorkerTurnRouter(env: NodeJS.ProcessEnv | undefined) {
  return async (
    active: NodeWorkerRunningChild,
    turn: NodeWorkerActiveTurn,
    descriptor: WorkerLaunchDescriptor,
    secrets: string[],
  ): Promise<WorkerLaunchDescriptor> => {
    const proxy = env && (await openNodeWorkerGatewayProxy(descriptor.connectionEndpoint, env));
    if (!proxy) {
      return descriptor;
    }
    turn.gatewayProxy = proxy;
    void turn.done.then(proxy.close);
    Object.assign(
      active.scrubber,
      createNodeWorkerCredentialScrubber([...secrets, proxy.endpoint.socketPath]),
    );
    return { ...descriptor, connectionEndpoint: proxy.endpoint };
  };
}

export function buildRoutedNodeWorkerProcessTurn(
  descriptor: WorkerLaunchDescriptor,
  idleRetention: boolean,
  assertWorkspaceCurrent?: () => void,
) {
  return buildWorkerProcessTurn(descriptor, idleRetention, Boolean(assertWorkspaceCurrent), true);
}

export function withNodeWorkerGatewayPinError(
  active: NodeWorkerRunningChild,
  outcome: NodeWorkerTerminalOutcome,
): NodeWorkerTerminalOutcome {
  const pinError = active.turn?.gatewayProxy?.pinError;
  return pinError && outcome.state === "failed"
    ? { ...outcome, errorText: pinError.message }
    : outcome;
}

export function registerNodeWorkerTurnSecrets(
  descriptor: WorkerLaunchDescriptor,
  options: Pick<
    NodeWorkerChildLifecycleOptions,
    "nativeInferenceSnapshot" | "managedIdentityTransport"
  >,
): string[] {
  const secrets = nodeWorkerLaunchSecrets(
    descriptor,
    options.nativeInferenceSnapshot,
    options.managedIdentityTransport,
  );
  for (const secret of secrets) {
    registerSecretValueForRedaction(secret);
  }
  return secrets;
}
