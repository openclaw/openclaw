import { hasHttpUrlPrefix } from "@openclaw/net-policy/url-protocol";
import { asSafeIntegerInRange } from "@openclaw/normalization-core/number-coercion";
import { normalizeNullableString as readNonEmptyString } from "@openclaw/normalization-core/string-coerce";
import type { Question } from "../../../packages/gateway-protocol/src/index.js";
import { takeGraphemes } from "../lib/graphemes.ts";

const MAX_HEADER_GRAPHEMES = 12;

export function parseQuestion(value: Question): Question | null {
  const questionId = readNonEmptyString(value.questionId);
  const question = readNonEmptyString(value.question);
  if (!questionId || !question) {
    return null;
  }
  const clampedHeader = takeGraphemes(value.header, MAX_HEADER_GRAPHEMES);
  const options = value.options.map((option) => ({ ...option, label: option.label.trim() }));
  if (options.some((option) => !option.label)) {
    return null;
  }
  const url = readNonEmptyString(value.url);
  if (value.url !== undefined) {
    if (!url || !hasHttpUrlPrefix(url)) {
      return null;
    }
    const parsed = URL.parse(url);
    if (!parsed || parsed.username || parsed.password) {
      return null;
    }
  }
  const existing = value.secretStoreExisting;
  const updatedBy = readNonEmptyString(existing?.updatedBy);
  const existingHosts = existing?.allowedHosts;
  if (
    existing &&
    (asSafeIntegerInRange(existing.updatedAtMs, { min: 0 }) === undefined ||
      (existing.updatedBy !== undefined && !updatedBy) ||
      (existingHosts !== undefined &&
        (!Array.isArray(existingHosts) ||
          existingHosts.length > 128 ||
          existingHosts.some(
            (host) => typeof host !== "string" || host.length < 1 || host.length > 253,
          ))))
  ) {
    return null;
  }
  return {
    ...value,
    questionId,
    header: clampedHeader,
    question,
    options,
    ...(url ? { url } : {}),
    ...(existing
      ? {
          secretStoreExisting: {
            updatedAtMs: existing.updatedAtMs,
            ...(updatedBy ? { updatedBy } : {}),
            ...(existingHosts ? { allowedHosts: [...existingHosts] } : {}),
          },
        }
      : {}),
  };
}
