import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { runCommandWithTimeout } from "../process/exec.js";
import { detectUpdateInstall, resolveUpdateInstallationIdentity } from "./installation-identity.js";

const directories = useAutoCleanupTempDirTracker(afterEach);

async function git(...args: string[]) {
  const result = await runCommandWithTimeout(["git", ...args], { timeoutMs: 5_000 });
  expect(result.code, result.stderr).toBe(0);
}

it("keeps an npm package inside an unrelated checkout package-owned", async () => {
  const repo = directories.make("openclaw-enclosing-git-");
  await git("init", repo);
  const root = path.join(repo, "prefix", "lib", "node_modules", "openclaw");
  await fs.mkdir(root, { recursive: true });
  await fs.writeFile(path.join(root, "package.json"), '{"name":"openclaw"}');

  expect(await detectUpdateInstall(root)).toEqual({ kind: "package" });
  expect(await resolveUpdateInstallationIdentity(root)).toEqual({
    packageRoot: await fs.realpath(root),
  });
});

it.each(["checkout", "release-worktree", "separate-git-dir", "symlink"] as const)(
  "keeps a %s Git-owned with its checkout identity",
  async (layout) => {
    const base = directories.make("openclaw-git-install-");
    const checkout = path.join(base, "checkout");
    const common = layout === "separate-git-dir" ? path.join(base, "metadata") : undefined;
    await git("init", ...(common ? ["--separate-git-dir", common] : []), checkout);
    let root = checkout;
    if (layout === "release-worktree") {
      await git(
        "-C",
        checkout,
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.invalid",
        "commit",
        "--allow-empty",
        "-m",
        "initial",
      );
      root = path.join(base, "release");
      await git("-C", checkout, "worktree", "add", "--detach", root, "HEAD");
    } else if (layout === "symlink") {
      root = path.join(base, "alias");
      await fs.symlink(checkout, root, process.platform === "win32" ? "junction" : "dir");
    }

    expect(await detectUpdateInstall(root)).toEqual({
      kind: "git",
      checkout: common ? root : await fs.realpath(checkout),
    });
    expect(await resolveUpdateInstallationIdentity(root)).toEqual({
      gitCommonDir: await fs.realpath(common ?? path.join(checkout, ".git")),
    });
  },
);
