import type { CronJob } from "../types.js";
import type { CronJobsSortBy, CronSortDir } from "./list-page-types.js";

export function sortCronJobs<
  Job extends Pick<CronJob, "id" | "name" | "updatedAtMs"> & { state: { nextRunAtMs?: number } },
>(jobs: Job[], sortBy: CronJobsSortBy, sortDir: CronSortDir): Job[] {
  const dir = sortDir === "desc" ? -1 : 1;
  let compareNames: Intl.Collator["compare"] | undefined;
  jobs.sort((a, b) => {
    let cmp = 0;
    if (sortBy === "name") {
      compareNames ??= new Intl.Collator(undefined, { sensitivity: "base" }).compare;
      cmp = compareNames(a.name, b.name);
    } else if (sortBy === "updatedAtMs") {
      cmp = a.updatedAtMs - b.updatedAtMs;
    } else {
      const aNext = a.state.nextRunAtMs;
      const bNext = b.state.nextRunAtMs;
      if (aNext !== undefined && bNext !== undefined) {
        cmp = aNext - bNext;
      } else if (aNext !== undefined || bNext !== undefined) {
        return aNext !== undefined ? -1 : 1;
      }
    }
    if (cmp !== 0) {
      return cmp * dir;
    }
    return a.id.localeCompare(b.id);
  });
  return jobs;
}
