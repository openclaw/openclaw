import path from "node:path";

type RuntimeCommand = {
  programArguments: readonly string[];
  environment?: NodeJS.ProcessEnv;
};

export function repairLinuxGatewayRuntimePath(
  servicePath: string,
  previous: RuntimeCommand | null,
  selected: RuntimeCommand,
): string {
  const oldExecutable = previous?.programArguments[0];
  const newExecutable = selected.programArguments[0];
  if (
    !oldExecutable ||
    !newExecutable ||
    previous?.environment?.OPENCLAW_WRAPPER ||
    selected.environment?.OPENCLAW_WRAPPER ||
    !path.posix.isAbsolute(oldExecutable) ||
    !path.posix.isAbsolute(newExecutable) ||
    oldExecutable.includes(":") ||
    newExecutable.includes(":")
  ) {
    return servicePath;
  }
  const name = path.posix.basename(oldExecutable);
  if ((name !== "node" && name !== "bun") || name !== path.posix.basename(newExecutable)) {
    return servicePath;
  }
  const entries = servicePath.split(":");
  const oldDir = path.posix.dirname(oldExecutable);
  const stale = entries.indexOf(oldDir);
  const active = entries.indexOf(path.posix.dirname(newExecutable));
  if (stale < 0 || active <= stale) {
    return servicePath;
  }
  entries.splice(stale, 1);
  entries.splice(active, 0, oldDir);
  return entries.join(":");
}
