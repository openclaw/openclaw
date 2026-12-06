export type UnitFastFileAnalysis = {
  file: string;
  unitFast: boolean;
  forced: boolean;
  reasons: string[];
};

export type UnitFastAnalysisOptions = {
  scope?: "default" | "broad";
};

export const forcedUnitFastTestFiles: string[];
export function collectUnitFastTestCandidates(cwd?: string): string[];
export function collectBroadUnitFastTestCandidates(cwd?: string): string[];
export function prepareUnitFastTestFileInventory(files: string[]): void;
export function collectUnitFastTestFileAnalysis(
  cwd?: string,
  options?: UnitFastAnalysisOptions,
): UnitFastFileAnalysis[];
export function getUnitFastTestFilesForIncludePatterns(
  includePatterns: string[],
  options?: { cwd?: string; dir?: string },
): string[];
export function getUnitFastTestFiles(includePatterns?: string[] | null): string[];
export function getUnitFastIsolatedTestFiles(includePatterns?: string[] | null): string[];
export function getUnitFastTimerTestFiles(includePatterns?: string[] | null): string[];
export function isUnitFastTestFile(file: string): boolean;
export function isUnitFastIsolatedTestFile(file: string): boolean;
export function isUnitFastTimerTestFile(file: string): boolean;
export function resolveUnitFastTestIncludePattern(file: string): string | null;
export function resolveUnitFastIsolatedTestIncludePattern(file: string): string | null;
export function resolveUnitFastTimerTestIncludePattern(file: string): string | null;
