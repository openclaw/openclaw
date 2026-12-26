import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import path from "node:path";

function socketFits(dir: string): boolean {
  const socket = path.join(dir, "mobilebuildmcp-000000000000", "d.sock");
  return Buffer.byteLength(socket) < 104;
}

function resolveMobileBuildEnv() {
  if (process.env.MOBILEBUILDMCP_SOCKET || socketFits(tmpdir())) {
    return process.env;
  }
  const lookup = spawnSync("/usr/bin/getconf", ["DARWIN_USER_TEMP_DIR"], { encoding: "utf8" });
  const dir = lookup.stdout?.trim();
  if (lookup.status !== 0 || !dir || !path.isAbsolute(dir) || !socketFits(dir)) {
    throw new Error(
      "MobileBuildMCP needs a short private temporary directory. Set TMPDIR and retry.",
    );
  }
  return { ...process.env, TMPDIR: dir };
}

export const mobileBuildEnv = resolveMobileBuildEnv();
