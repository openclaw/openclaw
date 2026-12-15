export function parseNodeHostInvocation(
  args: string[],
  env: NodeJS.ProcessEnv,
): { rootArgs: string[] } | null;

export type NodeHostRuntime = {
  entryPath: string;
  packageRoot: string;
  manifest: { name: string; version: string };
  runtimeRoot?: string;
};

export function resolveNodeHostRuntimeSelection(
  installed: NodeHostRuntime,
  runtimeDirectory: string,
  compareVersions: (left: string, right: string) => number | null,
): { runtime: NodeHostRuntime; error?: unknown };

export function isNodeHostLauncherChild(): boolean;
export function runNodeHostLauncher(params: {
  entryPath: string;
  packageRoot: string;
}): Promise<boolean>;
