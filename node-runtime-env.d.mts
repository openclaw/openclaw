export function resolveTimeoutMs(key: string, fallbackMs: number, env?: NodeJS.ProcessEnv): number;
export function resolveTimeoutSeconds(
  key: string,
  fallbackSeconds: number,
  env?: NodeJS.ProcessEnv,
): number;
export function hasNodeInspectorLoggingConflict(): boolean;

export function parseNodeOptionsEnvVar(value: string | undefined): string[] | null;
export function stripNodeStartupHooks(value: string | undefined): string | undefined;
export function hasNodeStartupHooks(
  execArgv: readonly string[],
  nodeOptions: string | undefined,
): boolean;

export function nodeRuntimePathEntries(value: string | undefined): string[];

export function resolveSystemdUserUnitDir(home: string, configHome: string | undefined): string;

export function withNodeRuntimePath(
  env: NodeJS.ProcessEnv,
  nodePath: string,
  platform?: NodeJS.Platform,
): NodeJS.ProcessEnv;
