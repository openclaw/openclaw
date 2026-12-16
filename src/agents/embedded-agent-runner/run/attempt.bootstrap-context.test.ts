import path from "node:path";
import { expect, it } from "vitest";
import { resolveEmbeddedBootstrapWorkspace } from "./bootstrap-workspace.js";

it("remaps workspace context paths while preserving outside references", async () => {
  const sourceWorkspaceDir = path.resolve("/real/workspace");
  const targetWorkspaceDir = path.resolve("/sandbox/workspace");
  const files = [
    { path: path.join(sourceWorkspaceDir, "AGENTS.md"), content: "agents" },
    { path: path.join(sourceWorkspaceDir, "nested/SOUL.md"), content: "soul" },
    { path: path.join(sourceWorkspaceDir, "..context/USER.md"), content: "dot-prefixed context" },
    { path: path.resolve("/outside/README.md"), content: "outside" },
  ];
  const workspace = await resolveEmbeddedBootstrapWorkspace(
    {},
    {
      resolvedWorkspace: sourceWorkspaceDir,
      effectiveWorkspace: targetWorkspaceDir,
      sessionAgentId: "main",
    },
  );
  expect(workspace.remapContextFiles(files)).toEqual([
    { path: path.join(targetWorkspaceDir, "AGENTS.md"), content: "agents" },
    { path: path.join(targetWorkspaceDir, "nested/SOUL.md"), content: "soul" },
    { path: path.join(targetWorkspaceDir, "..context/USER.md"), content: "dot-prefixed context" },
    files[3],
  ]);
});

it("keeps direct callers on their supplied workspace and remaps only prompt paths", async () => {
  const setup = {
    resolvedWorkspace: path.resolve("/session/project"),
    effectiveWorkspace: path.resolve("/sandbox/project"),
    sessionAgentId: "main",
  };
  const local = await resolveEmbeddedBootstrapWorkspace({}, setup);
  expect(local.workspaceDir).toBe(setup.resolvedWorkspace);
  expect(local.executionWorkspaceDir).toBe(setup.resolvedWorkspace);
  const file = { path: path.resolve("/session/project/AGENTS.md"), content: "local" };
  expect(local.remapContextFiles([file])).toEqual([
    { ...file, path: path.resolve("/sandbox/project/AGENTS.md") },
  ]);

  const explicit = await resolveEmbeddedBootstrapWorkspace(
    {
      config: { agents: { entries: { main: { workspace: path.resolve("/agent/home") } } } },
      bootstrapWorkspaceDir: path.resolve("/session/agent"),
    },
    setup,
  );
  expect(explicit.workspaceDir).toBe(path.resolve("/session/agent"));
  expect(explicit.executionWorkspaceDir).toBe(setup.resolvedWorkspace);
  expect(explicit.remapContextFiles([file])).toEqual([file]);
});
