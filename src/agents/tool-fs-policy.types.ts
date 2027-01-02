import type { SessionPermissionMode } from "../../packages/gateway-protocol/src/schema/sessions-row.js";
import type { ExecPolicyCeiling } from "../infra/exec-policy.js";

export type PreparedSessionPermissionPolicy = Readonly<{
  root: string;
  mode: SessionPermissionMode;
  fullAccessConsentSessionId?: string;
  sourceMode?: SessionPermissionMode;
  sourceRoot?: string;
  execPolicy?: ExecPolicyCeiling;
}>;

export type ToolFsPolicy = {
  workspaceOnly: boolean;
  readOnly?: boolean;
  root?: string;
  readOnlyRoots?: string[];
};
