import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import * as processExec from "../process/exec.js";
import { createDeferredCore } from "../shared/deferred.js";
import { withEnvAsync } from "../test-utils/env.js";
import { packageReleaseLinkTarget } from "./package-release-slot.js";
import {
  createPackageReleasePrefixFixture,
  createResidentPackageReleasePrefixFixture,
} from "./package-release-slot.test-support.js";
import {
  checkUpdateStatus as checkStatus,
  resolveUpdateInstallIdentity as resolveIdentity,
  resolveUpdateInstallKind as resolveKind,
} from "./update-check.js";

const directories = useAutoCleanupTempDirTracker(afterEach);
const makeRoot = () => directories.make("openclaw-update-install-");

async function git(...args: string[]) {
  const result = await processExec.runCommandWithTimeout(["git", ...args], {
    timeoutMs: 5000,
  });
  expect(result.code, result.stderr).toBe(0);
  return result;
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

it.each([
  { scope: "kind", timeoutMs: undefined, discoveryMs: 5_000 },
  { scope: "identity", timeoutMs: 45_000, discoveryMs: 40_000 },
  { scope: "status", timeoutMs: 25_000, discoveryMs: 24_000 },
  { scope: "kind", timeoutMs: 50, discoveryMs: 100 },
])(
  "keeps Git ownership for slow $scope discovery ($timeoutMs ms)",
  async ({ scope, timeoutMs, discoveryMs }) => {
    const root = makeRoot();
    await git("init", root);
    const runCommand = processExec.runCommandWithTimeout;
    const observed = await git("-C", root, "rev-parse", "--show-toplevel");
    const probeStarted = createDeferredCore();
    vi.spyOn(processExec, "runCommandWithTimeout").mockImplementation(async (argv, options) => {
      if (!argv.includes("--show-toplevel")) {
        return await runCommand(argv, options);
      }
      const allowance = typeof options === "number" ? options : options.timeoutMs;
      if (allowance === undefined) {
        throw new Error("Git discovery requires a finite allowance");
      }
      await new Promise<void>((resolve) => {
        setTimeout(resolve, Math.min(discoveryMs, allowance));
        probeStarted.resolve();
      });
      return allowance < discoveryMs
        ? {
            ...observed,
            code: null,
            stdout: "",
            signal: "SIGTERM",
            killed: true,
            termination: "timeout",
          }
        : observed;
    });
    vi.useFakeTimers();
    const options = { timeoutMs };
    const pending =
      scope === "kind"
        ? resolveKind(root, options)
        : (scope === "identity"
            ? resolveIdentity({ root, ...options })
            : checkStatus({ root, ...options, includeRegistry: false })
          ).then(({ installKind }) => installKind);
    const outcome =
      timeoutMs !== undefined && timeoutMs < discoveryMs
        ? expect(pending).rejects.toThrow("Git did not finish within its 0.05s budget")
        : expect(pending).resolves.toBe("git");
    await probeStarted.promise;
    await vi.advanceTimersByTimeAsync(discoveryMs);
    await outcome;
  },
);

it("classifies checkout roots, aliases and nested packages", async () => {
  const base = makeRoot();
  const root = path.join(base, "repo");
  const alias = path.join(base, "alias");
  const nested = path.join(root, "node_modules", "openclaw");
  await git("init", "--separate-git-dir", path.join(base, "git-dir"), root);
  await fs.symlink(root, alias, process.platform === "win32" ? "junction" : "dir");
  await fs.mkdir(nested, { recursive: true });
  await fs.writeFile(path.join(nested, "package.json"), '{"name":"openclaw"}');
  await expect(resolveKind(root)).resolves.toBe("git");
  await expect(resolveKind(alias)).resolves.toBe("git");
  const command = vi.spyOn(processExec, "runCommandWithTimeout");
  await expect(resolveKind(nested)).resolves.toBe("package");
  expect(command).not.toHaveBeenCalled();
});

it("does not treat an invalid Git marker as a checkout", async () => {
  const root = makeRoot();
  await fs.writeFile(path.join(root, "package.json"), '{"name":"openclaw"}');
  await fs.writeFile(path.join(root, ".git"), "not a Git directory pointer\n");
  await expect(resolveKind(root)).resolves.toBe("package");
});

it("honors GIT_DIR and GIT_WORK_TREE without a marker", async () => {
  const base = makeRoot();
  const root = path.join(base, "repo");
  const gitDir = path.join(base, "git-dir");
  await fs.mkdir(root);
  await git("init", "--bare", gitDir);

  await withEnvAsync({ GIT_DIR: gitDir, GIT_WORK_TREE: root }, async () => {
    await expect(resolveKind(root)).resolves.toBe("git");
  });
});

it.skipIf(process.platform === "win32")(
  "prefers sealed npm release metadata over Git ownership",
  async () => {
    const base = makeRoot();
    const state = path.join(base, "state");
    await fs.mkdir(state, { recursive: true });
    await git("init", state);
    const fixture = createPackageReleasePrefixFixture(path.join(state, "git-install"));
    const release = fixture.addRelease("r1", "2026.12.2");
    fixture.linkTo("r1");

    await withEnvAsync({ GIT_DIR: path.join(state, ".git") }, async () => {
      await expect(resolveKind(release)).resolves.toBe("package");
      await expect(resolveKind(fixture.slot)).resolves.toBe("package");
    });

    const marked = fixture.addRelease("r2", "2026.12.3");
    await fs.writeFile(path.join(marked, ".git"), "gitdir: /elsewhere\n");
    fixture.linkTo("r2");
    await expect(resolveKind(marked)).resolves.toBe("package");
  },
);

it("prefers a resident npm release over the state repository", async () => {
  const base = makeRoot();
  const state = path.join(base, "state");
  await fs.mkdir(state, { recursive: true });
  await git("init", state);
  const fixture = createResidentPackageReleasePrefixFixture(path.join(state, "git-install"));
  const release = fixture.addRelease("r1", "2026.12.2");
  fixture.linkTo("r1");

  await withEnvAsync({ GIT_DIR: path.join(state, ".git") }, async () => {
    await expect(resolveKind(release)).resolves.toBe("package");
    await expect(resolveKind(fixture.slot)).resolves.toBe("package");
  });
});

it("keeps a Git release worktree classified as Git", async () => {
  const base = makeRoot();
  const state = path.join(base, "state");
  await git("init", state);
  await git("-C", state, "config", "user.email", "fixture@example.invalid");
  await git("-C", state, "config", "user.name", "Fixture");
  await fs.writeFile(
    path.join(state, "package.json"),
    JSON.stringify({ name: "openclaw", version: "2026.12.2" }),
  );
  await git("-C", state, "add", ".");
  await git("-C", state, "commit", "-m", "fixture");
  const prefix = path.join(state, "git-install");
  const release = path.join(prefix, "releases", "r1", "openclaw");
  await fs.mkdir(path.dirname(release), { recursive: true });
  const slot = path.join(prefix, "openclaw");
  await git("-C", state, "worktree", "add", "--detach", release, "HEAD");
  // A junction needs no symlink privilege on Windows; POSIX ignores the type.
  fs.symlink(packageReleaseLinkTarget(slot, release), slot, "junction");

  await expect(resolveKind(release)).resolves.toBe("git");
  await expect(resolveKind(path.join(prefix, "openclaw"))).resolves.toBe("git");
});

it("leaves unavailable and undiscovered roots unclassified", async () => {
  const base = makeRoot();
  await expect(resolveKind(path.join(base, "missing"))).resolves.toBe("unknown");
  await expect(resolveKind(null)).resolves.toBe("unknown");
});
