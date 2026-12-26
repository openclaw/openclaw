import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import path from "node:path";

const daemonSocket = path.join(tmpdir(), "mobilebuildmcp-000000000000", "d.sock");
const darwinSocketPathBytes = 104;

export const mobileBuildEnv =
  Buffer.byteLength(daemonSocket) < darwinSocketPathBytes
    ? process.env
    : {
        ...process.env,
        TMPDIR:
          spawnSync("getconf", ["DARWIN_USER_TEMP_DIR"], { encoding: "utf8" }).stdout?.trim() ||
          "/tmp",
      };
