import type { SystemRunExecutionContext } from "../../packages/gateway-protocol/src/system-run-execution-context.js";
import type { ExecMachine } from "./bash-tools.exec-ssh.js";
import type { ExecHostCommandParams } from "./bash-tools.exec-types.js";

export type ExecuteNodeHostCommandParams = ExecHostCommandParams & {
  workdir: string | undefined;
  executionContext?: SystemRunExecutionContext;
  pty?: boolean;
  machine?: ExecMachine;
  requestedNode?: string;
  boundNode?: string;
  foregroundWarnings?: string[];
  notifyOnExit?: boolean;
};
