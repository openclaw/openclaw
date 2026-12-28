export const RETIRED_SKILL_COLLECTION_REVIEW_DECLARATION_PREFIX = "skill-collection-review:";

const SYSTEM_OWNED_DECLARATION_PREFIXES = [RETIRED_SKILL_COLLECTION_REVIEW_DECLARATION_PREFIX];

export function systemOwnedDeclarationKeyNamespace(
  declarationKey: string | undefined,
): string | undefined {
  return SYSTEM_OWNED_DECLARATION_PREFIXES.find((prefix) => declarationKey?.startsWith(prefix));
}
