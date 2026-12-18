import type { SystemRunExecutionContext } from "../../packages/gateway-protocol/src/system-run-execution-context.js";
import type { GatewayNodesConfig } from "../config/types.gateway.js";
import type { ExecHostCommandParams } from "./bash-tools.exec-types.js";

export type ExecuteNodeHostCommandParams = ExecHostCommandParams & {
  workdir: string | undefined;
  executionContext?: SystemRunExecutionContext;
  pty?: boolean;
  sshNodes?: GatewayNodesConfig["ssh"];
  requestedNode?: string;
  boundNode?: string;
  foregroundWarnings?: string[];
  notifyOnExit?: boolean;
};
