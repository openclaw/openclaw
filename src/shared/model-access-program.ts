import type { CyberAccessProgram } from "../../packages/gateway-protocol/src/schema/sessions-row.js";

export function resolveCompatibleCyberAccessProgram(
  programs: readonly CyberAccessProgram[] | undefined,
  selected: CyberAccessProgram | undefined,
  permitted?: readonly CyberAccessProgram[],
): CyberAccessProgram | undefined {
  if (programs && permitted && (selected === undefined || !programs.includes(selected))) {
    const allowed = programs.filter((program) => permitted.includes(program));
    if (programs.length > 0 && allowed.length === 0) {
      return selected;
    }
    programs = allowed;
  }
  if (
    programs === undefined ||
    (selected !== undefined && programs.includes(selected)) ||
    (selected === undefined && (programs.length === 0 || programs.includes("standard")))
  ) {
    return selected;
  }
  return programs.find((program) => program !== "standard") ?? "standard";
}
