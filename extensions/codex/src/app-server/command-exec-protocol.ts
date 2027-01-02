export type CodexSandboxPolicy =
  | { type: "dangerFullAccess" }
  | { type: "readOnly"; networkAccess: boolean }
  | { type: "externalSandbox"; networkAccess: "restricted" | "enabled" }
  | {
      type: "workspaceWrite";
      writableRoots: string[];
      networkAccess: boolean;
      excludeTmpdirEnvVar: boolean;
      excludeSlashTmp: boolean;
    };

export type CodexCommandExecParams = {
  command: string[];
  cwd?: string | null;
  sandboxPolicy?: CodexSandboxPolicy | null;
  env?: Partial<Record<string, string | null>> | null;
  outputBytesCap?: number | null;
  timeoutMs?: number | null;
};

export type CodexCommandExecResponse = {
  exitCode: number;
  stdout: string;
  stderr: string;
};
