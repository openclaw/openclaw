import type { ExecAsk, ExecSecurity, ExecTarget } from "../infra/exec-approvals-core.js";

export type ExecToolRoutingDefaults = {
  host?: ExecTarget;
  security?: ExecSecurity;
  ask?: ExecAsk;
  node?: string;
  nodeCwd?: string;
};
