import { mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { describe, expect } from "vitest";
import { createCommandTest, type CommandFixture } from "../helpers/command-fixture.js";

const it = createCommandTest();
const describePosix = process.platform === "win32" ? describe.skip : describe;
const wrapper = join(process.cwd(), "scripts/pr");

function executable(path: string, body: string) {
  writeFileSync(path, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  return path;
}

async function run(
  command: CommandFixture,
  args: string[],
  env: NodeJS.ProcessEnv,
  bin = "/bin/bash",
  timeout = 15_000,
) {
  const result = await command.run(bin, args, {
    timeout,
    env: { ...process.env, ...env },
  });
  expect(result.error, result.stderr).toBeUndefined();
  return result;
}

describePosix("scripts/pr host tooling", () => {
  it("rejects a failing selected Git before reading wrapper code", async ({ command }) => {
    const result = await run(
      command,
      [wrapper, "ls"],
      { OPENCLAW_PR_GIT: "/bin/false" },
      undefined,
      5000,
    );
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("git preflight failed or exceeded 10 seconds: /bin/false");
    expect(result.stderr).toContain("xcode-select -p:");
    expect(result.stderr).toContain(
      "export DEVELOPER_DIR=/Applications/Xcode.app/Contents/Developer or set OPENCLAW_PR_GIT",
    );
    expect(result.stderr).not.toContain("uncommitted changes");
  });

  it("passes the selected Git to supervised descendants and removes its PATH adapter", async ({
    command,
  }) => {
    const root = command.createTempDir("openclaw-pr-selected-git-");
    const bin = join(root, "bin");
    mkdirSync(bin);
    executable(join(bin, "git"), 'echo "wrong PATH Git" >&2; exit 99');
    const git = executable(join(root, "custom-git"), 'printf "selected Git: %s\\n" "$*"');
    const operation = executable(
      join(root, "operation"),
      "set -e\ngit --version\nprintf 'phase\\toperation-complete\\n' >&3",
    );
    const result = await run(
      command,
      [join(process.cwd(), "scripts/pr-lib/process-group-runner.mjs"), root, operation],
      {
        OPENCLAW_PR_GIT: git,
        PATH: `${bin}${delimiter}${process.env.PATH ?? ""}`,
        TMPDIR: root,
      },
      process.execPath,
    );
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toBe("selected Git: --version\n");
    expect(
      readdirSync(root).filter((entry) => entry.startsWith("openclaw-pr-lock-release-")),
    ).toEqual([]);
  });

  it.concurrent("bounds a hung Git launcher and its child at ten seconds", async ({ command }) => {
    const root = command.createTempDir("openclaw-pr-hung-git-");
    const git = executable(join(root, "sleeping-git"), "sleep 60");
    const started = Date.now();
    const result = await run(command, [wrapper, "ls"], { OPENCLAW_PR_GIT: git });
    expect(result.status).toBe(1);
    expect(Date.now() - started).toBeGreaterThanOrEqual(9000);
    expect(result.stderr).toContain(`git preflight failed or exceeded 10 seconds: ${git}`);
  }, 20_000);

  it.concurrent("bounds the Python process-identity fallback when its launcher hangs", async ({
    command,
  }) => {
    const root = command.createTempDir("openclaw-pr-hung-python-");
    executable(join(root, "python3"), "sleep 60");
    const started = Date.now();
    const result = await run(
      command,
      [
        "-c",
        'source "$1"; uname() { echo Darwin; }; pr_operation_lock_darwin_identity identity "$$"',
        "pr-python-preflight",
        join(process.cwd(), "scripts/pr-lib/operation-lock.sh"),
      ],
      { PATH: `${root}${delimiter}${process.env.PATH ?? ""}` },
    );
    expect(result.status).not.toBe(0);
    expect(Date.now() - started).toBeGreaterThanOrEqual(9000);
  }, 20_000);
});
