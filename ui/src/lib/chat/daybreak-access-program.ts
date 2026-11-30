import type { CyberAccessProgram } from "../../api/types.ts";

/** A model switch keeps Daybreak on: store the destination's program unless it is already stored. */
export function resolveDaybreakModelSwitch(
  programs: readonly CyberAccessProgram[],
  current: CyberAccessProgram | undefined,
  stored: CyberAccessProgram | undefined,
) {
  const selectedDaybreak = current === "standard" ? undefined : current;
  const standardAvailable = programs.includes("standard");
  // Leave Daybreak off on destinations that still offer Standard.
  if (selectedDaybreak === undefined && standardAvailable) {
    return undefined;
  }

  const next =
    selectedDaybreak && programs.includes(selectedDaybreak)
      ? selectedDaybreak
      : (programs.find((value) => value !== "standard") ??
        (standardAvailable ? "standard" : undefined));
  return next !== stored ? next : undefined;
}
