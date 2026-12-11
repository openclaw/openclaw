import type { CyberAccessProgram } from "../../packages/gateway-protocol/src/schema/sessions-row.js";

export function resolveCompatibleCyberAccessProgram(
  programs: readonly CyberAccessProgram[] | undefined,
  selected: CyberAccessProgram | undefined,
  permitted?: readonly CyberAccessProgram[],
): CyberAccessProgram | undefined {
  let effectivePrograms = programs;
  if (programs && permitted && (selected === undefined || !programs.includes(selected))) {
    const allowed = programs.filter((program) => permitted.includes(program));
    if (programs.length > 0 && allowed.length === 0) {
      return selected;
    }
    effectivePrograms = allowed;
  }
  if (
    effectivePrograms === undefined ||
    (selected !== undefined && effectivePrograms.includes(selected)) ||
    (selected === undefined &&
      (effectivePrograms.length === 0 || effectivePrograms.includes("standard")))
  ) {
    return selected;
  }
  return effectivePrograms.find((program) => program !== "standard") ?? "standard";
}
