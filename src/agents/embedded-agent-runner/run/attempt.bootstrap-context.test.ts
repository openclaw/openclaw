import path from "node:path";
import { expect, it } from "vitest";
import {
  remapInjectedContextFilesToWorkspace,
  resolveEmbeddedBootstrapWorkspace,
} from "./bootstrap-workspace.js";

it("remaps workspace context paths while preserving outside references", () => {
  const files = [
    { path: "/real/workspace/AGENTS.md", content: "agents" },
    { path: "/real/workspace/nested/SOUL.md", content: "soul" },
    { path: "/real/workspace/..context/USER.md", content: "dot-prefixed context" },
    { path: "/outside/README.md", content: "outside" },
  ];
  expect(
    remapInjectedContextFilesToWorkspace({
      files,
      sourceWorkspaceDir: "/real/workspace",
      targetWorkspaceDir: "/sandbox/workspace",
    }),
  ).toEqual([
    { path: "/sandbox/workspace/AGENTS.md", content: "agents" },
    { path: "/sandbox/workspace/nested/SOUL.md", content: "soul" },
    { path: "/sandbox/workspace/..context/USER.md", content: "dot-prefixed context" },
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
