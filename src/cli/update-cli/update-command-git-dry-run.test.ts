import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import { createUpdatePreflightFailure } from "../../infra/update-preflight-details.js";
import * as processExec from "../../process/exec.js";
import { createCommandResult } from "../../test-utils/npm-spec-install-test-helpers.js";
import { resolveTarget } from "../../update/target.js";
import * as databaseContexts from "./update-command-database-context.js";
import { inspectGitDryRunTargetSchemaVersions } from "./update-command-git.js";
import { preflightUpdateCommandSchemas } from "./update-command-schema.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function git(root: string, ...args: string[]): string {
  return execFileSync("git", ["-C", root, ...args], { encoding: "utf8" }).trim();
}

function commitFile(root: string, file: string, content: string) {
  fs.writeFileSync(path.join(root, file), content);
  git(root, "add", file);
  git(root, "commit", "-m", file);
}

function createGitFixture(base: string, options: { partial?: boolean } = {}) {
  const remote = path.join(base, "remote.git");
  const source = path.join(base, "source");
  const checkout = path.join(base, "checkout");
  fs.mkdirSync(source);
  git(base, "init", "--bare", "--initial-branch=main", remote);
  git(remote, "config", "uploadpack.allowFilter", "true");
  git(source, "init", "--initial-branch=main");
  git(source, "config", "user.name", "OpenClaw Test");
  git(source, "config", "user.email", "openclaw@example.com");
  commitFile(source, "package.json", JSON.stringify({ name: "openclaw", version: "2026.9.1" }));
  git(source, "remote", "add", "origin", remote);
  git(source, "push", "--set-upstream", "origin", "main");
  git(
    base,
    "clone",
    ...(options.partial ? ["--filter=blob:none", "--no-checkout", `file://${remote}`] : [remote]),
    checkout,
  );
  return { checkout, source };
}

async function inspectFailure(root: string): Promise<{ code: string; message: string }> {
  const result = await inspectGitDryRunTargetSchemaVersions({
    root,
    timeoutMs: 5000,
    channel: "dev",
  });
  expect(result.metadataUnreadable).toBeDefined();
  const failureCode = "failureCode" in result ? result.failureCode : "target-git-metadata";
  const code = failureCode ?? "target-git-metadata";
  return {
    code,
    message: createUpdatePreflightFailure(code, result.metadataUnreadable).message,
  };
}

it("previews and selects the published Git tag, even when main has advanced", async () => {
  const { checkout, source } = createGitFixture(tempDirs.make("update-git-pin-"));
  const tag = "v2026.9.1";
  const sha = git(source, "rev-parse", "HEAD");
  git(source, "tag", "-a", tag, "-m", "release");
  commitFile(
    source,
    "package.json",
    JSON.stringify({ version: "2026.9.2", engines: { node: ">=26" } }),
  );
  git(source, "push", "origin", "main", `refs/tags/${tag}`);
  git(checkout, "fetch", "--no-tags", "origin");
  const linked = path.join(path.dirname(checkout), "invoking");
  const localTag = git(checkout, "rev-parse", "origin/main");
  git(checkout, "tag", tag, localTag);
  git(checkout, "remote", "add", "alternate", checkout);
  git(checkout, "config", "extensions.worktreeConfig", "true");
  git(checkout, "worktree", "add", "--detach", linked);
  git(linked, "config", "--worktree", "branch.main.remote", "alternate");
  const target = { kind: "git", checkout: linked, tag, channel: "dev" } as const;
  await expect(
    inspectGitDryRunTargetSchemaVersions({
      root: linked,
      channel: "dev",
      releaseTag: tag,
      timeoutMs: 5000,
    }),
  ).resolves.toMatchObject({ nodeEngine: null });
  await expect(resolveTarget(target)).resolves.toMatchObject({ sha, version: "2026.9.1" });
  expect(git(checkout, "rev-parse", `refs/tags/${tag}`)).toBe(localTag);
  git(checkout, "tag", "-d", tag);
  await resolveTarget(target);
  expect(git(linked, "describe", "--tags", "--exact-match")).toBe(tag);
  git(source, "push", "origin", `:refs/tags/${tag}`);
  await expect(resolveTarget(target)).rejects.toThrow(tag);
});

it("distinguishes a stale cached ref from an unreachable remote during a dry-run", async () => {
  const { checkout, source } = createGitFixture(tempDirs.make("update-git-dry-run-"));
  const cachedBefore = git(checkout, "rev-parse", "origin/main");
  commitFile(source, "next.txt", "next\n");
  git(source, "push", "origin", "main");

  const stale = await inspectFailure(checkout);
  expect(stale.message).toContain("cached origin/main differs from current remote origin/main");
  expect(stale.message).toContain("dry-run leaves local refs and objects unchanged");
  expect(stale.message).toContain("openclaw update will fetch and validate the selected target");
  expect(stale.message).not.toContain("Check Git remote access");
  expect(git(checkout, "rev-parse", "origin/main")).toBe(cachedBefore);

  git(checkout, "remote", "set-url", "origin", path.join(checkout, "missing.git"));
  const unreachable = await inspectFailure(checkout);
  expect(unreachable.message).toContain("Check Git remote access");
  expect(unreachable.message).toContain("could not inspect current remote target origin/main");
  expect(unreachable.message).not.toContain("cached origin/main");
});

it("recovers an incomplete remote advertisement without changing cached refs", async () => {
  const { checkout } = createGitFixture(tempDirs.make("update-git-dry-run-retry-"));
  const refsBefore = git(checkout, "show-ref");
  const actualRun = processExec.runCommandWithTimeout;
  let attempts = 0;
  const failed = Promise.withResolvers<void>();
  vi.spyOn(processExec, "runCommandWithTimeout").mockImplementation((argv, options) => {
    if (argv.includes("ls-remote")) {
      attempts += 1;
      if (attempts === 1) {
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        failed.resolve();
        return Promise.resolve(
          createCommandResult({
            code: 128,
            stderr: "fatal: transfer closed with 187 bytes remaining to read",
          }),
        );
      }
      vi.useRealTimers();
    }
    return actualRun(argv, options);
  });
  const pending = inspectGitDryRunTargetSchemaVersions({
    root: checkout,
    timeoutMs: 5_000,
    channel: "dev",
  });
  await failed.promise;
  await vi.advanceTimersByTimeAsync(1_000);
  expect(await pending).not.toHaveProperty("metadataUnreadable");
  expect(attempts).toBe(2);
  expect(git(checkout, "show-ref")).toBe(refsBefore);
});

it("explains when a dry-run cannot hydrate a promised target manifest", async () => {
  const { checkout } = createGitFixture(tempDirs.make("update-git-dry-run-partial-"), {
    partial: true,
  });
  const targetBefore = git(checkout, "rev-parse", "origin/main");

  const missingManifest = await inspectFailure(checkout);
  expect(missingManifest.code).toBe("target-git-cache-stale");
  expect(missingManifest.message).toContain("not fully available in the local checkout");
  expect(git(checkout, "rev-parse", "origin/main")).toBe(targetBefore);
});

it.each(["incompatible", "compatible", "uncached"] as const)(
  "reports the %s Git target Node requirement without updating the checkout",
  async (scenario) => {
    const { checkout, source } = createGitFixture(tempDirs.make("git-node-preview-"));
    const engine = scenario === "compatible" ? ">=24.0.0" : ">=999.0.0";
    commitFile(
      source,
      "package.json",
      JSON.stringify({ name: "openclaw", engines: { node: engine } }),
    );
    git(source, "push", "origin", "main");
    if (scenario !== "uncached") {
      git(checkout, "fetch", "origin");
    }
    const refs = git(checkout, "show-ref");
    const manifest = fs.readFileSync(path.join(checkout, "package.json"), "utf8");
    vi.spyOn(databaseContexts, "inspectUpdateDatabaseContexts").mockResolvedValue({
      service: undefined,
      services: new Map(),
      managedEnv: undefined,
      contexts: [],
    });
    const preview = await preflightUpdateCommandSchemas({
      root: checkout,
      updateInstallKind: "git",
      switchToGit: false,
      shouldRestart: false,
      updateStepTimeoutMs: 5000,
      managedServiceRootRedirect: null,
      channel: "dev",
      opts: { dryRun: true, json: true },
      refuseUpdate: async () => {
        throw new Error("preview attempted mutation");
      },
    });
    expect(preview?.preflightNotes.join("\n")).toContain(
      scenario === "uncached" ? "Node compatibility was not checked" : engine,
    );
    if (scenario === "incompatible") {
      expect(preview?.preflightFailures).toContainEqual(
        expect.objectContaining({ reason: "preflight-node-runtime-incompatible" }),
      );
    }
    expect(git(checkout, "show-ref")).toBe(refs);
    expect(fs.readFileSync(path.join(checkout, "package.json"), "utf8")).toBe(manifest);
  },
);

it.each([
  ["restart enabled", true, null, "raw"],
  ["explicit dev", false, "dev", "raw"],
  ["local pin", false, null, "raw"],
  ["blank sha", true, null, "blank"],
] as const)("inspects --sha (%s)", async (name, shouldRestart, requestedChannel, mode) => {
  const { checkout, source } = createGitFixture(tempDirs.make("git-sha-preview-"));
  commitFile(source, "package.json", '{"name":"openclaw","engines":{"node":">=999.0.0"}}');
  const pinned = git(source, "rev-parse", "HEAD");
  const sha = mode === "blank" ? "   " : pinned;
  commitFile(source, "package.json", '{"name":"openclaw","engines":{"node":">=24.0.0"}}');
  git(source, "push", "origin", "main");
  git(checkout, "fetch", "origin");
  vi.spyOn(databaseContexts, "inspectUpdateDatabaseContexts").mockResolvedValue({
    service: undefined,
    services: new Map(),
    managedEnv: undefined,
    contexts: [],
  });
  const preview = await preflightUpdateCommandSchemas({
    root: checkout,
    updateInstallKind: "git",
    switchToGit: false,
    shouldRestart,
    updateStepTimeoutMs: 5000,
    managedServiceRootRedirect: null,
    requestedChannel,
    channel: "dev",
    opts: {
      dryRun: true,
      json: true,
      sha,
      ...(requestedChannel ? { channel: requestedChannel } : {}),
    },
    refuseUpdate: () => Promise.reject(new Error("preview attempted mutation")),
  });
  const blank = mode === "blank";
  expect(preview?.gitPin).toBe(name === "explicit dev" || blank ? undefined : pinned);
  expect(preview?.preflightNotes.join("\n")).toContain(
    blank ? "Git target metadata is unavailable" : ">=999.0.0",
  );
  expect(preview?.preflightFailures.map((f) => f.reason)).toContain(
    blank ? "target-metadata-preflight" : "preflight-node-runtime-incompatible",
  );
});
