export type GenerationLineage = { v: 2; clawId: string; generation: string };
export type ScheduleLineage = { clawId: string; rootPub: string } | GenerationLineage;

export function sameScheduleLineage(a: ScheduleLineage, b: ScheduleLineage) {
  if (a.clawId !== b.clawId) {
    return false;
  }
  if ("v" in a || "v" in b) {
    return "v" in a && "v" in b && a.v === 2 && b.v === 2 && a.generation === b.generation;
  }
  return a.rootPub === b.rootPub;
}
