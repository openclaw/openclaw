import fs from "node:fs";
import { decodeMountInfoPath } from "@openclaw/normalization-core/mountinfo-path";

export function configRepairMountRefusal(
  configPath: string,
  includeTarget?: string,
): string | undefined {
  if (process.platform !== "linux") {
    return undefined;
  }
  const rootTarget = fs.realpathSync(configPath);
  const mounted = fs
    .readFileSync("/proc/self/mountinfo", "utf8")
    .split("\n")
    .some((line) => {
      const target = decodeMountInfoPath(line.split(" ")[4] ?? "");
      return target === rootTarget || target === includeTarget;
    });
  return mounted
    ? "Changed config is a single-file mount and cannot be safely restored. Run openclaw doctor --fix before retrying the update. Nothing live was changed."
    : undefined;
}
