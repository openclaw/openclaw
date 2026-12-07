type ToolingDependencyOptions =
  | { executable: "python3"; commandPrefix: string[]; execArgv?: never; tsxImport?: never }
  | { executable?: never; commandPrefix?: never; execArgv?: string[]; tsxImport?: string };

export function toolingDependencyOptions(
  checkout: string,
  consumer: string,
  options?: { tsx?: boolean },
): ToolingDependencyOptions;

export function resolveToolingRoot(checkout: string): string;

export function toolingDependencyOptionsFromRoot(
  checkout: string,
  consumer: string,
  root: string,
  options?: { tsx?: boolean; anchor?: string },
): { execArgv: string[]; tsxImport?: string };
