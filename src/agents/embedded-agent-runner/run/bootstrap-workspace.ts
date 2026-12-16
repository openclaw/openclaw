import path from "node:path";
import { isPathRelativeEscape } from "@openclaw/fs-safe/path";
import { hasAgentRosterProperty, resolveAgentWorkspaceDir } from "../../agent-scope-config.js";
import type { EmbeddedContextFile } from "../../embedded-agent-helpers/context-file.js";
import { resolveRunBootstrapWorkspaceDir } from "../../workspace-run.js";

export async function resolveEmbeddedBootstrapWorkspace(
  run: Pick<
    Parameters<typeof resolveRunBootstrapWorkspaceDir>[0],
    "config" | "sessionRoot" | "bootstrapWorkspaceDir" | "requireWorkspaceOnly"
  >,
  setup: { resolvedWorkspace: string; effectiveWorkspace: string; sessionAgentId: string },
) {
  // Attempts and standalone compaction must read the same agent files. Only
  // project instructions are layered from a distinct execution root.
  const workspaceDir = await resolveRunBootstrapWorkspaceDir({
    ...run,
    bootstrapWorkspaceDir:
      run.bootstrapWorkspaceDir ??
      (run.config && hasAgentRosterProperty(run.config)
        ? resolveAgentWorkspaceDir(run.config, setup.sessionAgentId)
        : undefined),
    workspaceDir: setup.resolvedWorkspace,
    agentId: setup.sessionAgentId,
  });
  return {
    workspaceDir,
    executionWorkspaceDir: run.sessionRoot ?? setup.resolvedWorkspace,
    remapContextFiles: (files: EmbeddedContextFile[]) =>
      remapInjectedContextFilesToWorkspace({
        files,
        sourceWorkspaceDir: workspaceDir,
        targetWorkspaceDir:
          workspaceDir === setup.resolvedWorkspace ? setup.effectiveWorkspace : workspaceDir,
      }),
  };
}

export function remapInjectedContextFilesToWorkspace(params: {
  files: EmbeddedContextFile[];
  sourceWorkspaceDir: string;
  targetWorkspaceDir: string;
}): EmbeddedContextFile[] {
  if (params.sourceWorkspaceDir === params.targetWorkspaceDir) {
    return params.files;
  }
  return params.files.map((file) => {
    const relative = path.relative(params.sourceWorkspaceDir, file.path);
    return !isPathRelativeEscape(relative)
      ? {
          ...file,
          path:
            relative === ""
              ? params.targetWorkspaceDir
              : path.join(params.targetWorkspaceDir, relative),
        }
      : file;
  });
}
