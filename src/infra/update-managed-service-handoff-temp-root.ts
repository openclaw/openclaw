import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { resolveTimeoutMs } from "../config/timeout-defaults.js";
import { resolveServiceTmpDir } from "../daemon/service-tmp-dir.js";

let darwinUserTempDir: string | undefined;

function samePath(left: string, right: string): boolean {
  const canonical = (value: string) => {
    try {
      return fs.realpathSync.native(value);
    } catch {
      return path.resolve(value);
    }
  };
  return path.resolve(left) === path.resolve(right) || canonical(left) === canonical(right);
}

export function resolveManagedUpdateLeaseTempRoot(): string {
  const tmp = os.tmpdir();
  if (
    process.platform !== "darwin" ||
    !samePath(tmp, resolveServiceTmpDir(process.env, "darwin"))
  ) {
    return tmp;
  }
  if (darwinUserTempDir === undefined) {
    try {
      const value = execFileSync("/usr/bin/getconf", ["DARWIN_USER_TEMP_DIR"], {
        encoding: "utf8",
        env: {},
        stdio: ["ignore", "pipe", "ignore"],
        timeout: resolveTimeoutMs("infra.update-managed-service-handoff-temp-root", 5000),
      }).trim();
      if (path.isAbsolute(value)) {
        darwinUserTempDir = path.resolve(value);
      }
    } catch {}
  }
  return darwinUserTempDir ?? tmp;
}
