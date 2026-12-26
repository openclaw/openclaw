import type { CommandStdinFile } from "./command-stdin-file.js";
import type { ProcessExecutionIntent } from "./linux-exec-cgroup.js";
import type { CommandSpawnOptions } from "./spawn-broker/execa-types.js";

export type CommandProcessInvocationPolicy = (input: {
  argv: string[];
  cwd: string | URL | undefined;
  env: NodeJS.ProcessEnv;
}) => { argv: string[]; env: NodeJS.ProcessEnv };

export type SpawnCommandOptions = CommandSpawnOptions & {
  stdinFile?: CommandStdinFile;
  stdinSocket?: string;
  executionIntent?: ProcessExecutionIntent;
  executionScopeKey?: string;
  baseEnv?: NodeJS.ProcessEnv;
  preparedEnv?: NodeJS.ProcessEnv;
  executionTimeoutMs?: number;
  inheritScopeCancellation?: boolean;
  joinBrokerCleanup?: true;
};
