import path from "node:path";

export {
  makeMigrationConfigRuntime as makeConfigRuntime,
  makeMigrationContext as makeContext,
  writeMigrationTestFile as writeFile,
} from "openclaw/plugin-sdk/test-fixtures";

export function makeHermesPaths(root: string, sourceName = "hermes") {
  const stateDir = path.join(root, "state");
  return {
    root,
    source: path.join(root, sourceName),
    workspaceDir: path.join(root, "workspace"),
    stateDir,
    reportDir: path.join(root, "report"),
    agentDir: path.join(stateDir, "agents", "main", "agent"),
  };
}
