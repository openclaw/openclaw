import type { CyberAccessProgram } from "../../api/types.ts";

export function resolveDaybreakAccessProgram(
  programs: readonly CyberAccessProgram[] | undefined,
  selected: CyberAccessProgram | undefined,
) {
  const selectedDaybreak = selected === "standard" ? undefined : selected;
  const program =
    selectedDaybreak && programs?.includes(selectedDaybreak)
      ? selectedDaybreak
      : programs?.find((value) => value !== "standard");
  const locked = program !== undefined && programs?.includes("standard") === false;
  const visible =
    program !== undefined ||
    (selectedDaybreak !== undefined && programs?.includes("standard") === true);
  const on = visible && (locked || selectedDaybreak !== undefined);
  const remap = on && program !== selected ? program : undefined;
  return {
    program,
    locked,
    on,
    checked: on && remap === undefined,
    visible,
    remap,
  };
}

const CYBER_ACCESS_PROGRAM_DOWNGRADES: Record<CyberAccessProgram, readonly CyberAccessProgram[]> = {
  standard: [],
  daybreak_blue: ["standard"],
  daybreak_red: ["daybreak_blue", "standard"],
};

/** Reconcile compatible or lower Access only. Higher Access requires an explicit selection. */
export function resolveDaybreakModelSwitch(
  programs: readonly CyberAccessProgram[] | undefined,
  current: CyberAccessProgram | undefined,
  stored: CyberAccessProgram | undefined,
): CyberAccessProgram | undefined {
  if (programs === undefined || current === undefined) {
    return undefined;
  }
  const supported: readonly CyberAccessProgram[] = programs.length === 0 ? ["standard"] : programs;
  const next = supported.includes(current)
    ? current
    : CYBER_ACCESS_PROGRAM_DOWNGRADES[current].find((program) => supported.includes(program));
  if (next === stored || (current === "standard" && stored === undefined)) {
    return undefined;
  }
  return next;
}
