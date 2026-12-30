import type { SystemRunExecutionContext } from "../../packages/gateway-protocol/src/system-run-execution-context.js";
import type { GatewayNodesConfig } from "../config/types.gateway.js";
import type { ExecHostCommandParams } from "./bash-tools.exec-types.js";

export type ExecuteNodeHostCommandParams = ExecHostCommandParams & {
  workdir: string | undefined;
  executionContext?: SystemRunExecutionContext;
  pty?: boolean;
  sshNodes?: GatewayNodesConfig["ssh"];
  missingSshAccess?: string;
  deniedSshNodes?: { nodeId: string; displayName: string }[];
  requestedNode?: string;
  boundNode?: string;
  foregroundWarnings?: string[];
  notifyOnExit?: boolean;
  /**
   * A placed session's command: review it as a host=node command on the hosting
   * device, but run it in the placement sandbox instead of node system.run.
   */
  placementDispatch?: PlacementNodeDispatch;
};

type PlacementNodeDispatch = {
  /** Runs an approval resolved after the tool returned; resolves with the finished command. */
  deferred(): Promise<{
    stdout?: string;
    error?: string | null;
    exitCode?: number | null;
    timedOut?: boolean;
  }>;
};
