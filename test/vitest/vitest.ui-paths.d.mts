export function getUiTimingTestFiles(cwd?: string): string[];
export function getUiNodeDrivenBrowserTestFiles(cwd?: string): string[];
export function isUiBrowserTestFile(relative: string): boolean;
export const pluginControlUiPathGlob: "extensions/*/browser/**";
export const controlUiTestGlobs: string[];
export const controlUiE2eTestGlobs: string[];
export function getUiE2eRealGatewayTestFiles(cwd?: string): string[];
export function getUiE2ePrebuiltParallelTestFiles(cwd?: string): string[];
export function isPluginControlUiPath(file: string): boolean;
export function isControlUiSourcePath(file: string): boolean;
export function isUiTestTarget(relative: string): boolean;
export function resolveUiTypeScriptPath(file: string, cwd?: string): string;
export function uiTypeScriptPathGlob(file: string): string;

export function getRepositoryFileInventory(
  cwd?: string,
  files?: string[],
  pathspecMode?: "literal" | "glob",
): ReadonlySet<string> | null;

export function matchesUiTypeScriptPath(
  file: string,
  files: readonly string[],
  cwd?: string,
): boolean;
export function isUiTimingTestFile(file: string, cwd?: string): boolean;
export function isUiE2eRealGatewayTestFile(file: string, cwd?: string): boolean;
