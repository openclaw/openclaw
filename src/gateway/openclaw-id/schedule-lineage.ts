import { sameGeneration } from "../../../packages/openclaw-id-protocol/src/v2/generation.js";

export type GenerationLineage = { v: 2; clawId: string; generation: string };
export type RootLineage = { clawId: string; rootPub: string };
export type ScheduleLineage = RootLineage | GenerationLineage;

export function sameScheduleLineage(a: ScheduleLineage, b: ScheduleLineage) {
  if (a.clawId !== b.clawId) {
    return false;
  }
  if ("v" in a || "v" in b) {
    return "v" in a && "v" in b && a.v === 2 && b.v === 2 && sameGeneration(a, b);
  }
  return a.rootPub === b.rootPub;
}

export function scheduleLineageOf(source: ScheduleLineage): ScheduleLineage {
  return "v" in source
    ? { v: 2, clawId: source.clawId, generation: source.generation }
    : { clawId: source.clawId, rootPub: source.rootPub };
}
