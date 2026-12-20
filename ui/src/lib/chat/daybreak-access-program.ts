import { resolveCompatibleCyberAccessProgram } from "../../../../src/shared/model-access-program.ts";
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
  const visible = program !== undefined;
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

export function resolveDaybreakModelSwitch(
  programs: readonly CyberAccessProgram[] | undefined,
  current: CyberAccessProgram | undefined,
  stored: CyberAccessProgram | undefined,
) {
  if (programs === undefined || current === undefined) {
    return undefined;
  }
  const next = resolveCompatibleCyberAccessProgram(programs, current);
  const supported: readonly CyberAccessProgram[] = programs.length === 0 ? ["standard"] : programs;
  if (
    next === undefined ||
    !supported.includes(next) ||
    (next === "standard" && current === "standard" && stored === undefined)
  ) {
    return undefined;
  }
  return next === stored ? undefined : next;
}
