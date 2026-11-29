export type LegacyExecApprovalsDetection = {
  sourcePath: string;
  hasLegacy: boolean;
  preview: string;
  /** Doctor's report for a conflict this step already retained; not pending work. */
  retainedWarning?: string;
};
