import path from "node:path";

export function resolvePackageUpdateLauncherNames(
  packageName: string,
  entries?: readonly string[],
) {
  const names = new Set([packageName, "openclaw"]);
  return (
    entries?.filter((entry) => names.has(entry) || names.has(path.parse(entry).name)) ?? [...names]
  ).toSorted();
}
