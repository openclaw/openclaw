export const VITEST_INFRASTRUCTURE_EXIT_CODE = 2;

export class VitestUsageError extends Error {}

export function vitestInfrastructureExitCode(code?: number | null): number {
  return code && code !== 1 ? code : VITEST_INFRASTRUCTURE_EXIT_CODE;
}

export function mergeVitestExitCodes(current: number, next: number): number {
  if (current !== 0 && current !== 1 && current !== VITEST_INFRASTRUCTURE_EXIT_CODE) {
    return current;
  }
  if (next !== 0 && next !== 1) {
    return next;
  }
  return current || next;
}
