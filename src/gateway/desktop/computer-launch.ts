export type NativeComputerLaunch = { argv: string[]; env: NodeJS.ProcessEnv };
export type PreparedComputerLaunch = NativeComputerLaunch & {
  cleanup?: (exit?: { acknowledged: boolean; workerPid?: number }) => Promise<void>;
  assertLogin?: (signal?: AbortSignal) => Promise<void>;
};
