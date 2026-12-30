import { spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { expect, it } from "vitest";
import { withTempDir } from "../test-utils/temp-dir.js";
import { installAgentGitShim } from "./agent-git-shim-install.js";

const TEMPLATE_ID = "11111111-2222-3333-4444-555555555555";

function run(command: string, args: string[], cwd: string) {
  const result = spawnSync(command, args, { cwd, encoding: "utf8" });
  return { ...result, output: `${result.stdout}${result.stderr}` };
}

function git(cwd: string, ...args: string[]) {
  const result = run("git", args, cwd);
  expect(result.status, result.output).toBe(0);
  return result.stdout.trim();
}

async function createFixture(root: string) {
  const bin = path.join(root, "bin");
  const repo = path.join(root, "repo");
  await fs.mkdir(bin);
  await fs.mkdir(repo);
  await installAgentGitShim(bin, process.env.PATH ?? "");
  git(repo, "init", "-q", "-b", "main");
  git(repo, "config", "user.name", "Test");
  git(repo, "config", "user.email", "test@example.com");
  for (const name of ["kept", "changed", "deleted"]) {
    await fs.writeFile(path.join(repo, name), `${name}\n`);
  }
  git(repo, "add", ".");
  git(repo, "commit", "-qm", "first");
  const first = git(repo, "rev-parse", "HEAD");
  await fs.writeFile(path.join(repo, "changed"), "new content\n");
  await fs.writeFile(path.join(repo, "added"), "added\n");
  git(repo, "rm", "-q", "deleted");
  git(repo, "add", ".");
  git(repo, "commit", "-qm", "second");
  const agentGit = (...args: string[]) => run(path.join(bin, "git"), args, repo);
  return { repo, first, second: git(repo, "rev-parse", "HEAD"), agentGit };
}

async function expectCheckout(target: string, commit: string) {
  expect(git(target, "rev-parse", "HEAD")).toBe(commit);
  expect(git(target, "status", "--porcelain", "--ignored")).toBe("");
  expect((await fs.readdir(target)).toSorted()).toEqual([".git", "added", "changed", "kept"]);
  expect(await fs.readFile(path.join(target, "changed"), "utf8")).toBe("new content\n");
}

it.skipIf(process.platform === "win32")("adds worktrees without a managed template", () =>
  withTempDir("agent-git-worktree-", async (root) => {
    const { repo, second, agentGit } = await createFixture(root);
    const added = agentGit("worktree", "add", "--detach", "../plain", second);
    expect(added.status, added.output).toBe(0);
    await expectCheckout(path.join(root, "plain"), second);
    expect(git(repo, "worktree", "list")).toContain("plain");
  }),
);

it("adds worktrees from a managed Btrfs template", (context) =>
  withTempDir("agent-git-snapshot-", async (root) => {
    const template = path.join(root, ".templates", TEMPLATE_ID);
    await fs.mkdir(path.dirname(template));
    if (
      process.platform !== "linux" ||
      run("btrfs", ["subvolume", "create", template], root).status !== 0
    ) {
      context.skip("requires a Btrfs temporary directory and btrfs-progs");
    }
    const { repo, first, second, agentGit } = await createFixture(root);
    git(repo, "worktree", "add", "-q", "--no-checkout", "--detach", "../seed", first);
    await fs.copyFile(path.join(root, "seed", ".git"), path.join(template, ".git"));
    await fs.rm(path.join(root, "seed"), { recursive: true });
    git(repo, "worktree", "repair", template);
    git(template, "reset", "-q", "--hard");
    const kept = await fs.stat(path.join(template, "kept"));

    await fs.writeFile(path.join(repo, ".git", "info", "exclude"), "ignored\n");
    await fs.writeFile(path.join(template, "ignored"), "local\n");
    await fs.writeFile(path.join(template, "untracked"), "local\n");

    for (const [name, args] of [
      ["detached", ["worktree", "add", "--detach", "../detached", second]],
      ["branch", ["worktree", "add", "-b", "topic", "../branch", second]],
      ["relative", ["-C", repo, "worktree", "add", "-q", "../relative", "--detach", second]],
    ] as const) {
      const target = path.join(root, name);
      const added = agentGit(...args);
      expect(added.status, added.output).toBe(0);
      await expectCheckout(target, second);
      expect((await fs.stat(target)).ino).toBe(256);
      const file = await fs.stat(path.join(target, "kept"));
      expect({ ino: file.ino, ctimeMs: file.ctimeMs }).toEqual({
        ino: kept.ino,
        ctimeMs: kept.ctimeMs,
      });
    }
    expect(git(path.join(root, "branch"), "branch", "--show-current")).toBe("topic");

    await fs.writeFile(path.join(root, "detached", "kept"), "private\n");
    expect(await fs.readFile(path.join(template, "kept"), "utf8")).toBe("kept\n");
    const lacksSubvolumeDelete =
      run("btrfs", ["subvolume", "delete", "../relative"], repo).status !== 0;
    if (lacksSubvolumeDelete) {
      const removed = agentGit("worktree", "remove", "--force", "../relative");
      expect(removed.status, removed.output).toBe(0);
      expect(await fs.readdir(root)).not.toContain("relative");
    }
    await fs.chmod(path.join(template, "kept"), 0o444);
    expect(agentGit("worktree", "add", "--detach", "../writable", second).status).toBe(0);
    expect((await fs.stat(path.join(root, "writable", "kept"))).mode & 0o777).toBe(0o644);
    await fs.chmod(path.join(template, "kept"), 0o644);

    const removed = agentGit("worktree", "remove", "--force", "../detached");
    expect(removed.status, removed.output).toBe(0);
    await expect(fs.stat(path.join(root, "detached"))).rejects.toMatchObject({ code: "ENOENT" });

    const index = path.join(repo, ".git", "worktrees", "seed", "index");
    await fs.writeFile(`${index}.lock`, "");
    expect(agentGit("worktree", "add", "--detach", "../locked", second).status).toBe(0);
    await expectCheckout(path.join(root, "locked"), second);
    expect((await fs.stat(path.join(root, "locked"))).ino).not.toBe(256);
    await fs.rm(`${index}.lock`);

    const attributes = path.join(root, "attributes");
    const condition = path.join(root, "condition");
    await fs.writeFile(attributes, "kept text eol=crlf\n");
    await fs.writeFile(condition, `[core]\n\tattributesFile = ${attributes}\n`);
    git(repo, "config", "includeIf.onbranch:external.path", condition);
    expect(agentGit("worktree", "add", "-b", "external", "../external", second).status).toBe(0);
    expect(await fs.readFile(path.join(root, "external", "kept"), "utf8")).toBe("kept\r\n");
    git(repo, "config", "--unset", "includeIf.onbranch:external.path");

    git(repo, "config", "extensions.worktreeConfig", "true");
    git(repo, "config", "--worktree", "core.autocrlf", "true");
    expect(agentGit("worktree", "add", "--detach", "../own-config", second).status).toBe(0);
    expect(await fs.readFile(path.join(root, "own-config", "kept"), "utf8")).toBe("kept\r\n");
    git(repo, "config", "--worktree", "--unset", "core.autocrlf");
    git(repo, "config", "--worktree", "core.attributesFile", attributes);
    expect(agentGit("worktree", "add", "--detach", "../own-attributes", second).status).toBe(0);
    expect(await fs.readFile(path.join(root, "own-attributes", "kept"), "utf8")).toBe("kept\r\n");
    git(repo, "config", "--worktree", "--unset", "core.attributesFile");
    git(repo, "config", "--unset", "extensions.worktreeConfig");

    const shim = path.join(root, "bin", "git");
    const add = '"$0" worktree add --detach "$@"';
    expect(run("sh", ["-c", `umask 077; ${add}`, shim, "../private", second], repo).status).toBe(0);
    const privateFile = await fs.stat(path.join(root, "private", "kept"));
    expect(privateFile.mode & 0o777).toBe(0o600);

    const shared = path.join(root, "shared");
    await fs.mkdir(shared);
    await fs.chmod(shared, 0o2755);
    expect(agentGit("worktree", "add", "--detach", "../shared/copy", second).status).toBe(0);
    expect((await fs.stat(path.join(shared, "copy"))).mode & 0o2000).toBe(0o2000);

    await fs.mkdir(path.join(repo, "src"));
    await fs.writeFile(path.join(repo, "src", "nested"), "nested\n");
    await fs.writeFile(path.join(repo, ".gitattributes"), "src/nested text -eol\n");
    git(repo, "add", ".");
    git(repo, "commit", "-qm", "nested");
    git(template, "checkout", "-q", "--detach", "main");
    const nested = path.join(template, "src", "nested");
    await fs.writeFile(nested, "nested\r\n");
    git(template, "-c", "core.autocrlf=true", "add", "src/nested");
    expect(agentGit("worktree", "add", "--detach", "../stale", "HEAD").status).toBe(0);
    expect(await fs.readFile(path.join(root, "stale", "src", "nested"), "utf8")).toBe("nested\n");
    await fs.writeFile(nested, "nested\n");
    git(template, "add", "src/nested");
    git(template, "checkout", "-q", "--detach", second);

    await fs.writeFile(path.join(repo, ".gitattributes"), "kept text eol=crlf\n");
    git(repo, "add", ".gitattributes");
    git(repo, "commit", "-qm", "line endings");
    for (const [name, prefix] of [
      ["endings", ""],
      ["literal", "GIT_LITERAL_PATHSPECS=1 "],
    ]) {
      const args = ["-c", `${prefix}${add}`, shim, `../${name}`, "HEAD"];
      expect(run("sh", args, repo).status).toBe(0);
      expect(await fs.readFile(path.join(root, name ?? "", "kept"), "utf8")).toBe("kept\r\n");
    }

    const stop = path.join(root, "stop");
    await fs.writeFile(
      stop,
      `#!/bin/sh
pid=$PPID
while [ "$pid" -gt 1 ]; do
  case $(ps -o args= -p "$pid") in *"${shim} "*) kill -TERM "$pid"; exit 0 ;; esac
  pid=$(ps -o ppid= -p "$pid" | tr -d ' ')
done
exit 1
`,
      { mode: 0o755 },
    );
    await fs.writeFile(path.join(repo, ".gitattributes"), "kept filter=stop\n");
    git(repo, "commit", "-qam", "filter");
    const expectStopped = async (name: string) => {
      const interrupted = agentGit("worktree", "add", "-b", name, `../${name}`, "HEAD");
      expect(interrupted.status, interrupted.output).toBe(1);
      await expect(fs.stat(path.join(root, name))).rejects.toMatchObject({ code: "ENOENT" });
      expect(git(repo, "worktree", "list")).not.toContain(name);
    };
    git(template, "checkout", "-q", "--detach", "main");
    const expectNativeOutput = async (name: string, prefix = "", writesOutput = true) => {
      const args = ["-c", `${prefix}${add}`, shim, `../${name}`, "HEAD"];
      const added = run("sh", args, repo);
      expect(added.status, added.output).toBe(0);
      const target = path.join(root, name);
      if (name !== "post-index-change") {
        expect((await fs.stat(target)).ino).not.toBe(256);
      }
      expect((await fs.readdir(target)).includes("ignored")).toBe(writesOutput);
    };
    git(repo, "config", "filter.stop.smudge", "tee ignored");
    await expectNativeOutput("filtered");
    await expectNativeOutput("other-config", "GIT_CONFIG=/dev/null ");
    git(repo, "config", "--remove-section", "filter.stop");
    const writeOutput = 'top=$(git rev-parse --show-toplevel) && echo hook > "$top/ignored"';
    await fs.mkdir(path.join(repo, ".git", "hooks"), { recursive: true });
    for (const name of ["post-checkout", "post-index-change"]) {
      const file = path.join(repo, ".git", "hooks", name);
      await fs.writeFile(file, `#!/bin/sh\n${writeOutput}\n`, { mode: 0o755 });
      await expectNativeOutput(name);
      await fs.rm(file);
    }
    git(repo, "config", "hook.setup.event", "post-checkout");
    git(repo, "config", "hook.setup.command", writeOutput);
    expect(agentGit("worktree", "add", "--detach", "../configured", "HEAD").status).toBe(0);
    expect((await fs.stat(path.join(root, "configured"))).ino).not.toBe(256);
    git(repo, "config", "--remove-section", "hook.setup");
    await expectNativeOutput("disabled", "OPENCLAW_WORKTREE_ACCELERATION=off ", false);
    git(repo, "config", "core.hooksPath", "project-hooks");
    const projectHook = path.join(repo, "project-hooks", "post-checkout");
    await fs.mkdir(path.dirname(projectHook));
    await fs.writeFile(projectHook, `#!/bin/sh\n${writeOutput}\n`, { mode: 0o755 });
    git(repo, "checkout", "-qb", "with-hook");
    git(repo, "add", "project-hooks");
    git(repo, "commit", "-qm", "hook");
    git(repo, "checkout", "-q", "main");
    git(repo, "worktree", "add", "-q", "--detach", "../native-hook", "with-hook");
    expect(agentGit("worktree", "add", "--detach", "../shim-hook", "with-hook").status).toBe(0);
    expect((await fs.readdir(path.join(root, "shim-hook"))).toSorted()).toEqual(
      (await fs.readdir(path.join(root, "native-hook"))).toSorted(),
    );
    git(repo, "config", "--unset", "core.hooksPath");
    git(repo, "config", "extensions.worktreeConfig", "true");
    expect(agentGit("worktree", "add", "--detach", "../reused", "HEAD").status).toBe(0);
    expect((await fs.stat(path.join(root, "reused"))).ino).toBe(256);
    git(template, "checkout", "-q", "--detach", second);
    git(repo, "config", "filter.stop.smudge", stop);
    await expectStopped("during-files");
    git(repo, "config", "--remove-section", "filter.stop");
    const hook = path.join(repo, ".git", "hooks", "reference-transaction");
    await fs.mkdir(path.dirname(hook), { recursive: true });
    await fs.copyFile(stop, hook);
    await expectStopped("during-registration");
    await fs.rm(hook);

    const damagingGit = path.join(root, "damaging-git");
    const nativeGit = path.join(git(repo, "--exec-path"), "git");
    await fs.writeFile(
      damagingGit,
      `#!/bin/sh
case "$*" in *diff-index*) rm -f ../repo/nested/.git ;; esac
exec "${nativeGit}" "$@"
`,
      { mode: 0o755 },
    );
    const damagedShim = path.join(root, "damaged-shim");
    const source = await fs.readFile(shim, "utf8");
    await fs.writeFile(damagedShim, source.replace(/^git=.*$/mu, `git="${damagingGit}"`), {
      mode: 0o755,
    });
    await fs.writeFile(path.join(repo, "kept"), "unsaved\n");
    const damaged = run(damagedShim, ["worktree", "add", "--detach", "nested", second], repo);
    expect(damaged.status, damaged.output).not.toBe(0);
    expect(await fs.readFile(path.join(repo, "kept"), "utf8")).toBe("unsaved\n");
    await expect(fs.stat(path.join(repo, "nested"))).rejects.toMatchObject({ code: "ENOENT" });
    git(repo, "checkout", "-q", "--", "kept");

    const missingTree = git(repo, "commit-tree", `${second}^{tree}`, "-m", "unreadable");
    const tree = git(repo, "rev-parse", `${second}:`);
    const object = path.join(repo, ".git", "objects", tree.slice(0, 2), tree.slice(2));
    await fs.rename(object, `${object}.hidden`);
    expect(agentGit("worktree", "add", "--detach", "../broken", missingTree).status).not.toBe(0);
    await expect(fs.stat(path.join(root, "broken"))).rejects.toMatchObject({ code: "ENOENT" });
    await fs.rename(`${object}.hidden`, object);
    expect((await fs.readdir(root)).filter((name) => name.includes(".openclaw-"))).toEqual([]);
  }));
