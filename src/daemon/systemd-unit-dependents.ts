/** Whether `systemctl show` output lists a unit that follows this one when it stops or restarts. */
export function hasSystemdUnitDependents(unit: Record<string, string>): boolean {
  return (
    unit.consistsof !== "" ||
    unit.requiredby !== "" ||
    unit.requisiteof !== "" ||
    unit.boundby !== "" ||
    Boolean(unit.propagatesstopto)
  );
}

/** Whether systemd starts another unit or runs a system action when this one ends. */
export function hasSystemdUnitExitActions(unit: Record<string, string>): boolean {
  return (
    Boolean(unit.onsuccess) ||
    Boolean(unit.onfailure) ||
    unit.successaction !== "none" ||
    unit.failureaction !== "none"
  );
}
