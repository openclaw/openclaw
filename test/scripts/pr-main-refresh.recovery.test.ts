import { execFileSync, spawn } from "node:child_process";
import {
  closeSync,
  constants,
  createReadStream,
  existsSync,
  openSync,
  readFileSync,
  statSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { assertFixtureProcessGroupStopped } from "./exited-descendant-reaper.test-support.js";
import {
  describePosix,
  expectWorkflowBinding,
  useMainRefreshFixture,
} from "./pr-main-refresh.test-support.js";

const fixture = useMainRefreshFixture();

function recoverFixtureLock(f: ReturnType<typeof fixture>, oid: string) {
  const pgid = Number(/^pgid=(\d+)$/m.exec(f.git(f.canonical, "cat-file", "blob", oid))?.[1]);
  expect(pgid).toBeGreaterThan(1);
  assertFixtureProcessGroupStopped(pgid);
  const result = f.run(["lock-recover", "42", oid, "--confirmed-no-running-tools"]);
  expect(result.status, result.stdout + result.stderr).toBe(0);
  expect(
    f.git(
      f.canonical,
      "for-each-ref",
      "--format=%(refname)",
      "refs/openclaw/pr-operation-locks/42",
    ),
  ).toBe("");
}

describePosix("native PR main refresh boundaries", () => {
  it("qualifies an existing cold worktree without replacing it and reuses its binding", () => {
    const f = fixture();
    const gitDir = f.git(f.worktree, "rev-parse", "--absolute-git-dir");
    const identities = () =>
      [f.worktree, gitDir].map((path) => {
        const { dev, ino } = statSync(path);
        return { dev, ino };
      });
    const original = identities();
    const before = f.git(f.worktree, "write-tree");
    f.git(f.canonical, "update-ref", "-d", "refs/remotes/origin/main");
    f.configure({ failFetchAt: 1 });
    const failed = f.run("review-checkout-main");
    expect(failed.status, failed.stdout + failed.stderr).not.toBe(0);
    expect(failed.stderr).toContain("fatal: injected main fetch failure");
    expect(identities()).toEqual(original);
    expect(f.git(f.worktree, "write-tree")).toBe(before);
    expect(f.git(f.worktree, "rev-parse", "HEAD")).toBe(f.head);
    expect(f.git(f.canonical, "for-each-ref", "refs/openclaw/pr-workflow-bindings")).toBe("");
    f.configure({ failFetchAt: 0 });
    f.env.OPENCLAW_PR_PHASE_TIMINGS = "1";
    f.env.LC_ALL = "C";
    const first = f.run("review-checkout-main");
    expect(first.status, first.stdout + first.stderr).toBe(0);
    for (const phase of ["git-fetch", "git-restore", "git-checkout"]) {
      expect(first.stderr).toContain(`openclaw-pr-timing phase=${phase} seconds=`);
    }
    expect(first.stdout).not.toContain("openclaw-pr-timing");
    const binding = expectWorkflowBinding(f, f.main);
    const second = f.run("review-checkout-main");
    expect(second.status, second.stdout + second.stderr).toBe(0);
    expect(expectWorkflowBinding(f, f.main)).toBe(binding);
    expect(f.git(f.worktree, "rev-parse", "--absolute-git-dir")).toBe(gitDir);
    expect(identities()).toEqual(original);
    expect(f.git(f.worktree, "rev-parse", "HEAD")).toBe(f.main);
    expect(f.git(f.worktree, "status", "--porcelain")).toBe("");
  });

  it("refuses cold admission when the canonical wrapper differs from fetched main", () => {
    const f = fixture();
    const review = join(f.canonical, "scripts/pr-lib/review.sh");
    writeFileSync(review, `${readFileSync(review, "utf8")}\n# Unadmitted canonical change.\n`);
    f.git(f.canonical, "add", "scripts/pr-lib/review.sh");
    f.git(f.canonical, "commit", "-m", "test: unadmitted workflow change");
    f.git(f.canonical, "update-ref", "-d", "refs/remotes/origin/main");
    const before = f.git(f.worktree, "write-tree");
    const result = f.run("review-checkout-main");
    expect(result.status, result.stdout + result.stderr).not.toBe(0);
    expect(result.stderr).toContain(
      "Cold workflow source differs from the running canonical wrapper",
    );
    expect(f.events().filter((e) => e.kind === "main-fetch")).toHaveLength(1);
    expect(f.git(f.worktree, "write-tree")).toBe(before);
    expect(f.git(f.worktree, "rev-parse", "HEAD")).toBe(f.head);
    expect(f.git(f.canonical, "for-each-ref", "refs/openclaw/pr-workflow-bindings")).toBe("");
    expect(
      f.git(
        f.canonical,
        "for-each-ref",
        "--format=%(objectname)",
        "refs/openclaw/pr-workflow-qualification/42",
      ),
    ).toBe(f.main);
  });

  it("rejects a later uninjected provisioner despite an earlier valid receipt", () => {
    const f = fixture();
    f.git(f.canonical, "worktree", "remove", "--force", f.worktree);
    const first = f.run("review-checkout-main");
    expect(first.status, first.stdout + first.stderr).toBe(0);
    f.assertPrivateHandoffVerified();

    f.git(f.canonical, "worktree", "remove", "--force", f.worktree);
    const nodeOptions = f.env.NODE_OPTIONS;
    delete f.env.NODE_OPTIONS;
    try {
      const second = f.run("review-checkout-main");
      expect(second.status, second.stdout + second.stderr).not.toBe(0);
      expect(second.stderr).toContain("Missing private handoff preload");
      expect(existsSync(f.worktree)).toBe(false);
      expect(() => f.assertPrivateHandoffVerified()).toThrow(
        "not every launched provisioner received its private store",
      );
    } finally {
      f.env.NODE_OPTIONS = nodeOptions;
    }
    expect(f.git(f.canonical, "for-each-ref", "refs/openclaw/pr-operation-locks")).toBe("");
  });

  it("invalidates the previous snapshot when the same operation provisions a new worktree", () => {
    const f = fixture();
    f.configure({ moveAfterFirstFetch: true });
    const result = f.shell(
      `
acquire_pr_operation_lock 42
enter_worktree 42 false
printf 'first=%s\\n' "$PR_MAIN_SHA"
cd "$(repo_root)"
git worktree remove --force .worktrees/pr-42
enter_worktree 42 false
printf 'replacement=%s\\n' "$PR_MAIN_SHA"
`,
      { supervised: true },
    );
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(result.stdout).toContain(`first=${f.main}\n`);
    expect(result.stdout).toContain(`replacement=${f.movedMain}\n`);
    expect(
      f
        .events()
        .filter((e) => e.kind === "fetched")
        .map((e) => e.sha),
    ).toEqual([f.main, f.movedMain, f.movedMain]);
    expect(f.git(f.worktree, "rev-parse", "HEAD")).toBe(f.movedMain);
    expect(
      f.git(f.canonical, "for-each-ref", "--format=%(refname)", "refs/openclaw/pr-operation-locks"),
    ).toBe("");
  });

  it.each([
    { phase: "qualification", fetchNumber: 1 },
    { phase: "bootstrap", fetchNumber: 2 },
    { phase: "private", fetchNumber: 3 },
  ])(
    "recovers cold $phase fetch interruption through the native exact owner",
    async ({ fetchNumber }) => {
      const f = fixture();
      f.git(f.canonical, "worktree", "remove", "--force", f.worktree);
      f.git(f.canonical, "checkout", "--detach", f.head);
      f.git(f.canonical, "update-ref", "-d", "refs/remotes/origin/main");
      f.git(f.canonical, "update-ref", "refs/heads/origin/main", f.head);
      const readyPath = join(f.root, "fetch-ready.fifo");
      const holdPath = join(f.root, "fetch-hold.fifo");
      execFileSync("mkfifo", [readyPath, holdPath]);
      f.env.OPENCLAW_TEST_FETCH_READY = readyPath;
      f.env.OPENCLAW_TEST_FETCH_HOLD = holdPath;
      writeFileSync(
        join(f.root, "hold-upload-pack"),
        `#!/usr/bin/env bash
set -euo pipefail
printf '%s\\t%s\\n' "$$" "$(ps -o pgid= -p "$$")" > "$OPENCLAW_TEST_FETCH_READY"
read -r release < "$OPENCLAW_TEST_FETCH_HOLD"
`,
        { mode: 0o755 },
      );
      f.configure({ pauseFetchAt: fetchNumber });
      const reader = createReadStream(readyPath, { encoding: "utf8" });
      const ready = new Promise<string>((resolve, reject) => {
        let data = "";
        reader.on("data", (chunk) => {
          data += chunk.toString();
          const newline = data.indexOf("\n");
          if (newline >= 0) {
            resolve(data.slice(0, newline));
          }
        });
        reader.once("error", reject);
      });
      const controller = spawn(
        "bash",
        [join(f.canonical, "scripts/pr"), "review-checkout-main", "42"],
        {
          cwd: f.canonical,
          env: f.env,
          stdio: ["ignore", "pipe", "pipe"],
        },
      );
      let stdout = "",
        stderr = "";
      controller.stdout.on("data", (chunk) => {
        stdout += chunk;
      });
      controller.stderr.on("data", (chunk) => {
        stderr += chunk;
      });
      const exited = new Promise<number | null>((resolve, reject) => {
        controller.once("error", reject);
        controller.once("close", resolve);
      });
      const lockRef = "refs/openclaw/pr-operation-locks/42";
      const ownerFields = (oid: string) =>
        Object.fromEntries(
          f
            .git(f.canonical, "cat-file", "blob", oid)
            .split("\n")
            .map((line) => line.split("=")),
        );
      try {
        const handshake = await Promise.race([
          ready,
          exited.then((code) => {
            throw new Error(`Exited before fetch readiness: ${code}\n${stdout}${stderr}`);
          }),
        ]);
        const [uploadPid, uploadPgid] = handshake.split("\t").map(Number);
        const owner = f.git(f.canonical, "rev-parse", lockRef);
        const fields = ownerFields(owner);
        expect(uploadPid).toBeGreaterThan(1);
        expect(Number(fields.supervisor_pid)).toBe(controller.pid);
        expect(Number(fields.pgid)).toBe(uploadPgid);
        const initializedTree = existsSync(f.worktree)
          ? f.git(f.worktree, "write-tree")
          : undefined;
        const indexExists =
          existsSync(f.worktree) &&
          existsSync(join(f.git(f.worktree, "rev-parse", "--absolute-git-dir"), "index"));
        f.git(f.origin, "update-ref", "refs/heads/main", f.movedMain);
        controller.kill("SIGTERM");
        expect(await exited, stdout + stderr).toBe(143);
        expect(f.git(f.canonical, "rev-parse", lockRef)).toBe(owner);
        expect(stderr).toContain(`lock-recover 42 ${owner} --confirmed-no-running-tools`);
        recoverFixtureLock(f, owner);
        f.configure({ pauseFetchAt: 0 });
        const retry = f.run("review-checkout-main");
        const retryOwner = f.git(f.canonical, "for-each-ref", "--format=%(objectname)", lockRef);
        if (retryOwner) {
          recoverFixtureLock(f, retryOwner);
        }
        expect(retry.status, retry.stdout + retry.stderr).toBe(0);
        expect(initializedTree).toBe(
          fetchNumber < 3 ? undefined : f.git(f.canonical, "rev-parse", `${f.main}^{tree}`),
        );
        expect(indexExists).toBe(fetchNumber === 3);
        expect(f.git(f.worktree, "rev-parse", "HEAD")).toBe(f.movedMain);
        expect(f.git(f.worktree, "status", "--porcelain")).toBe("");
        expect(f.git(f.canonical, "rev-parse", "HEAD")).toBe(f.head);
      } finally {
        if (controller.exitCode === null && controller.signalCode === null) {
          controller.kill("SIGTERM");
        }
        await exited;
        const fd = openSync(readyPath, constants.O_RDWR);
        writeSync(fd, "\n");
        closeSync(fd);
        reader.destroy();
      }
    },
  );
});
