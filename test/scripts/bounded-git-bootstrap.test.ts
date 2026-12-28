import { execFileSync, spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { expect, it } from "vitest";
import { resolveTestNodeExecPath } from "../../src/test-utils/node-process.js";
import { readCiCheckoutStep } from "./ci-checkout.test-support.js";
import {
  gitPathShimShellPrelude,
  resolveGitOutsideFixtures,
} from "./git-path-shim.test-support.js";
import { createScriptTestHarness } from "./test-helpers.js";

const { createTempDir } = createScriptTestHarness();

function stageLauncher(root: string) {
  // Stage the actual entry point outside the empty workspace, without a package install.
  const entry = "scripts/lib/bounded-command.mts";
  for (const file of [
    entry,
    "scripts/lib/managed-child-process.mts",
    "scripts/lib/managed-cleanup-handoff.mts",
    "scripts/lib/vitest-resource-ownership.mts",
    "scripts/lib/windows-taskkill.mjs",
    "scripts/windows-cmd-helpers.mjs",
    "scripts/pr-lib/dependency-lifetime-inherit.cjs",
  ]) {
    const target = path.join(root, file);
    mkdirSync(path.dirname(target), { recursive: true });
    copyFileSync(file, target);
  }
  return path.join(root, entry);
}

it("launches bounded Git with only the trusted files available before checkout", () => {
  const root = createTempDir("openclaw-bounded-git-");
  const workspace = path.join(root, "workspace");
  mkdirSync(workspace);
  const result = spawnSync(
    resolveTestNodeExecPath(),
    [stageLauncher(root), "5000", "--", "git", "init", "--bare", "--template=", "fixture.git"],
    {
      cwd: workspace,
      encoding: "utf8",
      env: {
        PATH: process.env.PATH,
        SystemRoot: process.env.SystemRoot,
        HOME: root,
        USERPROFILE: root,
        TEMP: root,
        TMPDIR: root,
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: path.join(root, "gitconfig"),
      },
    },
  );
  if (process.platform === "win32") {
    expect(result.status, result.stderr).toBe(1);
    expect(result.stderr).toContain("EPROCESS_TREE_VERIFICATION_UNSUPPORTED");
    expect(existsSync(path.join(workspace, "fixture.git"))).toBe(false);
  } else {
    expect(result.status, result.stderr).toBe(0);
    expect(existsSync(path.join(workspace, "fixture.git", "HEAD"))).toBe(true);
  }
});

it.skipIf(process.platform === "win32")(
  "holds both lifetimes through the preflight checkout",
  () => {
    const root = realpathSync(createTempDir("openclaw-git-lifetimes-"));
    const origin = path.join(root, "origin");
    const bin = path.join(root, "bin");
    mkdirSync(origin);
    mkdirSync(bin);
    const realGit = resolveGitOutsideFixtures();
    const env = {
      HOME: root,
      PATH: process.env.PATH,
      GIT_CONFIG_GLOBAL: path.join(root, "gitconfig"),
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_ALLOW_PROTOCOL: "file",
    };
    const git = (cwd: string, ...args: string[]) =>
      execFileSync(realGit, args, { cwd, env, encoding: "utf8" }).trim();
    git(origin, "init", "-q", "--template=", "-b", "main");
    git(origin, "config", "user.name", "Fixture");
    git(origin, "config", "user.email", "fixture@example.invalid");
    git(origin, "commit", "-qm", "workflow", "--allow-empty");
    const workflow = git(origin, "rev-parse", "HEAD");
    writeFileSync(path.join(origin, "target.txt"), "target\n");
    git(origin, "add", "target.txt");
    git(origin, "commit", "-qm", "target");
    const target = git(origin, "rev-parse", "HEAD");
    const repo = "fixture-only/git-lifecycle";
    git(
      origin,
      "config",
      "--global",
      `url.${pathToFileURL(origin).href}.insteadOf`,
      `https://github.com/${repo}.git`,
    );
    const primary = path.join(root, "primary");
    const ancestor = path.join(root, "ancestor");
    for (const file of [primary, ancestor]) {
      writeFileSync(file, "", { mode: 0o600 });
    }
    const launcher = stageLauncher(root);
    const step = path.join(root, "checkout.sh");
    writeFileSync(step, readCiCheckoutStep("preflight").run);
    const probe = path.join(root, "probe.cjs");
    writeFileSync(
      probe,
      `
const assert = require("node:assert/strict");
const { fstatSync, statSync } = require("node:fs");
assert.deepEqual(JSON.parse(process.env.OPENCLAW_PR_LIFETIME_ANCESTORS), [{fd: 10, path: process.env.ANCESTOR}]);
for (const [fd, name] of [[7, process.env.OPENCLAW_PR_LIFETIME_FILE], [10, process.env.ANCESTOR]]) {
  const held = fstatSync(fd);
  const expected = statSync(name);
  assert.equal(held.dev, expected.dev);
  assert.equal(held.ino, expected.ino);
}
`,
    );
    const checkedGit = path.join(root, "checked-git");
    writeFileSync(checkedGit, '#!/bin/bash\nset -eu\n"$NODE" "$PROBE"\nexec "$REAL_GIT" "$@"\n', {
      mode: 0o700,
    });
    for (const implementation of ["original", "managed"]) {
      const workspace = path.join(root, implementation);
      mkdirSync(workspace);
      const command =
        implementation === "original"
          ? 'exec "$CHECKED_GIT" "$@"'
          : 'exec "$NODE" --require "$PRELOAD" "$LAUNCHER" 5000 -- "$CHECKED_GIT" "$@"';
      writeFileSync(
        path.join(bin, "git"),
        `#!/bin/bash\nset -eu\n${gitPathShimShellPrelude(env)}\n${command}\n`,
        { mode: 0o700 },
      );
      const openLifetimes = 'exec 7<"$OPENCLAW_PR_LIFETIME_FILE"; exec 10<"$ANCESTOR"';
      const result = spawnSync("/bin/bash", ["-c", `${openLifetimes}; exec /bin/bash "$STEP"`], {
        cwd: workspace,
        encoding: "utf8",
        env: {
          ...env,
          PATH: `${bin}:${env.PATH}`,
          RUNNER_TEMP: root,
          RUNNER_OS: process.platform === "darwin" ? "macOS" : "Linux",
          CHECKOUT_KIND: "preflight",
          CHECKOUT_REPO: repo,
          GITHUB_REPOSITORY: repo,
          CHECKOUT_REF: target,
          CHECKOUT_FALLBACK_REF: target,
          WORKFLOW_SHA: workflow,
          GITHUB_WORKSPACE: workspace,
          GITHUB_EVENT_NAME: "pull_request",
          GITHUB_OUTPUT: path.join(root, "output"),
          OPENCLAW_PR_LIFETIME_FILE: primary,
          ANCESTOR: ancestor,
          OPENCLAW_PR_LIFETIME_ANCESTORS: JSON.stringify([{ fd: 10, path: ancestor }]),
          PRELOAD: path.join(root, "scripts/pr-lib/dependency-lifetime-inherit.cjs"),
          NODE: resolveTestNodeExecPath(),
          STEP: step,
          PROBE: probe,
          REAL_GIT: realGit,
          CHECKED_GIT: checkedGit,
          LAUNCHER: launcher,
        },
      });
      expect(result.status, result.stderr).toBe(0);
      expect(git(workspace, "rev-parse", "HEAD")).toBe(target);
      expect(readFileSync(path.join(workspace, "target.txt"), "utf8")).toBe("target\n");
    }
  },
  30_000,
);
