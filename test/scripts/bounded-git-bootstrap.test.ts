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

it.skipIf(process.platform === "win32")(
  "runs the pinned standalone Git owner without a checkout supervisor or installed packages",
  () => {
    const root = realpathSync(createTempDir("openclaw-posix-git-"));
    execFileSync("/bin/bash", ["test/scripts/fixtures/posix-git-owner.sh", root], {
      env: {
        HOME: root,
        PATH: process.env.PATH,
        TMPDIR: process.env.TMPDIR,
        FIXTURE_NODE: resolveTestNodeExecPath(),
        FIXTURE_GIT: resolveGitOutsideFixtures(),
      },
      encoding: "utf8",
      timeout: 30_000,
    });
  },
  35_000,
);

function stageLauncher(root: string) {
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
const { appendFileSync, fstatSync, statSync } = require("node:fs");
const ancestors = JSON.parse(process.env.OPENCLAW_PR_LIFETIME_ANCESTORS);
assert(ancestors.some(({fd, path}) => fd >= 10 && path === process.env.ANCESTOR));
assert.equal(process.env.OPENCLAW_PR_LIFETIME_FILE, process.env.PRIMARY);
const enclosing = JSON.parse(process.env.ENCLOSING_ANCESTORS || "[]").map(({path}) => path);
if (process.env.ENCLOSING_PRIMARY) enclosing.push(process.env.ENCLOSING_PRIMARY);
for (const name of enclosing) assert(ancestors.some(({path}) => path === name));
for (const {fd, path} of [{fd: 7, path: process.env.PRIMARY}, ...ancestors]) {
  const held = fstatSync(fd);
  const expected = statSync(path);
  assert.equal(held.dev, expected.dev);
  assert.equal(held.ino, expected.ino);
}
appendFileSync(process.env.PROBE_LOG, "held ");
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
      // The enclosing preload maps its leases above FD9 for our isolated HOME.
      // Add the synthetic pair inside that child through the same replacement contract.
      const enterFixture = `set -eu
unset NODE_OPTIONS
exec 7<"$ANCESTOR"
export OPENCLAW_PR_LIFETIME_FILE="$ANCESTOR"
exec "$NODE" --require "$PRELOAD" -e "$1"`;
      const installPrimary = `
const { spawnSync } = require("node:child_process");
const { openSync, closeSync } = require("node:fs");
const fd = openSync(process.env.PRIMARY, "r");
try {
  const stdio = ["inherit", "inherit", "inherit"];
  stdio[7] = fd;
  const result = spawnSync("/bin/bash", [process.env.STEP], {
    stdio, env: {...process.env, OPENCLAW_PR_LIFETIME_FILE: process.env.PRIMARY},
  });
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
} finally {
  closeSync(fd);
}`;
      const probeLog = path.join(root, `${implementation}.log`);
      const result = spawnSync("/bin/bash", ["-c", enterFixture, "fixture", installPrimary], {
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
          PRIMARY: primary,
          ANCESTOR: ancestor,
          ENCLOSING_PRIMARY: process.env.OPENCLAW_PR_LIFETIME_FILE,
          ENCLOSING_ANCESTORS: process.env.OPENCLAW_PR_LIFETIME_ANCESTORS,
          PRELOAD: path.join(root, "scripts/pr-lib/dependency-lifetime-inherit.cjs"),
          NODE: resolveTestNodeExecPath(),
          STEP: step,
          PROBE: probe,
          PROBE_LOG: probeLog,
          REAL_GIT: realGit,
          CHECKED_GIT: checkedGit,
          LAUNCHER: launcher,
        },
      });
      expect(result.status, result.stderr).toBe(0);
      expect(readFileSync(probeLog, "utf8")).toContain("held ");
      expect(git(workspace, "rev-parse", "HEAD")).toBe(target);
      expect(readFileSync(path.join(workspace, "target.txt"), "utf8")).toBe("target\n");
    }
  },
  30_000,
);
