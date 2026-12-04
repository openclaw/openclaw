import { spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const REPO_ROOT = path.resolve(import.meta.dirname, "..", "..");
const HOST_TIMEOUT_SH = path.join(REPO_ROOT, "scripts", "lib", "host-timeout.sh");

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await fs.rm(dir, { recursive: true, force: true });
    }
  }
});

async function runWithFakeTimeout(fakeScript: string): Promise<{
  status: number | null;
  stdout: string;
  stderr: string;
  recordedArgs: string[];
}> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-host-timeout-"));
  tempDirs.push(dir);
  const binDir = path.join(dir, "bin");
  await fs.mkdir(binDir, { recursive: true });
  const logFile = path.join(dir, "calls.log");
  const fakeTimeout = path.join(binDir, "timeout");
  await fs.writeFile(fakeTimeout, fakeScript, { mode: 0o755 });

  const result = spawnSync(
    "bash",
    [
      "-euo",
      "pipefail",
      "-c",
      `source "${HOST_TIMEOUT_SH}" && openclaw_host_timeout_cmd 15s echo hello-world`,
    ],
    {
      env: {
        ...process.env,
        PATH: `${binDir}:/usr/bin:/bin`,
        FAKE_TIMEOUT_LOG: logFile,
      },
      encoding: "utf8",
    },
  );

  let recordedArgs: string[];
  try {
    const raw = await fs.readFile(logFile, "utf8");
    recordedArgs = raw.trim().split("\n").filter(Boolean);
  } catch {
    recordedArgs = [];
  }

  return {
    status: result.status,
    stdout: result.stdout,
    stderr: result.stderr,
    recordedArgs,
  };
}

describe("openclaw_host_timeout_cmd", () => {
  it("passes --foreground alongside --kill-after when supported (GNU and uutils timeout)", async () => {
    const result = await runWithFakeTimeout(`#!/usr/bin/env bash
printf '%s\\n' "$*" >> "$FAKE_TIMEOUT_LOG"
# Simulate GNU / uutils timeout supporting --foreground and --kill-after
while [[ "$#" -gt 0 ]]; do
  case "$1" in
    --foreground|--kill-after=*) shift ;;
    *) break ;;
  esac
done
shift # duration
exec "$@"
`);

    expect(result.status).toBe(0);
    expect(result.stdout.trim()).toBe("hello-world");
    expect(result.recordedArgs.at(-1)).toBe("--foreground --kill-after=30s 15s echo hello-world");
  });

  it("falls back to --kill-after without --foreground when --foreground is unsupported", async () => {
    const result = await runWithFakeTimeout(`#!/usr/bin/env bash
for arg in "$@"; do
  if [[ "$arg" == "--foreground" ]]; then
    exit 125
  fi
done
printf '%s\\n' "$*" >> "$FAKE_TIMEOUT_LOG"
while [[ "$#" -gt 0 ]]; do
  case "$1" in
    --kill-after=*) shift ;;
    *) break ;;
  esac
done
shift # duration
exec "$@"
`);

    expect(result.status).toBe(0);
    expect(result.stdout.trim()).toBe("hello-world");
    expect(result.recordedArgs.at(-1)).toBe("--kill-after=30s 15s echo hello-world");
  });

  it("falls back to plain timeout when neither --foreground nor --kill-after is supported", async () => {
    const result = await runWithFakeTimeout(`#!/usr/bin/env bash
for arg in "$@"; do
  case "$arg" in
    --foreground|--kill-after=*) exit 125 ;;
  esac
done
printf '%s\\n' "$*" >> "$FAKE_TIMEOUT_LOG"
shift # duration
exec "$@"
`);

    expect(result.status).toBe(0);
    expect(result.stdout.trim()).toBe("hello-world");
    expect(result.recordedArgs.at(-1)).toBe("15s echo hello-world");
  });
});
