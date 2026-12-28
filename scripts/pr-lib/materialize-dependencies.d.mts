export type DependencyInputAudit = {
  auditSha256?: string;
  files: readonly string[];
  directories: readonly string[];
  validatorDirectories?: readonly string[];
  generated?: readonly string[];
  presence: readonly string[];
};

export function assertDependencyInstallSpace(directory: string): void;

export function projectDependencyInputs(
  rows: readonly string[],
  audit: DependencyInputAudit,
): { inputs: string[]; presence: boolean[]; hasDist: boolean };
