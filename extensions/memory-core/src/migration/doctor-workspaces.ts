export async function resolveConfiguredWorkspaces(
  config: unknown,
  env: NodeJS.ProcessEnv,
): Promise<string[]> {
  const { resolveMemoryWorkspaces } = await import("openclaw/plugin-sdk/memory-core-host-status");
  return resolveMemoryWorkspaces(config as Parameters<typeof resolveMemoryWorkspaces>[0], {
    env,
  }).map((entry) => entry.workspaceDir);
}
