import os from "node:os";
import path from "node:path";
import { resolveGatewayStateDir } from "./paths.js";

export function resolveServiceTmpDir(
  env: Record<string, string | undefined>,
  platform: "darwin",
): string;
export function resolveServiceTmpDir(
  env: Record<string, string | undefined>,
  platform: NodeJS.Platform,
): string | undefined;
export function resolveServiceTmpDir(
  env: Record<string, string | undefined>,
  platform: NodeJS.Platform,
): string | undefined {
  if (platform === "darwin") {
    try {
      return path.join(resolveGatewayStateDir(env), "tmp");
    } catch {}
  }
  const explicit = env.TMPDIR?.trim();
  if (platform === "linux") {
    return explicit || undefined;
  }
  return explicit || os.tmpdir();
}
