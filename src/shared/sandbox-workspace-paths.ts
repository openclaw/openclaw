/** Reserved runtime projection, not project-owned .openclaw content. */
export const MATERIALIZED_SANDBOX_SKILLS_WORKSPACE_PARTS = [".openclaw", "sandbox-skills"] as const;
export const MATERIALIZED_SANDBOX_SKILLS_WORKSPACE =
  MATERIALIZED_SANDBOX_SKILLS_WORKSPACE_PARTS.join("/");

const AGENT_WORKDIR_SANDBOX_SKILLS_ROOT = "/openclaw";

export function resolveAgentWorkdirSandboxSkillsRoot(params: {
  workspaceAccess?: string;
  workdir?: string;
}): string | undefined {
  const workdir = params.workdir?.replace(/\/+/g, "/").replace(/\/+$/, "");
  return params.workspaceAccess === "ro" && workdir === "/agent"
    ? AGENT_WORKDIR_SANDBOX_SKILLS_ROOT
    : undefined;
}

export const MANAGED_SANDBOX_SKILLS_PATH_JS = `
const MATERIALIZED_SANDBOX_SKILLS_WORKSPACE = ${JSON.stringify(MATERIALIZED_SANDBOX_SKILLS_WORKSPACE)};
function isManagedSandboxSkillsPath(relativePath) {
  return (
    relativePath === MATERIALIZED_SANDBOX_SKILLS_WORKSPACE ||
    relativePath.startsWith(MATERIALIZED_SANDBOX_SKILLS_WORKSPACE + "/")
  );
}`;
