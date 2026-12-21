export const MATERIALIZED_SANDBOX_SKILLS_WORKSPACE_PARTS = [".openclaw", "sandbox-skills"] as const;
export const MATERIALIZED_SANDBOX_SKILLS_WORKSPACE =
  MATERIALIZED_SANDBOX_SKILLS_WORKSPACE_PARTS.join("/");

export const MATERIALIZED_SANDBOX_DOCS_PARTS = [".openclaw", "sandbox-docs"] as const;
export const MATERIALIZED_SANDBOX_DOCS = MATERIALIZED_SANDBOX_DOCS_PARTS.join("/");

export const MANAGED_SANDBOX_SKILLS_PATH_JS = `
const MATERIALIZED_SANDBOX_SKILLS_WORKSPACE = ${JSON.stringify(MATERIALIZED_SANDBOX_SKILLS_WORKSPACE)};
function isManagedSandboxSkillsPath(relativePath) {
  return (
    relativePath === MATERIALIZED_SANDBOX_SKILLS_WORKSPACE ||
    relativePath.startsWith(MATERIALIZED_SANDBOX_SKILLS_WORKSPACE + "/")
  );
}`;
