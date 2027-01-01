export type DependencyInputAudit = {
  auditSha256?: string;
  manifestMetadata?: Readonly<
    Record<string, { blob: string; field: "testCommands" | "staticAssets" }>
  >;
  files: readonly string[];
  directories: readonly string[];
  validatorDirectories?: readonly string[];
  generated?: readonly string[];
  presence: readonly string[];
};

export function assertDependencyInstallSpace(directory: string): void;

export const publishedToolingOption: "--published-tooling";

export function findPublishedTooling(options: {
  canonical: string;
  commonDir?: string;
  git: (
    directory: string,
    args: string[],
  ) => {
    status: number | null;
    stdout: string;
    stderr?: string;
    error?: unknown;
    signal?: string | null;
  };
  key?: string;
  direct?: string;
  matches?: (directory: string) => boolean;
  sourceLock?: string | Buffer;
  workspaces?: readonly string[];
  deadline?: bigint;
}): string | undefined;

export function projectDependencyInputs(
  rows: readonly string[],
  audit: DependencyInputAudit,
  readBlob?: (oid: string, maxBuffer: number) => Buffer,
): { inputs: string[]; audited: boolean; presence: boolean[]; hasDist: boolean };
