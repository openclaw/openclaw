import type { QualificationCoverage } from "./release-qualification-admission.mjs";
export const QUALIFICATION_COVERAGE_PATH: "scripts/lib/release-qualification-coverage.json";
export const GOOGLE_ULTRA_RELEASE_JOB: string;
export function qualificationProfileAdditionalJobs(
  policy: unknown,
  profile: unknown,
  role: string,
): string[];
export function validateQualificationCoverage(value: unknown): QualificationCoverage;
export function qualificationCoverageSha256(value: unknown): string;
export function resolveQualificationCoverage(
  policy: unknown,
  inputs: Record<string, string | number | boolean>,
): QualificationCoverage;
export function validateQualificationJobs(
  jobs: unknown,
  requiredNames: string[],
  label?: string,
  waivedJobNames?: Set<string>,
): void;
