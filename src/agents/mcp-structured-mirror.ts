import { stableStringify } from "@openclaw/normalization-core";

export function createMcpStructuredContentMirrorMatcher(
  structuredContent: Record<string, unknown>,
): (text: string) => boolean {
  const [onlyKey, ...otherKeys] = Object.keys(structuredContent);
  const wrapped =
    onlyKey !== undefined && otherKeys.length === 0 ? structuredContent[onlyKey] : undefined;
  let canonical: string | undefined;
  let canonicalWrapped: string | undefined;
  return (text) => {
    if (typeof wrapped === "string" && text === wrapped) {
      return true;
    }
    try {
      const parsed = stableStringify(JSON.parse(text));
      return (
        parsed === (canonical ??= stableStringify(structuredContent)) ||
        (wrapped !== undefined && parsed === (canonicalWrapped ??= stableStringify(wrapped)))
      );
    } catch {
      return false;
    }
  };
}
