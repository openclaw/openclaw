export const SKILL_REFERENCE_TOKEN = /\$([-a-zA-Z0-9_:]*)/gu;

export function hasSkillOutsideWebAddresses(
  value: string,
  candidates: readonly { start: number }[],
) {
  let candidate = 0;
  if (!candidates.length) {
    return false;
  }
  const scheme = /\bhttps?:\/\//giu;
  for (let match = scheme.exec(value); match; match = scheme.exec(value)) {
    if (candidates[candidate]!.start < match.index) {
      return true;
    }
    const closing: string[] = [];
    let end = scheme.lastIndex;
    for (; end < value.length; end++) {
      const char = value[end]!;
      if (/[\s<>"`]/u.test(char)) {
        break;
      }
      if (char === "(" || char === "[" || char === "{") {
        closing.push(char === "(" ? ")" : char === "[" ? "]" : "}");
      } else if ((char === ")" || char === "]" || char === "}") && closing.pop() !== char) {
        break;
      }
    }
    while (candidates[candidate]!.start < end) {
      candidate++;
      if (candidate === candidates.length) {
        return false;
      }
    }
    scheme.lastIndex = end;
  }
  return true;
}
