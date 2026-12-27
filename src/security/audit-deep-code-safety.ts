import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { SecurityAuditFinding } from "./audit.types.js";

export async function collectDeepCodeSafetyFindings(params: {
  cfg: OpenClawConfig;
  stateDir: string;
  env?: NodeJS.ProcessEnv;
  deep: boolean;
  workspaceDir?: string;
}): Promise<SecurityAuditFinding[]> {
  if (!params.deep) {
    return [];
  }

  const auditDeep = await import("./audit.deep.runtime.js");
  return [
    ...(await auditDeep.collectPluginsCodeSafetyFindings({
      env: params.env,
      cfg: params.cfg,
      workspaceDir: params.workspaceDir,
      stateDir: params.stateDir,
    })),
    ...(await auditDeep.collectInstalledSkillsCodeSafetyFindings({
      cfg: params.cfg,
      stateDir: params.stateDir,
      workspaceDir: params.workspaceDir,
    })),
  ];
}
