export function proveRestart(
  simulator: string,
  options?: {
    command?: (
      args: string[],
      options?: {
        capture?: boolean;
        env?: NodeJS.ProcessEnv;
        timeout?: number;
        killSignal?: NodeJS.Signals;
      },
    ) => string | Buffer | void;
    files?: {
      readInfo(file: string): { CFBundleIdentifier: string; CFBundleExecutable: string };
      readReceipt(file: string): Record<string, unknown>;
      readRun(file: string): Record<string, unknown>;
      writeRun(file: string, document: Record<string, unknown>): void;
    };
    alive?: (pid: number) => boolean;
  },
): string;
