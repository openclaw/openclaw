import { sha256Base64Url } from "../infra/crypto-digest.js";

export type SkillReferenceSemantics = `explicit-v1:${string}`;

export function stampSkillReferenceSemantics(message: string): SkillReferenceSemantics {
  return `explicit-v1:${sha256Base64Url(message)}`;
}

export function hasSkillReferenceOptIn(
  marker: string | undefined,
  message: string,
): boolean {
  return marker === stampSkillReferenceSemantics(message);
}
