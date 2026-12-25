import type { CyberAccessProgram } from "../../packages/gateway-protocol/src/schema/sessions-row.js";

export const accessProgramLabels = {
  standard: "Standard",
  daybreak_blue: "Daybreak Blue",
  daybreak_red: "Daybreak Red",
} as const;

const CYBER_ACCESS_PROGRAM_DOWNGRADES: Record<CyberAccessProgram, readonly CyberAccessProgram[]> = {
  standard: [],
  daybreak_blue: ["standard"],
  daybreak_red: ["daybreak_blue", "standard"],
};

export function resolveCompatibleCyberAccessProgram(
  programs: readonly CyberAccessProgram[] | undefined,
  selected: CyberAccessProgram | undefined,
  permitted?: readonly CyberAccessProgram[],
): CyberAccessProgram | undefined {
  if (programs === undefined || selected === undefined) {
    return selected;
  }
  const supported: readonly CyberAccessProgram[] = programs.length === 0 ? ["standard"] : programs;
  if (supported.includes(selected)) {
    return selected;
  }
  const allowed = permitted
    ? supported.filter((program) => permitted.includes(program))
    : supported;
  return (
    CYBER_ACCESS_PROGRAM_DOWNGRADES[selected].find((candidate) => allowed.includes(candidate)) ??
    selected
  );
}
