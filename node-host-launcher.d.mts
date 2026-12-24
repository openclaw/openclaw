export function isNodeHostLauncherChild(): boolean;
export function runNodeHostLauncher(options: {
  entryPath: string;
  packageRoot: string;
}): Promise<boolean>;
export function parseInvocation(
  args: string[],
  env: NodeJS.ProcessEnv,
): { rootArgs: string[] } | null;
export function selectManagedNodeRuntime(
  runtimeDirectory: string,
  packageVersion: string,
  compareVersions: (left: string, right: string) => number | null,
):
  | { manifest: { version: string; openclaw?: { schemaVersions?: { state?: number } } } }
  | undefined;
