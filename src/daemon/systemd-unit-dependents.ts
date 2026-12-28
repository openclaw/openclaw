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
