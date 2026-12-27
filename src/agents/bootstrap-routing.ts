import { isAcpSessionKey, isSubagentSessionKey } from "../routing/session-key.js";
import {
  isFirstRunWelcomeInputProvenance,
  type InputProvenance,
} from "../sessions/input-provenance.js";
import type { BootstrapContextRunKind, BootstrapMode } from "./bootstrap-mode.js";
import { resolveBootstrapMode } from "./bootstrap-mode.js";
import {
  DEFAULT_BOOTSTRAP_FILENAME,
  isWorkspaceSetupCompleted,
  type WorkspaceBootstrapFile,
} from "./workspace.js";

export function isPrimaryBootstrapRun(sessionKey?: string): boolean {
  return !isSubagentSessionKey(sessionKey) && !isAcpSessionKey(sessionKey);
}

export async function resolveWorkspaceBootstrapRouting(params: {
  isWorkspaceBootstrapPending: (workspaceDir: string) => Promise<boolean>;
  isWorkspaceSetupCompleted?: (workspaceDir: string) => Promise<boolean>;
  bootstrapFilesProvideAccess?: boolean;
  bootstrapContextRunKind?: BootstrapContextRunKind;
  trigger?: string;
  inputProvenance?: InputProvenance;
  sessionKey?: string;
  isPrimaryRun: boolean;
  isCanonicalWorkspace?: boolean;
  effectiveWorkspace: string;
  resolvedWorkspace: string;
  hasBootstrapFileAccess: boolean;
  bootstrapFiles?: readonly WorkspaceBootstrapFile[];
}): Promise<{
  bootstrapMode: BootstrapMode;
  deliversCompleteWorkspaceContext: boolean;
  includeBootstrapInSystemContext: boolean;
  bootstrapCompleted: boolean;
}> {
  const hasBootstrapContent =
    params.bootstrapFiles?.some(
      (file) =>
        file.name === DEFAULT_BOOTSTRAP_FILENAME &&
        !file.missing &&
        typeof file.content === "string" &&
        file.content.trim().length > 0,
    ) ?? false;
  const workspaceBootstrapPending =
    hasBootstrapContent || (await params.isWorkspaceBootstrapPending(params.resolvedWorkspace));
  const bootstrapMode = resolveBootstrapMode({
    bootstrapPending: workspaceBootstrapPending,
    runKind: params.bootstrapContextRunKind ?? "default",
    // The scripted welcome is the first reply, so BOOTSTRAP.md waits for the user's own message.
    isInteractiveUserFacing:
      (params.trigger === "user" || params.trigger === "manual") &&
      !isFirstRunWelcomeInputProvenance(params.inputProvenance),
    isPrimaryRun: params.isPrimaryRun,
    isCanonicalWorkspace:
      (params.isCanonicalWorkspace ?? true) &&
      params.effectiveWorkspace === params.resolvedWorkspace,
    hasBootstrapFileAccess:
      params.hasBootstrapFileAccess ||
      (params.bootstrapFilesProvideAccess !== false && hasBootstrapContent),
  });
  return {
    bootstrapMode,
    deliversCompleteWorkspaceContext: bootstrapMode === "full" || !workspaceBootstrapPending,
    includeBootstrapInSystemContext: bootstrapMode === "full",
    bootstrapCompleted:
      !workspaceBootstrapPending &&
      params.isPrimaryRun &&
      (await (params.isWorkspaceSetupCompleted ?? isWorkspaceSetupCompleted)(
        params.resolvedWorkspace,
      )),
  };
}
