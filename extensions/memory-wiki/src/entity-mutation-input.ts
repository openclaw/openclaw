import {
  normalizeSingleOrTrimmedStringList,
  normalizeStringEntries,
  uniqueStrings,
} from "openclaw/plugin-sdk/string-coerce-runtime";
import {
  normalizeWikiPersonCard,
  normalizeWikiRelationships,
  type WikiPersonCard,
  type WikiRelationship,
} from "./markdown.js";

export type NormalizedEntityMutationFields = {
  aliases?: string[];
  bestUsedFor?: string[];
  notEnoughFor?: string[];
  relationships?: WikiRelationship[];
  personCard?: NonNullable<WikiPersonCard>;
};

function normalizeMutationStringList(value: unknown, label: string): string[] {
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== "string")) {
    throw new Error(`${label} must be an array of strings.`);
  }
  return uniqueStrings(normalizeStringEntries(normalizeSingleOrTrimmedStringList(value)));
}

function assertMutationObjectKeys(
  record: Record<string, unknown>,
  allowedKeys: ReadonlySet<string>,
  label: string,
): void {
  for (const key of Object.keys(record)) {
    if (!allowedKeys.has(key)) {
      throw new Error(`${label}.${key} is not supported.`);
    }
  }
}

function assertMutationOptionalStrings(
  record: Record<string, unknown>,
  keys: readonly string[],
  label: string,
): void {
  for (const key of keys) {
    if (!(key in record)) {
      continue;
    }
    const value = record[key];
    if (typeof value !== "string" || !value.trim()) {
      throw new Error(`${label}.${key} must be a non-empty string.`);
    }
  }
}

function assertMutationOptionalStringLists(
  record: Record<string, unknown>,
  keys: readonly string[],
  label: string,
): void {
  for (const key of keys) {
    if (!(key in record)) {
      continue;
    }
    const value = record[key];
    if (
      !Array.isArray(value) ||
      value.some((entry) => typeof entry !== "string" || !entry.trim())
    ) {
      throw new Error(`${label}.${key} must be an array of non-empty strings.`);
    }
  }
}

function readMutationOptionalNumber(
  record: Record<string, unknown>,
  key: string,
  label: string,
): number | undefined {
  if (!(key in record)) {
    return undefined;
  }
  const value = record[key];
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new Error(`${label}.${key} must be a finite number.`);
  }
  return value;
}

const RELATIONSHIP_STRING_FIELDS = [
  "targetId",
  "targetPath",
  "targetTitle",
  "kind",
  "evidenceKind",
  "privacyTier",
  "note",
  "updatedAt",
] as const;
const RELATIONSHIP_FIELDS = new Set([...RELATIONSHIP_STRING_FIELDS, "weight", "confidence"]);

function normalizeMutationRelationships(value: unknown): WikiRelationship[] {
  if (!Array.isArray(value)) {
    throw new Error("relationships must be an array.");
  }
  const relationships: WikiRelationship[] = [];
  for (const [index, candidate] of value.entries()) {
    if (typeof candidate !== "object" || candidate === null || Array.isArray(candidate)) {
      throw new Error(`relationships[${index}] must be an object.`);
    }
    const record = candidate as Record<string, unknown>;
    const label = `relationships[${index}]`;
    assertMutationObjectKeys(record, RELATIONSHIP_FIELDS, label);
    assertMutationOptionalStrings(record, RELATIONSHIP_STRING_FIELDS, label);
    const confidence = readMutationOptionalNumber(record, "confidence", label);
    const weight = readMutationOptionalNumber(record, "weight", label);
    if (confidence !== undefined && (confidence < 0 || confidence > 1)) {
      throw new Error(
        `${label}.confidence must be a number between 0 and 1; received ${confidence}.`,
      );
    }
    if (weight !== undefined && weight < 0) {
      throw new Error(`${label}.weight must be a non-negative number; received ${weight}.`);
    }
    const relationship = normalizeWikiRelationships([candidate])[0];
    if (!relationship) {
      throw new Error(`${label} must include at least one supported field.`);
    }
    relationships.push(relationship);
  }
  return relationships;
}

const PERSON_CARD_STRING_FIELDS = [
  "canonicalId",
  "timezone",
  "lane",
  "privacyTier",
  "lastRefreshedAt",
] as const;
const PERSON_CARD_STRING_LIST_FIELDS = [
  "handles",
  "socials",
  "emails",
  "askFor",
  "avoidAskingFor",
  "bestUsedFor",
  "notEnoughFor",
] as const;
const PERSON_CARD_FIELDS = new Set([
  ...PERSON_CARD_STRING_FIELDS,
  ...PERSON_CARD_STRING_LIST_FIELDS,
  "confidence",
]);

function normalizeMutationPersonCard(value: unknown): NonNullable<WikiPersonCard> | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("personCard must be an object.");
  }
  const record = value as Record<string, unknown>;
  assertMutationObjectKeys(record, PERSON_CARD_FIELDS, "personCard");
  assertMutationOptionalStrings(record, PERSON_CARD_STRING_FIELDS, "personCard");
  assertMutationOptionalStringLists(record, PERSON_CARD_STRING_LIST_FIELDS, "personCard");
  const confidence = readMutationOptionalNumber(record, "confidence", "personCard");
  if (confidence !== undefined && (confidence < 0 || confidence > 1)) {
    throw new Error(
      `personCard.confidence must be a number between 0 and 1; received ${confidence}.`,
    );
  }
  const personCard = normalizeWikiPersonCard(value);
  if (!personCard) {
    throw new Error("personCard must include at least one supported field.");
  }
  return personCard;
}

export function normalizeEntityMutationFields(params: {
  aliases?: unknown;
  bestUsedFor?: unknown;
  notEnoughFor?: unknown;
  relationships?: unknown;
  personCard?: unknown;
}): NormalizedEntityMutationFields {
  const personCard = normalizeMutationPersonCard(params.personCard);
  return {
    ...(params.aliases !== undefined
      ? { aliases: normalizeMutationStringList(params.aliases, "aliases") }
      : {}),
    ...(params.bestUsedFor !== undefined
      ? { bestUsedFor: normalizeMutationStringList(params.bestUsedFor, "bestUsedFor") }
      : {}),
    ...(params.notEnoughFor !== undefined
      ? { notEnoughFor: normalizeMutationStringList(params.notEnoughFor, "notEnoughFor") }
      : {}),
    ...(params.relationships !== undefined
      ? { relationships: normalizeMutationRelationships(params.relationships) }
      : {}),
    ...(personCard ? { personCard } : {}),
  };
}
