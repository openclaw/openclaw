export const TSDOWN_MAX_OLD_SPACE_MB_ENV = "OPENCLAW_TSDOWN_MAX_OLD_SPACE_MB";
export const DEFAULT_TSDOWN_MAX_OLD_SPACE_MB = 12288;

export function tsdownBudgetAdmitsParallelNativeWork(maxOldSpaceMb: number) {
  return maxOldSpaceMb >= DEFAULT_TSDOWN_MAX_OLD_SPACE_MB;
}
