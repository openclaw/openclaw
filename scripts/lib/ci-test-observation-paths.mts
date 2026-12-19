import path from "node:path";

export const VITEST_OBSERVATION_CACHE_SUBDIR = path.join(".artifacts", "vitest-observation-cache");

export function isObservationPath(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    !value.includes("\\") &&
    !value.startsWith("/") &&
    !/^[A-Za-z]:/u.test(value) &&
    value.split("/").every((part) => part !== "" && part !== "." && part !== "..")
  );
}

export function isObservationDependencyPath(value: unknown): value is string {
  return isObservationPath(value) && !value.startsWith(".artifacts/vitest-workers/");
}
