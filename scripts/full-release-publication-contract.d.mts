import type { ClawHubPublicationState } from "./lib/clawhub-publication-state.mjs";
import type { ClawHubPackageObservation } from "./lib/plugin-clawhub-release.ts";
import type { observeNpmPackage } from "./lib/plugin-npm-release.ts";
export const FULL_RELEASE_SOURCE_ADMISSION_CONTRACT: "1";
export const FULL_RELEASE_PUBLICATION_ADMISSION_CONTRACT: "1";
export type ValidationPurpose = "publish" | "main-qualification" | "postpublish-confidence";
export interface PublicationSelection {
  route: "normal" | "prepared" | "extended-stable";
  npmDistTag: "beta" | "latest" | "extended-stable";
  publishOpenclawNpm: boolean;
  pluginPublishScope: "selected" | "all-publishable";
  plugins: string[];
  windowsNodeTag?: string;
  windowsNodeInstallerDigests?: Record<string, string>;
}
export function validatePublicationVersionSelection(
  version: string,
  selection: PublicationSelection,
): NonNullable<ReturnType<typeof import("./lib/release-version.mjs").parseReleaseVersion>>;
export interface PublicationIntent {
  validationPurpose: ValidationPurpose;
  publicationSelection: PublicationSelection | null;
}
interface RecordedPublicationIntent extends Omit<PublicationIntent, "validationPurpose"> {
  validationPurpose: ValidationPurpose | "diagnostic";
}
export interface PublicationDispatchEnvelope extends RecordedPublicationIntent {
  qualificationAdmission?: Record<string, unknown>;
  trustedWorkflow: { ref: string; fullRef: string; sha: string } | null;
  laneInputs?: {
    extension_test_exclude_patterns_json?: string;
    qualification_baselines_json?: string;
    publication_artifact_source_json?: string;
    preflight_first?: string;
  };
}
export interface PublicationSourceRequest extends RecordedPublicationIntent {
  qualificationAdmission?: Record<string, unknown>;
  qualificationInputs?: Record<string, string | boolean | number>;
  repository: string;
  candidateSha: string;
  targetContextRef: string;
  tooling: { ref: string; sha: string };
  workflow: { ref: string; sha: string };
  runId: string;
  runAttempt: number;
  coverage: Record<string, string>;
}
export interface PublicationSourceFact extends PublicationSourceRequest {
  kind: "openclaw.full-release-source-admission/v1";
  contract: "1";
  status: "source-admitted" | "not-applicable";
  inventoryDigest: string | null;
  projection: {
    version: string;
    packages: Array<{ name: string; version: string; targets: string[] }>;
    platforms: unknown[];
  } | null;
  digest: string;
}
export function publicationSourceContract(source: string): "1" | undefined;
export function publicationSourceJson(value: unknown): string;
export function normalizePublicationIntent(
  purpose: unknown,
  selectionJson?: unknown,
): PublicationIntent;
export function normalizePublicationIntent(
  purpose: unknown,
  selectionJson: unknown,
  options: { retained: true },
): RecordedPublicationIntent;
export function publicationIntentInputs(intent: RecordedPublicationIntent): {
  validationPurpose: RecordedPublicationIntent["validationPurpose"];
  publicationSelectionJson: string;
};
export function decodePublicationDispatchEnvelope(raw: unknown): PublicationDispatchEnvelope;
export function dispatchEnvelopeFromInputs(
  inputs: Record<string, unknown>,
): PublicationDispatchEnvelope;
export function normalizePublicationLaneInputs(
  value: unknown,
): NonNullable<PublicationDispatchEnvelope["laneInputs"]>;
export function publicationDispatchEnvelope(
  trustedWorkflow: PublicationDispatchEnvelope["trustedWorkflow"],
  intent: PublicationIntent,
  laneInputs?: PublicationDispatchEnvelope["laneInputs"],
  qualificationAdmission?: Record<string, unknown>,
): string;
export function publicationSourceRequest(
  env: Record<string, string | undefined>,
): PublicationSourceRequest;
export function createPublicationSourceFact(
  request: PublicationSourceRequest,
  inventory: unknown,
  projection: { version: string; packages: unknown[]; platforms: unknown[] } | null,
): PublicationSourceFact;
export function validatePublicationSourceBinding(
  record: Record<string, unknown>,
  expected?: Record<string, unknown>,
): PublicationSourceFact | undefined;
export function publicationSourceReuseIdentity(
  fact: PublicationSourceFact | undefined,
):
  | Pick<
      PublicationSourceFact,
      "validationPurpose" | "publicationSelection" | "inventoryDigest" | "projection"
    >
  | undefined;

export type PublicationNpmObservation = {
  name: string;
  version: string | null;
  required: boolean;
  observedAt: string;
} & (
  | {
      outcome: "observed";
      state: Awaited<ReturnType<typeof observeNpmPackage>>;
    }
  | { outcome: "unavailable"; error: string }
);
export interface PublicationClawHubObservation {
  name: string;
  version: string;
  observedAt: string;
  state: Omit<ClawHubPackageObservation, "publication"> &
    Partial<Pick<ClawHubPackageObservation, "publication">>;
}
export interface PublicationPlanningSummary {
  all: Array<{
    name: string;
    version: string;
    alreadyPublished: boolean;
    publication?: ClawHubPublicationState;
  }>;
  candidates: string[];
  skippedPublished: string[];
  warnings: string[];
}
export interface PublicationObservationCollection {
  sourceDigest: string;
  prerequisitesCompletedAt: string;
  collectionStartedAt: string;
  collectionCompletedAt: string;
  npm: PublicationNpmObservation[];
  clawhub: PublicationClawHubObservation[];
  pendingAuthority: Array<{
    registry: "npm" | "clawhub";
    name: string;
    action: string;
    status: "unresolved";
  }>;
  plans: {
    npm: PublicationPlanningSummary;
    clawhub: PublicationPlanningSummary & {
      bootstrapCandidates: string[];
      missingTrustedPublisher: string[];
      pendingPublication?: string[];
      failedPublication?: string[];
    };
  };
}
export interface PublicationObservations extends PublicationObservationCollection {
  kind: "openclaw.full-release-publication-observations/v1";
  contract: "1";
}
export interface PublicationObservationArtifact {
  id: string;
  name: string;
  digest: string;
  sizeInBytes: number;
}
export interface PublicationAdmission {
  observations: PublicationObservations;
  binding: {
    kind: "openclaw.full-release-publication-admission/v1";
    contract: "1";
    repository: string;
    parentRunId: string;
    parentRunAttempt: number;
    workflow: { path: string; event: string; ref: string; sha: string };
    sourceDigest: string;
    observationsDigest: string;
    artifact: PublicationObservationArtifact;
    admittedAt: string;
    status: "admitted-for-validation";
  };
}
export function publicationAdmissionContract(source: string): "1" | undefined;
export function publicationObservationJson(value: unknown): string;
export function publicationPendingAuthority(
  source: PublicationSourceFact,
  registry: "npm" | "clawhub",
  row: {
    name: string;
    version: string | null;
    state:
      | Extract<PublicationNpmObservation, { outcome: "observed" }>["state"]
      | PublicationClawHubObservation["state"];
  },
): PublicationObservationCollection["pendingAuthority"][number] | null;
export function createPublicationObservations(
  source: PublicationSourceFact,
  observations: PublicationObservationCollection,
): PublicationObservations;
export function createPublicationAdmission(
  source: PublicationSourceFact,
  observations: PublicationObservations,
  artifact: PublicationObservationArtifact,
  admittedAt: string,
  options?: {
    workflowPath?: string;
  },
): PublicationAdmission;
export function validatePublicationAdmissionBinding(
  record: Record<string, unknown>,
  expected?: Record<string, unknown>,
): PublicationAdmission | null | undefined;
