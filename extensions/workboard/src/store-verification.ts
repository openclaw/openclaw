import { randomUUID } from "node:crypto";
import {
  WORKBOARD_VERIFICATION_OUTCOMES,
  type WorkboardCard,
  type WorkboardMetadata,
  type WorkboardVerification,
} from "@openclaw/workboard-contract";
import { isRecord, readStringValue } from "openclaw/plugin-sdk/string-coerce-runtime";
import { definedFields } from "../record-fields.js";
import { cardHasRunAttempt } from "./store-card-helpers.js";
import { MAX_CARD_METADATA_BYTES } from "./store-constants.js";
import type { WorkboardUpdateCardOptions } from "./store-inputs.js";
import {
  normalizeBoundedString,
  normalizeMetadata,
  trimMetadataToBudget,
} from "./store-normalizers.js";

const MAX_VERIFICATIONS = 4;
const MAX_VERIFICATION_TEXT = 300;
const MAX_VERIFICATION_URL = 500;

function splitVerifications(card: WorkboardCard): {
  metadata: WorkboardMetadata | undefined;
  verifications: WorkboardVerification[];
} {
  const automation = card.metadata?.automation;
  const evidence: unknown = automation ? Reflect.get(automation, "evidence") : undefined;
  if (!automation || (!automation.verifications && evidence === undefined)) {
    return { metadata: card.metadata, verifications: [] };
  }
  const ordinary = { ...automation };
  delete ordinary.verifications;
  Reflect.deleteProperty(ordinary, "evidence");
  return {
    metadata: { ...card.metadata, automation: ordinary },
    verifications: automation.verifications ?? verdictsFromEvidence(evidence),
  };
}

function verdictsFromEvidence(evidence: unknown): WorkboardVerification[] {
  if (!Array.isArray(evidence)) {
    return [];
  }
  return evidence
    .flatMap((entry: unknown) => {
      if (!isRecord(entry) || entry.kind !== "verification") {
        return [];
      }
      const { id, recordedAt, checkerId, checkedOwnWork, scope } = entry;
      const outcome = WORKBOARD_VERIFICATION_OUTCOMES.find((value) => value === entry.outcome);
      if (
        typeof id !== "string" ||
        typeof recordedAt !== "number" ||
        typeof checkerId !== "string" ||
        typeof checkedOwnWork !== "boolean" ||
        typeof scope !== "string" ||
        !outcome
      ) {
        return [];
      }
      return [
        definedFields<WorkboardVerification>({
          id,
          recordedAt,
          checkerId,
          checkedOwnWork,
          scope,
          outcome,
          proofId: readStringValue(entry.proofId),
          artifactId: readStringValue(entry.artifactId),
          runId: readStringValue(entry.runId),
          note: readStringValue(entry.note),
          url: readStringValue(entry.url),
        }),
      ];
    })
    .slice(-MAX_VERIFICATIONS);
}

export function appendVerification(
  card: WorkboardCard,
  verification: WorkboardVerification,
): WorkboardVerification[] {
  return [...splitVerifications(card).verifications, verification].slice(-MAX_VERIFICATIONS);
}

function fitsCardBudget(metadata: WorkboardMetadata): boolean {
  return Buffer.byteLength(JSON.stringify(metadata), "utf8") <= MAX_CARD_METADATA_BYTES;
}

function attachVerifications(metadata: WorkboardMetadata, verifications: WorkboardVerification[]) {
  return { ...metadata, automation: { ...metadata.automation, verifications } };
}

export function normalizeWithoutVerifications(
  patch: unknown,
  existing: WorkboardCard,
  options: WorkboardUpdateCardOptions,
): WorkboardMetadata {
  return normalizeMetadata(patch, splitVerifications(existing).metadata, {
    automationLaunch: options.automationLaunch,
    allowDependencyLinks: options.allowMetadataDependencyLinks !== false,
    preserveAttemptId: options.preserveAttemptId,
    preserveProofId: options.preserveProofId,
    preserveNotificationId: options.preserveNotificationId,
  });
}

export function withStoredVerifications(
  metadata: WorkboardMetadata,
  existing: WorkboardCard,
  options: WorkboardUpdateCardOptions,
): WorkboardMetadata {
  const trimmed = trimMetadataToBudget(metadata, options);
  const verifications = [
    ...(options.automationVerifications ?? splitVerifications(existing).verifications),
  ];
  for (; verifications.length > 0; verifications.shift()) {
    const next = attachVerifications(trimmed, verifications);
    if (fitsCardBudget(next)) {
      return next;
    }
  }
  return trimmed;
}

export function verificationFits(card: WorkboardCard, record: WorkboardVerification): boolean {
  return fitsCardBudget(attachVerifications(splitVerifications(card).metadata ?? {}, [record]));
}

function cardHasId(entries: readonly { id: string }[] | undefined, id: string | undefined) {
  return !id || Boolean(entries?.some((entry) => entry.id === id));
}

export function buildVerification(
  card: WorkboardCard,
  input: Record<string, unknown>,
  checkerId: string,
  now: number,
): WorkboardVerification {
  const scope = normalizeBoundedString(input.scope, undefined, MAX_VERIFICATION_TEXT, "scope");
  if (!scope) {
    throw new Error("verification scope is required: say what was checked.");
  }
  const outcome = WORKBOARD_VERIFICATION_OUTCOMES.find((value) => value === input.outcome);
  if (!outcome) {
    throw new Error(`outcome must be one of: ${WORKBOARD_VERIFICATION_OUTCOMES.join(", ")}.`);
  }
  const proofId = normalizeBoundedString(input.proofId, undefined, 120, "proof id");
  const artifactId = normalizeBoundedString(input.artifactId, undefined, 120, "artifact id");
  const runId = normalizeBoundedString(input.runId, undefined, 512, "run id");
  if (!cardHasId(card.metadata?.proof, proofId)) {
    throw new Error(`proof not found on card: ${proofId}`);
  }
  if (!cardHasId(card.metadata?.artifacts, artifactId)) {
    throw new Error(`artifact not found on card: ${artifactId}`);
  }
  if (runId && !cardHasRunAttempt(card, runId)) {
    throw new Error(`run not found on card: ${runId}`);
  }
  const url = normalizeBoundedString(
    input.url,
    undefined,
    MAX_VERIFICATION_URL,
    "verification URL",
  );
  if (url && !/^https?:\/\//i.test(url)) {
    throw new Error("verification URL must start with http:// or https://.");
  }
  const workerIds = [card.agentId, card.sessionKey, card.metadata?.claim?.ownerId];
  return definedFields<WorkboardVerification>({
    id: randomUUID(),
    recordedAt: now,
    checkerId,
    checkedOwnWork: workerIds.includes(checkerId),
    scope,
    outcome,
    proofId,
    artifactId,
    runId,
    note: normalizeBoundedString(input.note, undefined, MAX_VERIFICATION_TEXT, "verification note"),
    url,
  });
}
