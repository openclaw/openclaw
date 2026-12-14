import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import { readConfigFileSnapshot } from "../../config/config.js";
import * as databaseEngine from "../../infra/database-engine/context.js";
import { resolveGitReleaseCheckout } from "../../infra/update-git-metadata.js";
import { UpdatePreMutationError } from "../../infra/update-pre-mutation-error.js";
import { createUpdatePreflightFailure } from "../../infra/update-preflight-details.js";
import * as updateRuns from "../../infra/update-run-ledger.js";
import { createUpdateRunRecordFixture } from "../../infra/update-run-record.test-support.js";
import { createGitStepFactory } from "../../infra/update-runner-git-commands.js";
import * as nodePreflight from "../../infra/update-runner-git-node-preflight.js";
import {
  readGitReleaseSource,
  readRemoteTagRevisions,
} from "../../infra/update-runner-git-target.js";
import {
  CommandProcessCleanupError,
  recordCommandProcessFailure,
  readCommandProcessFailure,
} from "../../process/exec-result.js";
import * as processExec from "../../process/exec.js";
import { defaultRuntime } from "../../runtime.js";
import { createCommandResult } from "../../test-utils/npm-spec-install-test-helpers.js";
import { resolvePrefix, switchLink } from "../../update/store.js";
import { resolveTarget } from "../../update/target.js";
import { VERSION } from "../../version.js";
import * as schemaPreflight from "./schema-preflight.js";
import * as databaseContexts from "./update-command-database-context.js";
import { inspectGitDryRunTargetSchemaVersions } from "./update-command-git.js";
import { preflightUpdateCommandSchemas, previewUpdateCommand } from "./update-command-schema.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

it.each([
  `invalid\trefs/tags/v2026.9.1`,
  `${"a".repeat(40)}\trefs/heads/v2026.9.1`,
  `${"a".repeat(40)}\trefs/tags/`,
  `${"a".repeat(40)}\trefs/tags/v2026.9.1\textra`,
])("rejects malformed release advertisements (%s)", (record) => {
  expect(readRemoteTagRevisions(record)).toBeNull();
});

it.each([
  { stdout: "" },
  { stdout: "relative/.git" },
  { stdout: path.resolve("checkout/.git"), code: 128 },
  { stdout: path.resolve("checkout/.git"), killed: true },
  { stdout: path.resolve("checkout/.git"), signal: "SIGTERM" as const },
  { stdout: path.resolve("checkout/.git"), termination: "timeout" as const },
  { stdout: path.resolve("checkout/.git"), outputLimitExceeded: true },
  { stdout: path.resolve("checkout/.git"), stdoutTruncatedBytes: 1 },
  { stdout: path.resolve("checkout/.git"), stderrTruncatedBytes: 1 },
])("refuses an incomplete common-directory observation (%j)", async (result) => {
  await expect(
    resolveGitReleaseCheckout("/release", "/fallback", 1000, async () =>
      createCommandResult(result),
    ),
  ).rejects.toMatchObject({ reason: "git-target-lookup-failed" });
});

it("preserves resolved native signals from the default common-checkout runner", async () => {
  const command = vi
    .spyOn(processExec, "runCommandWithTimeout")
    .mockResolvedValueOnce(
      createCommandResult({ code: null, termination: "signal", signal: "SIGTERM" }),
    );
  const failure = await resolveGitReleaseCheckout("/release", "/fallback", 1000).then(
    () => undefined,
    (error: unknown) => error,
  );
  expect(command).toHaveBeenCalledOnce();
  expect(readCommandProcessFailure(failure)).toMatchObject({ termination: "signal", code: null });
});

it("normalizes an ordinary rejected common-checkout command with its cause", async () => {
  const cause = Object.assign(new Error("Git could not start"), { code: "ENOENT" });
  await expect(
    resolveGitReleaseCheckout("/release", "/fallback", 1000, async () => {
      throw cause;
    }),
  ).rejects.toMatchObject({ reason: "git-target-lookup-failed", cause });
});

it.each(["typed", "cleanup", "abort", "signal"] as const)(
  "preserves %s failure identity from common-checkout inspection",
  async (kind) => {
    const failure =
      kind === "typed"
        ? new UpdatePreMutationError("fixture", "unchanged")
        : kind === "cleanup"
          ? new CommandProcessCleanupError()
          : kind === "abort"
            ? new DOMException("cancelled", "AbortError")
            : recordCommandProcessFailure(new Error("cancelled"), {
                code: null,
                termination: "signal",
                cleanup: "normal",
              });
    await expect(
      resolveGitReleaseCheckout("/release", "/fallback", 1000, async () => {
        throw failure;
      }),
    ).rejects.toBe(failure);
  },
);

it.each([true, false])(
  "resolves a complete common-directory observation (standard=%s)",
  async (standard) => {
    const common = path.resolve(standard ? "checkout/.git" : "bare.git");
    await expect(
      resolveGitReleaseCheckout("/release", "/fallback", 1000, async (argv) =>
        createCommandResult({
          stdout: argv.includes("--show-prefix") ? `${common}\nfalse\ntrue\n\n` : `${common}\n`,
        }),
      ),
    ).resolves.toBe(standard ? path.dirname(common) : "/fallback");
  },
);

it.each([
  { bare: "true", inside: "false", prefix: "", expected: "/admitted" },
  { bare: "false", inside: "true", prefix: "nested/", expected: "/admitted" },
])(
  "retains admitted fallback for non-root worktree facts %j",
  async ({ bare, inside, prefix, expected }) => {
    const common = path.resolve("checkout/.git");
    expect(
      await resolveGitReleaseCheckout("/serving", "/admitted", 1000, async (argv) =>
        createCommandResult({
          stdout: argv.includes("--show-prefix")
            ? `${common}\n${bare}\n${inside}\n${prefix}\n`
            : `${common}\n`,
        }),
      ),
    ).toBe(expected);
  },
);

it.each([
  { code: 1 },
  { stdout: "malformed\n" },
  { stdoutTruncatedBytes: 1 },
  { outputLimitExceeded: true },
])("refuses incomplete parent worktree proof %j", async (failure) => {
  const common = path.resolve("checkout/.git");
  await expect(
    resolveGitReleaseCheckout("/serving", "/admitted", 1000, async (argv) =>
      createCommandResult(
        argv.includes("--show-prefix")
          ? { stdout: `${common}\nfalse\ntrue\n\n`, ...failure }
          : { stdout: `${common}\n` },
      ),
    ),
  ).rejects.toMatchObject({ reason: "git-target-lookup-failed" });
});

it("does not choose another release authority after common-directory inspection fails", async () => {
  const runCommand = vi.fn(async (_argv: string[]) =>
    createCommandResult({ code: 128, stderr: "unreadable gitdir" }),
  );
  const step = createGitStepFactory("/release", (name, argv, cwd) => ({
    name,
    argv,
    cwd,
    timeoutMs: 1000,
    runCommand,
    stepIndex: 0,
    totalSteps: 1,
    results: [],
  }));
  await expect(
    readGitReleaseSource({ root: "/release", channel: "stable", step }),
  ).rejects.toMatchObject({
    reason: "git-target-lookup-failed",
  });
  expect(runCommand).toHaveBeenCalledTimes(1);
  expect(runCommand.mock.calls[0]?.[0]).toContain("--git-common-dir");
});

function git(root: string, ...args: string[]): string {
  return execFileSync("git", ["-C", root, ...args], { encoding: "utf8" }).trim();
}

function commitFile(root: string, file: string, content: string) {
  fs.writeFileSync(path.join(root, file), content);
  git(root, "add", file);
  git(root, "commit", "-m", file);
}

function createGitFixture(
  base: string,
  options: { partial?: boolean; objectFormat?: "sha1" | "sha256" } = {},
) {
  const remote = path.join(base, "remote.git");
  const source = path.join(base, "source");
  const checkout = path.join(base, "checkout");
  fs.mkdirSync(source);
  git(
    base,
    "init",
    "--bare",
    "--initial-branch=main",
    `--object-format=${options.objectFormat ?? "sha1"}`,
    remote,
  );
  git(remote, "config", "uploadpack.allowFilter", "true");
  git(source, "init", "--initial-branch=main", `--object-format=${options.objectFormat ?? "sha1"}`);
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

it.each(["tag", "stable", "beta"] as const)(
  "previews the common checkout release for %s despite a linked-worktree remote override",
  async (mode) => {
    const { checkout, source } = createGitFixture(tempDirs.make("update-git-pin-"));
    const tag = "v2026.9.1";
    const sha = git(source, "rev-parse", "HEAD");
    git(source, "tag", "-a", tag, "-m", "release");
    const unrelated = `archive/refs/tags/${tag}`;
    git(source, "tag", "-a", unrelated, "-m", "archived release");
    commitFile(
      source,
      "package.json",
      JSON.stringify({ version: "2026.9.2", engines: { node: ">=26" } }),
    );
    git(source, "push", "origin", "main", `refs/tags/${tag}`, `refs/tags/${unrelated}`);
    expect(git(source, "ls-remote", "--tags", "origin", `refs/tags/${tag}`)).toContain(
      `\trefs/tags/${unrelated}`,
    );
    git(checkout, "fetch", "--no-tags", "origin");
    const linked = path.join(path.dirname(checkout), "invoking");
    const localTag = git(checkout, "rev-parse", "origin/main");
    git(checkout, "tag", tag, localTag);
    git(checkout, "remote", "add", "alternate", checkout);
    git(checkout, "config", "extensions.worktreeConfig", "true");
    git(checkout, "worktree", "add", "--detach", linked);
    git(linked, "config", "--worktree", "branch.main.remote", "alternate");
    const target =
      mode === "tag"
        ? ({ kind: "git", checkout: linked, tag, channel: "dev" } as const)
        : ({ kind: "git", checkout, channel: mode } as const);
    const refs = git(checkout, "show-ref");
    await expect(
      inspectGitDryRunTargetSchemaVersions({
        root: linked,
        ...(mode === "tag"
          ? {
              channel: "dev" as const,
              releaseTag: tag,
              devTarget: { mode: "detached" as const, ref: localTag },
            }
          : { channel: mode }),
        timeoutMs: 5000,
      }),
    ).resolves.toMatchObject({ nodeEngine: null });
    expect(git(checkout, "show-ref")).toBe(refs);
    expect(git(checkout, "rev-parse", `refs/tags/${tag}`)).toBe(localTag);
    await expect(resolveTarget(target)).resolves.toMatchObject({ sha, version: "2026.9.1" });
    if (mode === "tag") {
      expect(git(checkout, "rev-parse", `refs/tags/${tag}`)).toBe(localTag);
      git(checkout, "tag", "-d", tag);
      await resolveTarget(target);
      expect(git(linked, "describe", "--tags", "--exact-match")).toBe(tag);
      git(source, "push", "origin", `:refs/tags/${tag}`);
      await expect(resolveTarget(target)).rejects.toThrow(tag);
    }
  },
);

it.each(
  (["stable", "beta"] as const).flatMap((channel) =>
    (["absent", "divergent"] as const).map((localTag) => ({ channel, localTag })),
  ),
)(
  "previews cached $channel commit with $localTag local release tag without fetching",
  async ({ channel, localTag }) => {
    const { checkout, source } = createGitFixture(tempDirs.make("cached-release-preview-"));
    const sha = git(source, "rev-parse", "HEAD");
    const version = JSON.parse(fs.readFileSync(path.join(source, "package.json"), "utf8")).version;
    git(source, "tag", "-a", "v2026.9.1", "-m", "remote release");
    git(source, "push", "origin", "refs/tags/v2026.9.1");
    if (localTag === "divergent") {
      git(checkout, "config", "user.name", "OpenClaw Test");
      git(checkout, "config", "user.email", "test@openclaw.invalid");
      commitFile(checkout, "other.txt", "local commit");
      git(checkout, "tag", "v2026.9.1");
    }
    const refs = git(checkout, "show-ref");
    const actual = processExec.runCommandWithTimeout;
    const commands = vi
      .spyOn(processExec, "runCommandWithTimeout")
      .mockImplementation((argv, options) => {
        expect(argv).not.toContain("fetch");
        return actual(argv, options);
      });
    await expect(
      inspectGitDryRunTargetSchemaVersions({ root: checkout, channel, timeoutMs: 5000 }),
    ).resolves.toMatchObject({ sha, version });
    expect(commands).toHaveBeenCalled();
    expect(git(checkout, "show-ref")).toBe(refs);
  },
);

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

it.each(["stable", "beta"] as const)(
  "previews the %s release from the updater's selected remote",
  async (channel) => {
    const base = tempDirs.make("git-release-preview-");
    const { checkout, source } = createGitFixture(base);
    for (const [tag, engine] of [
      ["v2026.9.2", ">=24.0.0"],
      ["v2026.9.3-beta.1", ">=26.0.0"],
    ] as const) {
      commitFile(source, "package.json", JSON.stringify({ engines: { node: engine } }));
      git(source, "tag", "-a", tag, "-m", "release");
    }
    git(source, "push", "origin", "main", "--tags");
    git(checkout, "fetch", "origin", "--tags");
    git(checkout, "remote", "rename", "origin", "upstream");
    const unrelated = path.join(base, "unrelated.git");
    git(base, "init", "--bare", "--initial-branch=main", unrelated);
    commitFile(source, "package.json", '{"engines":{"node":">=999.0.0"}}');
    git(source, "tag", "v2099.1.1");
    git(source, "push", unrelated, "HEAD:refs/heads/main", "refs/tags/v2099.1.1");
    git(checkout, "remote", "add", "origin", unrelated);
    git(checkout, "fetch", "origin");
    const refs = git(checkout, "show-ref");
    const head = git(checkout, "rev-parse", "HEAD");
    const config = fs.readFileSync(path.join(checkout, ".git", "config"), "utf8");

    expect(
      await inspectGitDryRunTargetSchemaVersions({ root: checkout, channel, timeoutMs: 5000 }),
    ).toMatchObject({ nodeEngine: channel === "stable" ? ">=24.0.0" : ">=26.0.0" });
    expect(git(checkout, "show-ref")).toBe(refs);
    expect(git(checkout, "rev-parse", "HEAD")).toBe(head);
    expect(fs.readFileSync(path.join(checkout, ".git", "config"), "utf8")).toBe(config);
  },
);

it.each(["incompatible", "compatible", "uncached"] as const)(
  "reports the %s Git target Node requirement without updating the checkout",
  async (scenario) => {
    const { checkout, source } = createGitFixture(tempDirs.make("git-node-preview-"));
    vi.stubEnv("OPENCLAW_STATE_DIR", path.join(path.dirname(checkout), "state"));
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
  { channel: "stable", target: "implicit", tracked: true, selected: true },
  ...(["stable", "beta"] as const).flatMap((channel) =>
    (["implicit", "sha", "release-tag"] as const).flatMap((target) =>
      [true, false].map((restart) => ({
        channel,
        target,
        tracked: true,
        selected: true,
        sameCommit: true,
        pending: true,
        restart,
        risk: target !== "implicit",
      })),
    ),
  ),
  {
    channel: "stable",
    target: "implicit",
    tracked: true,
    selected: true,
    sameCommit: true,
    risk: false,
  },
  {
    channel: "beta",
    target: "implicit",
    tracked: true,
    selected: true,
    sameCommit: true,
    risk: false,
  },
  {
    channel: "stable",
    target: "implicit",
    tracked: true,
    selected: true,
    sameCommit: true,
    unknownBuild: true,
    risk: true,
  },
  { channel: "stable", target: "implicit", tracked: true, selected: true, objectFormat: "sha256" },
  { channel: "beta", target: "implicit", tracked: true, selected: true },
  {
    channel: "stable",
    target: "implicit",
    tracked: true,
    selected: true,
    unknownCurrent: true,
    risk: true,
  },
  {
    channel: "stable",
    target: "implicit",
    tracked: true,
    selected: true,
    olderCurrent: true,
    risk: true,
  },
  { channel: "beta", target: "implicit", tracked: true, selected: true, legacy: true },
  { channel: "stable", target: "release-tag", tracked: true, selected: true },
  {
    channel: "stable",
    target: "release-tag",
    tracked: true,
    selected: true,
    sameCommit: true,
    risk: true,
  },
  { channel: "stable", target: "sha", tracked: true, selected: true },
  { channel: "stable", target: "sha", tracked: false, selected: true },
  {
    channel: "stable",
    target: "sha",
    tracked: true,
    selected: true,
    version: "2026.9.3",
    risk: false,
  },
  {
    channel: "stable",
    target: "sha",
    tracked: true,
    selected: true,
    version: "2026.9.4",
    risk: false,
  },
  { channel: "stable", target: "sha", tracked: true, selected: true, version: null, risk: null },
  {
    channel: "stable",
    target: "sha",
    tracked: true,
    selected: true,
    version: "2026.9.2",
    unknownCurrent: true,
    risk: null,
  },
  { channel: "stable", target: "tag-sha", tracked: false, selected: true },
  {
    channel: "stable",
    target: "tag-sha",
    tracked: false,
    selected: true,
    metadataFailure: "unparseable",
    risk: null,
  },
  {
    channel: "stable",
    target: "tag-sha",
    tracked: false,
    selected: true,
    metadataFailure: "missing",
    risk: null,
  },
  { channel: "dev", target: "implicit", tracked: true, selected: true },
  { channel: "stable", target: "implicit", tracked: true, selected: false },
] as const)(
  "previews $channel/$target (tracked=$tracked, selected=$selected) against the serving release",
  async (scenario) => {
    const { channel, target: intent, tracked, selected } = scenario;
    const base = tempDirs.make("git-selected-preview-");
    const sha256 = "objectFormat" in scenario;
    const { checkout, source } = createGitFixture(base, {
      objectFormat: sha256 ? "sha256" : "sha1",
    });
    const legacy = "legacy" in scenario;
    const metadataFailure = "metadataFailure" in scenario ? scenario.metadataFailure : undefined;
    const releasedVersion =
      "version" in scenario ? scenario.version : legacy ? "2026.9.1-2" : "2026.9.1";
    const currentVersion = legacy ? "2026.9.1.beta.1" : "2026.9.3";
    const observedCurrentVersion =
      "unknownCurrent" in scenario
        ? null
        : "olderCurrent" in scenario
          ? "2026.8.1"
          : selected
            ? currentVersion
            : VERSION;
    if (legacy || "version" in scenario) {
      commitFile(
        source,
        "package.json",
        JSON.stringify({ name: "openclaw", version: releasedVersion }),
      );
    }
    if (metadataFailure === "unparseable") {
      commitFile(source, "package.json", "{");
    } else if (metadataFailure === "missing") {
      git(source, "rm", "package.json");
      git(source, "commit", "-m", "remove target manifest");
    }
    const releasedSha = git(source, "rev-parse", "HEAD");
    git(source, "tag", "-a", `v${releasedVersion ?? "2026.9.1"}`, "-m", "release");
    const tagSha = git(source, "rev-parse", `v${releasedVersion ?? "2026.9.1"}`);
    if (releasedVersion !== currentVersion) {
      commitFile(
        source,
        "package.json",
        JSON.stringify({ name: "openclaw", version: currentVersion }),
      );
    }
    const servingSha = git(source, "rev-parse", "HEAD");
    git(source, "push", "origin", "main", "--tags");
    git(checkout, "fetch", "origin", "--tags");
    if (channel === "dev") {
      git(checkout, "config", "user.name", "OpenClaw Test");
      git(checkout, "config", "user.email", "test@openclaw.invalid");
      git(checkout, "merge", "--ff-only", "origin/main");
      commitFile(checkout, "package.json", '{"name":"openclaw","version":"2026.9.4"}');
    }
    if (!tracked) {
      git(checkout, "remote", "remove", "origin");
    }
    vi.stubEnv("OPENCLAW_STATE_DIR", path.join(base, "state"));
    vi.stubEnv("OPENCLAW_CONFIG_PATH", path.join(base, "state", "openclaw.json"));
    const prefix = resolvePrefix();
    fs.mkdirSync(prefix, { recursive: true });
    if (selected) {
      const serving = path.join(prefix, "releases", "selected", "openclaw");
      fs.mkdirSync(path.dirname(serving), { recursive: true });
      git(checkout, "worktree", "add", "--detach", serving, servingSha);
      await switchLink(path.relative(prefix, serving));
    }
    const refs = git(checkout, "show-ref");
    const head = git(checkout, "rev-parse", "HEAD");
    const config = fs.readFileSync(path.join(checkout, ".git", "config"), "utf8");
    const stateEntries = fs.readdirSync(prefix);
    const historicalRun = createUpdateRunRecordFixture("historical-run", {
      phase: "finished",
      status: "succeeded",
      before: { version: "2026.8.1" },
    });
    vi.spyOn(databaseEngine, "getScopedDatabaseEngineSelection").mockReturnValue({
      effectiveEngines: {
        state: "sqlite",
        agent: "sqlite",
        workboard: "sqlite",
        logbook: "sqlite",
        "team-reports": "sqlite",
        quarantine: "sqlite",
        "managed-update": "sqlite",
        "package-activation": "sqlite",
      },
    });
    vi.spyOn(updateRuns, "getUpdateRun").mockReturnValue(historicalRun);
    vi.spyOn(databaseContexts, "inspectUpdateDatabaseContexts").mockResolvedValue({
      service: undefined,
      services: new Map(),
      managedEnv: undefined,
      contexts: [],
    });
    const output = vi.spyOn(defaultRuntime, "writeJson").mockImplementation(() => undefined);
    const refuseUpdate = vi.fn();
    const opts = {
      dryRun: true,
      json: true,
      ...(intent === "sha" || intent === "tag-sha"
        ? { sha: intent === "tag-sha" ? tagSha : releasedSha }
        : {}),
      ...(intent === "release-tag" ? { tag: `v${releasedVersion ?? "2026.9.1"}` } : {}),
    };
    const target: Parameters<typeof previewUpdateCommand>[0]["target"] = {
      root: checkout,
      mode: "git",
      updateInstallKind: "git",
      refuseUpdate,
      configSnapshot: await readConfigFileSnapshot(),
      configReadFailure: undefined,
      legacyConfigPlan: undefined,
      storedChannel: channel,
      requestedChannel: null,
      channel,
      explicitTag: opts.tag ?? null,
      switchToGit: false,
      switchToPackage: false,
      tag: "latest",
      currentVersion: "2026.9.1",
      targetVersion: null,
      downgradeRisk: false,
      fallbackToLatest: false,
      packageInstallSpec: null,
      packageInstallEnv: undefined,
      packageInstallTarget: undefined,
      packageAlreadyCurrent: false,
      packageTargetSchemaVersions: undefined,
      packageRuntimeTarget: undefined,
      managedServiceRootRedirect: null,
      managedServiceRoot: undefined,
      managedServiceNodeRunner: undefined,
      packageUpdateNodeRunner: undefined,
      devTarget: undefined,
      gitUpdateInstallation: { root: checkout, version: observedCurrentVersion },
      ...(selected ? { selectedGitVersion: currentVersion } : {}),
      ...("sameCommit" in scenario
        ? { servingGitSha: "unknownBuild" in scenario ? null : releasedSha }
        : {}),
      ...("pending" in scenario ? { pendingGitTrial: true as const } : {}),
    };
    const preflight = await preflightUpdateCommandSchemas({
      ...target,
      shouldRestart: false,
      updateStepTimeoutMs: 5_000,
      opts,
    });
    expect(preflight?.gitTarget).toMatchObject({
      version: metadataFailure
        ? undefined
        : channel === "dev"
          ? currentVersion
          : (releasedVersion ?? undefined),
      sha: channel === "dev" ? servingSha : releasedSha,
    });
    const preview: Parameters<typeof previewUpdateCommand>[0] = {
      target,
      prepared: {
        shouldRestart:
          "restart" in scenario
            ? scenario.restart
            : "sameCommit" in scenario && !("unknownBuild" in scenario),
        installKind: "git",
        discoveredRoot: checkout,
        requestedChannel: null,
        controlPlaneUpdateSentinelMeta: null,
      },
      opts,
      preflight,
      runId: historicalRun.runId,
      updateStepTimeoutMs: 5_000,
    };
    await previewUpdateCommand(preview);
    const alreadyCurrent = "sameCommit" in scenario && !("unknownBuild" in scenario);
    const refused = !alreadyCurrent && !legacy && channel !== "dev" && !opts.sha && !opts.tag;
    expect(output).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        currentVersion: observedCurrentVersion,
        targetVersion: metadataFailure || channel === "dev" ? null : releasedVersion,
        ...(opts.sha ? { targetSha: releasedSha } : {}),
        downgradeRisk:
          "risk" in scenario ? scenario.risk : legacy ? false : channel === "dev" ? null : true,
        run: historicalRun,
        ...(refused
          ? {
              actions: [
                expect.stringContaining(
                  sha256 ? "SHA-1 checkout" : `openclaw update --sha ${releasedSha}`,
                ),
              ],
              failures: [
                expect.objectContaining({
                  reason: "downgrade-confirmation-required",
                  message: expect.stringContaining(
                    sha256 ? "SHA-1 checkout" : `openclaw update --sha ${releasedSha}`,
                  ),
                }),
              ],
            }
          : {}),
      }),
    );
    if (alreadyCurrent) {
      expect(output.mock.calls[0]?.[0]).toMatchObject({
        downgradeRisk: intent !== "implicit",
        actions: expect.arrayContaining([
          expect.stringContaining("is already current"),
          "Run plugin update sync on the serving release",
          "restart" in scenario && !scenario.restart
            ? "Skip restart (because --no-restart is set)"
            : "pending" in scenario
              ? expect.stringContaining("Defer any plugin restart to preserve the pending release")
              : "Restart the running Gateway only if plugins change",
        ]),
      });
    }
    if ("pending" in scenario) {
      const log = vi.spyOn(defaultRuntime, "log").mockImplementation(() => undefined);
      await previewUpdateCommand({ ...preview, opts: { ...opts, json: false } });
      const text = log.mock.calls.flat().join("\n");
      expect(text).toContain(scenario.restart ? "Defer any plugin restart" : "Skip restart");
      expect(text).not.toContain("Restart the running Gateway only if plugins change");
      if (intent === "release-tag") {
        expect(text).toContain("Downgrade confirmation would be required in a real run");
      }
    }
    if (metadataFailure) {
      expect(output.mock.calls[0]?.[0]).toMatchObject({
        targetVersionReason: "The selected Git commit has no readable package version.",
        failures: [expect.objectContaining({ reason: "target-metadata-preflight" })],
      });
    } else if (!refused) {
      expect(output.mock.calls[0]?.[0]).not.toHaveProperty("failures");
    }
    if (sha256) {
      const log = vi.spyOn(defaultRuntime, "log").mockImplementation(() => undefined);
      await previewUpdateCommand({ ...preview, opts: { ...opts, json: false } });
      const printed = log.mock.calls.map(([line]) => line).join("\n");
      expect(printed).toContain("SHA-1 checkout");
      expect(printed).not.toContain(`--sha ${releasedSha}`);
      expect(printed).not.toContain("explicit Git commit would be required");
    }
    if (opts.sha || channel === "dev") {
      const log = vi.spyOn(defaultRuntime, "log").mockImplementation(() => undefined);
      await previewUpdateCommand({ ...preview, opts: { ...opts, json: false } });
      const printed = log.mock.calls.map(([line]) => line).join("\n");
      expect(printed).not.toMatch(/confirmation|would be required/iu);
      if (opts.sha) {
        expect(printed).toContain(`Target commit: ${releasedSha}`);
        const action = alreadyCurrent
          ? `Core Git commit ${releasedSha} is already current; check for plugin updates on the serving release`
          : `Use Git commit ${releasedSha}; build and run doctor only if a new core release is needed`;
        expect(printed).toContain(action);
        expect(printed).not.toContain("fetch/rebase");
        expect(output.mock.calls[0]?.[0]).toMatchObject({
          actions: expect.arrayContaining([
            action,
            alreadyCurrent
              ? "Run plugin update sync on the serving release"
              : "Run plugin update sync even if the current core is retained",
            "restart" in scenario && scenario.restart
              ? expect.stringContaining("Defer any plugin restart")
              : "Skip restart (because --no-restart is set)",
          ]),
        });
        await previewUpdateCommand({
          ...preview,
          prepared: { ...preview.prepared, shouldRestart: true },
        });
        expect(output.mock.calls.at(-1)?.[0]).toMatchObject({
          actions: expect.arrayContaining([
            "pending" in scenario
              ? expect.stringContaining("Defer any plugin restart")
              : "Restart the running Gateway only if core preparation or plugin maintenance requests it",
          ]),
        });
      }
      if ("unknownCurrent" in scenario) {
        expect(printed).toContain("Current version: unknown");
        expect(printed).toContain(`Target version: ${releasedVersion}`);
        expect(printed).toContain("versions cannot be compared");
        expect(printed).not.toContain("until a target version is available");
      }
    }
    expect(refuseUpdate).not.toHaveBeenCalled();
    expect(git(checkout, "show-ref")).toBe(refs);
    expect(git(checkout, "rev-parse", "HEAD")).toBe(head);
    expect(fs.readFileSync(path.join(checkout, ".git", "config"), "utf8")).toBe(config);
    expect(fs.readdirSync(prefix)).toEqual(stateEntries);
  },
);

it.each(["empty", "tree-tag", "tree-sha", "uncached", "unreachable"] as const)(
  "leaves a %s Git preview unresolved without changing refs",
  async (scenario) => {
    const { checkout, source } = createGitFixture(tempDirs.make("git-unresolved-preview-"));
    const tree = git(source, "rev-parse", "HEAD^{tree}");
    if (scenario === "tree-tag") {
      git(source, "tag", "v2026.9.1", tree);
    } else if (scenario === "uncached") {
      commitFile(source, "package.json", '{"name":"openclaw","version":"2026.9.2"}');
      git(source, "tag", "v2026.9.2");
    }
    git(source, "push", "origin", "main", "--tags");
    if (scenario === "unreachable") {
      git(checkout, "remote", "set-url", "origin", path.join(checkout, "missing.git"));
    }
    const refs = git(checkout, "show-ref");
    const result = await inspectGitDryRunTargetSchemaVersions({
      root: checkout,
      channel: "stable",
      timeoutMs: 5_000,
      ...(scenario === "tree-sha" ? { devTarget: { mode: "detached", ref: tree } as const } : {}),
    });
    expect(result.metadataUnreadable).toBeTruthy();
    expect(result.sha).toBeUndefined();
    if (scenario.startsWith("tree")) {
      expect(result.metadataUnreadable).toContain("does not point to a commit");
    } else if (scenario === "uncached") {
      expect(result.failureCode).toBe("target-git-cache-stale");
    }
    expect(git(checkout, "show-ref")).toBe(refs);
  },
);

it.each(
  (["implicit", "sha", "release-tag"] as const).flatMap((target) =>
    [true, false].map((current) => ({ target, current })),
  ),
)(
  "checks candidate runtime and schema only for changed $target Git core (current=$current)",
  async ({ target, current }) => {
    const base = tempDirs.make("git-current-runtime-");
    const { checkout, source } = createGitFixture(base);
    commitFile(
      source,
      "package.json",
      JSON.stringify({
        name: "openclaw",
        version: "2026.9.2",
        engines: { node: ">=999.0.0" },
        openclaw: { schemaVersions: { state: 17, agent: 19 } },
      }),
    );
    const sha = git(source, "rev-parse", "HEAD");
    git(source, "tag", "v2026.9.2");
    git(source, "push", "origin", "main", "--tags");
    git(checkout, "fetch", "origin", "--tags");
    vi.spyOn(databaseContexts, "inspectUpdateDatabaseContexts").mockResolvedValue({
      service: undefined,
      services: new Map(),
      managedEnv: undefined,
      contexts: [],
    });
    const runtime = vi.spyOn(nodePreflight, "prepareGitCandidateNodeRuntime");
    const schemas = vi.spyOn(schemaPreflight, "checkTargetDatabaseSchemasForContexts");
    const preview = await preflightUpdateCommandSchemas({
      root: checkout,
      updateInstallKind: "git",
      switchToGit: false,
      shouldRestart: true,
      updateStepTimeoutMs: 5000,
      managedServiceRootRedirect: null,
      channel: "stable",
      servingGitSha: current ? sha : git(checkout, "rev-parse", "HEAD"),
      opts: {
        dryRun: true,
        json: true,
        ...(target === "sha" ? { sha } : {}),
        ...(target === "release-tag" ? { tag: "v2026.9.2" } : {}),
      },
      refuseUpdate: async () => {
        throw new Error("Preview is read-only");
      },
    });
    expect(preview?.gitAlreadyCurrent).toBe(current ? true : undefined);
    expect(runtime).toHaveBeenCalledTimes(current ? 0 : 1);
    expect(schemas.mock.calls[0]?.[0]).toEqual(current ? undefined : { state: 17, agent: 19 });
    if (current) {
      expect(preview?.preflightFailures).toEqual([]);
    } else {
      expect(preview?.preflightFailures).toContainEqual(
        expect.objectContaining({ reason: "preflight-node-runtime-incompatible" }),
      );
    }
  },
);
