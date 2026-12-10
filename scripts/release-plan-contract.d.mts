import type {
  ReleaseValidationIntent,
  ReleaseValidationProfile,
  ReleaseValidationPurpose,
} from "./release-validation-intent.mjs";

export type ReleasePlanPurpose = ReleaseValidationPurpose;

export type BrowserRelayAuthRecord = {
  phase: "grace" | "strict";
  extension: { version: string; crxSha256: string };
  mcporter: { version: string; integrity: string };
  v2ExpiresAt: string;
  availabilityAdmission?: {
    candidateSha: string;
    qualificationSha: string;
    workflowRef: string;
    descriptor: unknown;
  };
};
export const BROWSER_RELAY_AUTH_ROLLOUT_PATH: string;
export function validateBrowserRelayAuthRecord(value: unknown): BrowserRelayAuthRecord;

export type ReleasePlan = {
  schema: "openclaw.release-plan.v1";
  release_id: string;
  version: string;
  tag: string | null;
  candidate_sha: string;
  target_context_ref: string;
  purpose: ReleasePlanPurpose;
  tooling: {
    repository: "openclaw/openclaw";
    workflow_path: ".github/workflows/full-release-validation.yml";
    ref: string;
    sha: string;
  };
  validation: {
    intent: ReleaseValidationIntent;
    profile: ReleaseValidationProfile;
    soak: boolean;
    allowed_groups: string[];
  };
  browser_relay_auth?: BrowserRelayAuthRecord;
  inventory: {
    packages: Array<{ name: string; version: string; targets: Array<"clawhub" | "npm"> }>;
    platforms: Array<{ id: string; source: string }>;
  };
};

export type ReleasePlanLock = {
  schema: "openclaw.release-plan-lock.v1";
  digest: string;
  plan: ReleasePlan;
};

export const RELEASE_PLAN_SCHEMA: "openclaw.release-plan.v1";
export function validateReleasePlan(value: unknown): ReleasePlan;
export function canonicalReleasePlanJson(value: unknown): string;
export function createReleasePlanLock(value: unknown): ReleasePlanLock;
export function canonicalReleasePlanLockJson(value: unknown): string;
export function parseReleasePlanLockJson(text: string): ReleasePlanLock;
