const MAX_MODEL_REF_LENGTH = 512;

export function normalizeModelRef(value: unknown): string | undefined {
  const ref = typeof value === "string" ? value.trim() : "";
  return ref && ref.length <= MAX_MODEL_REF_LENGTH && !/[\s\p{Cc}]/u.test(ref) ? ref : undefined;
}
