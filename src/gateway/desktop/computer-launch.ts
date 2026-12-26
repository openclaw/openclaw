export type NativeComputerLaunch = { argv: string[]; env: NodeJS.ProcessEnv };
export type PreparedComputerLaunch = NativeComputerLaunch & {
  cleanup?: () => Promise<void>;
  assertLogin?: (signal?: AbortSignal) => Promise<void>;
};
