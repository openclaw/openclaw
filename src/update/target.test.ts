import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { afterEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { createAbortError } from "../infra/abort-signal.js";
import { resolveEffectiveUpdateChannel } from "../infra/update-channels.js";
import { checkUpdateStatus } from "../infra/update-check.js";
import {
  readGitTargetCommit,
  readGitRemoteChannelTarget,
  publishGitTagUpdates,
  readGitTagSnapshot,
  selectChannelTag,
} from "../infra/update-runner-git-target.js";
import { releaseGitCandidateTransferKeep } from "../infra/update-runner-git-transfer.js";
import {
  CommandProcessCleanupError,
  readCommandProcessFailure,
  recordCommandProcessFailure,
} from "../process/exec-result.js";
import * as processExec from "../process/exec.js";
import { createCommandResult } from "../test-utils/process-result.js";
import { resolveTarget } from "./target.js";

const exec = promisify(execFile);
const tempDirs = useAutoCleanupTempDirTracker(afterEach);

it.each([
  createCommandResult({ code: 128, stderr: "unavailable" }),
  createCommandResult({ stdout: `${"a".repeat(40)}\0refs/tags/v1\n`, stdoutTruncatedBytes: 1 }),
  createCommandResult({ stdout: `${"a".repeat(40)}\0refs/tags/v1\n`, stderr: "warning" }),
  createCommandResult({
    stdout: `${"a".repeat(40)}\0refs/tags/v1\n${"b".repeat(40)}\0refs/tags/v1\n`,
  }),
])("refuses incomplete or contradictory tag snapshots before promotion (%j)", async (result) => {
  await expect(
    readGitTagSnapshot({ root: "/fixture", runCommand: async () => result, timeoutMs: 1000 }),
  ).rejects.toMatchObject({ reason: "git-target-lookup-failed" });
});

it("preserves native control failure during tag promotion", async () => {
  const failure = await publishGitTagUpdates({
    root: "/fixture",
    updates: [{ ref: "refs/tags/v1", after: "a".repeat(40) }],
    timeoutMs: 1000,
    runCommand: async () =>
      createCommandResult({ code: null, termination: "signal", signal: "SIGTERM" }),
  }).then(
    () => undefined,
    (error: unknown) => error,
  );
  expect(readCommandProcessFailure(failure)?.termination).toBe("signal");
});

it.each([
  "advertisement-failed",
  "advertisement-moved",
  "advertisement-retagged",
  "advertisement-inconsistent",
  "accepted",
  "unchanged-selected",
  "conflict",
] as const)("keeps installed tags until the exact snapshot is admitted (%s)", async (scenario) => {
  const base = tempDirs.make("tag-admission-");
  const source = path.join(base, "source");
  const checkout = path.join(base, "checkout");
  await fs.mkdir(source);
  const git = async (cwd: string, ...args: string[]) =>
    (
      await exec("git", [
        "-c",
        "commit.gpgsign=false",
        "-c",
        "tag.gpgsign=false",
        "-C",
        cwd,
        ...args,
      ])
    ).stdout.trim();
  await git(source, "init", "--initial-branch=main");
  await git(source, "config", "user.name", "Tag Fixture");
  await git(source, "config", "user.email", "tag@example.invalid");
  await fs.writeFile(path.join(source, "package.json"), '{"version":"2026.9.2"}');
  await git(source, "add", ".");
  await git(source, "commit", "-m", "serving");
  const beforeSha = await git(source, "rev-parse", "HEAD");
  await git(source, "tag", "-a", "v2026.9.2", "-m", "original");
  await git(base, "clone", "--depth=1", pathToFileURL(source).href, checkout);
  await git(checkout, "checkout", "--detach");
  await git(checkout, "tag", "operator-only");
  await fs.writeFile(path.join(source, "package.json"), '{"version":"2026.9.1"}');
  await git(source, "add", ".");
  await git(source, "commit", "-m", "recreated tag");
  const targetSha = await git(source, "rev-parse", "HEAD");
  await git(source, "tag", "-f", "-a", "v2026.9.2", "-m", "recreated");
  await git(source, "tag", "-a", "nonselected", "-m", "extra object");
  await git(source, "tag", "-a", "nested", "nonselected", "-m", "nested object");
  await git(source, "tag", "-a", 'quote"tag', "-m", "legal quote");
  const expectedTag = await git(source, "rev-parse", "refs/tags/v2026.9.2");
  let otherSha = targetSha;
  if (scenario === "advertisement-moved") {
    await fs.writeFile(path.join(source, "package.json"), '{"version":"2026.9.3"}');
    await git(source, "add", ".");
    await git(source, "commit", "-m", "already fetched through another tag");
    otherSha = await git(source, "rev-parse", "HEAD");
    await git(source, "tag", "other-candidate");
  }
  if (scenario === "unchanged-selected") {
    await git(checkout, "fetch", "--force", "--tags");
  }
  const refs = await git(checkout, "show-ref");
  const config = await fs.readFile(path.join(checkout, ".git", "config"));
  const fetchHead = path.join(checkout, ".git", "FETCH_HEAD");
  await fs.writeFile(fetchHead, "retained fetch head\n");
  const actual = processExec.runCommandWithTimeout;
  const refusesAdvertisement = scenario.startsWith("advertisement-");
  let intercepted = false;
  const failed = refusesAdvertisement
    ? vi.spyOn(processExec, "runCommandWithTimeout").mockImplementation(async (argv, options) => {
        if (argv.includes("ls-remote")) {
          intercepted = true;
          if (scenario === "advertisement-failed") {
            return createCommandResult({ code: 128, stderr: "repository unavailable" });
          }
          if (scenario === "advertisement-inconsistent") {
            const result = await actual(argv, options);
            return {
              ...result,
              stdout: result.stdout.replace(
                `${targetSha}\trefs/tags/v2026.9.2^{}`,
                `${beforeSha}\trefs/tags/v2026.9.2^{}`,
              ),
            };
          }
          await git(source, "tag", "-f", "-a", "v2026.9.2", otherSha, "-m", "changed after fetch");
        }
        return actual(argv, options);
      })
    : undefined;
  const request = {
    kind: "git" as const,
    checkout,
    channel: "stable" as const,
    timeoutMs: 10_000,
  };
  if (failed) {
    try {
      await expect(resolveTarget(request)).rejects.toMatchObject({
        reason: "git-target-lookup-failed",
      });
      expect(intercepted).toBe(true);
      expect(failed).toHaveBeenCalledWith(expect.arrayContaining(["ls-remote"]), expect.anything());
    } finally {
      failed.mockRestore();
    }
  } else {
    const target = await resolveTarget(request);
    expect(target).toMatchObject({ sha: targetSha, version: "2026.9.1", checkout });
    expect(await git(checkout, "show-ref")).toBe(refs);
    if (target.kind !== "git" || !target.tagRefresh) {
      throw new Error("Missing accepted tag snapshot");
    }
    expect(await git(checkout, "cat-file", "-t", expectedTag)).toBe("tag");
    if (scenario === "unchanged-selected") {
      expect(target.tagRefresh.updates).toEqual([
        { ref: "refs/tags/v2026.9.2", before: expectedTag, after: expectedTag },
      ]);
    }
    const step = {
      cwd: checkout,
      name: "cleanup",
      argv: [],
      runCommand: actual,
      timeoutMs: 10_000,
      stepIndex: 0,
      totalSteps: 1,
    };
    try {
      if (scenario === "conflict") {
        await git(checkout, "update-ref", "refs/tags/v2026.9.2", beforeSha);
      }
      const beforePromotion = await git(checkout, "show-ref");
      const promotion = publishGitTagUpdates({
        root: checkout,
        updates: target.tagRefresh.updates,
        runCommand: actual,
        timeoutMs: 10_000,
      });
      if (scenario === "conflict") {
        await expect(promotion).rejects.toMatchObject({ reason: "git-target-lookup-failed" });
        expect(await git(checkout, "show-ref")).toBe(beforePromotion);
      } else {
        await promotion;
        expect(await git(checkout, "rev-parse", "refs/tags/v2026.9.2")).toBe(expectedTag);
        expect(await git(checkout, "rev-parse", "nested^{}")).toBe(targetSha);
        expect(await git(checkout, "rev-parse", 'quote"tag^{}')).toBe(targetSha);
        expect(await git(checkout, "rev-parse", "operator-only")).toBe(beforeSha);
      }
    } finally {
      await releaseGitCandidateTransferKeep({
        keep: target.tagRefresh.keep,
        target: step,
        probeTimeoutMs: 10_000,
      });
    }
  }
  expect(await fs.readFile(path.join(checkout, ".git", "config"))).toEqual(config);
  expect(await fs.readFile(fetchHead, "utf8")).toBe("retained fetch head\n");
  if (refusesAdvertisement) {
    expect(await git(checkout, "show-ref")).toBe(refs);
    const status = await checkUpdateStatus({
      root: checkout,
      includeRegistry: false,
      fetchGit: false,
    });
    expect(resolveEffectiveUpdateChannel({ ...status, currentVersion: "2026.9.2" }).channel).toBe(
      "stable",
    );
  }
});

it.each(["unchanged", "moved", "deleted"] as const)(
  "verifies an unchanged selected tag in the publication transaction (%s)",
  async (change) => {
    const root = tempDirs.make("selected-tag-verification-");
    const git = async (...args: string[]) =>
      (await exec("git", ["-c", "commit.gpgsign=false", "-C", root, ...args])).stdout.trim();
    await git("init", "-b", "main");
    await git("config", "user.name", "Tag Fixture");
    await git("config", "user.email", "tag@example.invalid");
    await git("commit", "--allow-empty", "-m", "selected");
    const selected = await git("rev-parse", "HEAD");
    await git("tag", "v2026.9.2");
    await git("commit", "--allow-empty", "-m", "other");
    const other = await git("rev-parse", "HEAD");
    if (change === "moved") {
      await git("tag", "-f", "v2026.9.2", other);
    }
    if (change === "deleted") {
      await git("tag", "-d", "v2026.9.2");
    }
    const before = await git("show-ref");
    const publication = publishGitTagUpdates({
      root,
      updates: [
        { ref: "refs/tags/v2026.9.2", before: selected, after: selected },
        ...(change === "unchanged" ? [] : [{ ref: "refs/tags/other", after: other }]),
      ],
      runCommand: processExec.runCommandWithTimeout,
      timeoutMs: 5000,
    });
    if (change === "unchanged") {
      await publication;
    } else {
      await expect(publication).rejects.toMatchObject({ reason: "git-target-lookup-failed" });
    }
    expect(await git("show-ref")).toBe(before);
  },
);

it.each([
  new CommandProcessCleanupError(),
  createAbortError("target inspection cancelled"),
  recordCommandProcessFailure(new Error("target inspection signalled"), {
    code: null,
    cleanup: "normal",
    termination: "signal",
    killIssuedByAbort: false,
    outputLimitExceeded: false,
  }),
])("preserves target inspection control failures (%s)", async (failure) => {
  const runCommand = async () => {
    throw failure;
  };
  const params = { root: "/checkout", sha: "a".repeat(40), runCommand, timeoutMs: 1000 };
  await expect(readGitTargetCommit(params)).rejects.toBe(failure);
  await expect(
    readGitRemoteChannelTarget({ ...params, remote: "origin", channel: "stable" }),
  ).rejects.toBe(failure);
});

it("preserves resolved native signals from object and advertisement reads", async () => {
  const params = {
    root: "/checkout",
    sha: "a".repeat(40),
    timeoutMs: 1000,
    runCommand: async () =>
      createCommandResult({
        code: null,
        termination: "signal",
        signal: "SIGTERM",
        stdout: "fixture-private-value",
        stderr: "fixture-private-value",
      }),
  };
  for (const work of [
    () => readGitTargetCommit(params),
    () => readGitRemoteChannelTarget({ ...params, remote: "origin", channel: "stable" }),
  ]) {
    const failure = await work().then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(readCommandProcessFailure(failure)).toMatchObject({ termination: "signal", code: null });
    expect(String(failure)).not.toContain("fixture-private-value");
  }
});

it.each([false, true])("preserves an in-flight signal rejection (cleanup=%s)", async (cleanup) => {
  const controller = new AbortController();
  const reason = new Error("target inspection cancelled by owner");
  const failure = cleanup ? new CommandProcessCleanupError() : reason;
  const runCommand = async () => {
    controller.abort(reason);
    throw failure;
  };
  const params = {
    root: "/checkout",
    sha: "a".repeat(40),
    runCommand,
    timeoutMs: 1000,
    signal: controller.signal,
  };
  await expect(readGitTargetCommit(params)).rejects.toBe(failure);
  // A second reader needs a live signal to exercise its command rejection too.
  const remoteController = new AbortController();
  await expect(
    readGitRemoteChannelTarget({
      ...params,
      signal: remoteController.signal,
      remote: "origin",
      channel: "stable",
      runCommand: async () => {
        remoteController.abort(reason);
        throw failure;
      },
    }),
  ).rejects.toBe(failure);
});

it("distinguishes unavailable inspection from an observed missing object", async () => {
  const params = { root: "/checkout", sha: "a".repeat(40), timeoutMs: 1000 };
  const cause = new Error("Git launch failed");
  await expect(
    readGitTargetCommit({
      ...params,
      runCommand: async () => {
        throw cause;
      },
    }),
  ).rejects.toMatchObject({ reason: "git-target-lookup-failed", cause });
  await expect(
    readGitTargetCommit({
      ...params,
      runCommand: async () => createCommandResult({ stdout: `${params.sha}^{} missing\n` }),
    }),
  ).rejects.toMatchObject({ reason: "target-git-cache-stale" });
  const controller = new AbortController();
  await expect(
    readGitTargetCommit({
      ...params,
      signal: controller.signal,
      runCommand: async () => {
        controller.abort(cause);
        return createCommandResult({ stdout: `${params.sha} commit\n` });
      },
    }),
  ).rejects.toBe(cause);
});

it.each([
  ["stable", ["v2026.6.32-1", "v2026.6.33", "v2026.7.1-alpha.1"], "v2026.6.32-1"],
  ["beta", ["v2026.5.2", "v2026.5.3.beta.2", "v2026.5.3-beta.1"], "v2026.5.3.beta.2"],
  ["beta", ["v2026.5.3-beta.1", "v2026.5.4"], "v2026.5.4"],
  ["stable", ["v1.2.3", "v1.2.3.beta.1"], "v1.2.3"],
  ["beta", ["v2026.9.6-1", "v2026.9.6.beta.2"], "v2026.9.6-1"],
  ["beta", ["v2026.9.6.beta.2", "v2026.9.6-1"], "v2026.9.6-1"],
  ["stable", ["v2026.9.6", "v2026.9.6-1"], "v2026.9.6-1"],
  ["beta", ["v2026.9.6", "v2026.9.6-1", "v2026.9.6-beta.2"], "v2026.9.6-1"],
] as const)("preserves %s release eligibility for %j", (channel, tags, expected) => {
  expect(selectChannelTag(tags, channel)).toBe(expected);
});

it.each(["stable", "beta"] as const)(
  "selects corrections for every mixed-tag ordering on %s",
  (channel) => {
    const tags = ["v2026.9.6", "v2026.9.6+build", "v2026.9.6-beta.foo", "v2026.9.6-1"];
    const permutations = (values: string[]): string[][] =>
      values.length === 0
        ? [[]]
        : values.flatMap((value, index) =>
            permutations(values.filter((_, i) => i !== index)).map((rest) => [value].concat(rest)),
          );
    for (const ordering of permutations(tags)) {
      expect(selectChannelTag(ordering, channel)).toBe("v2026.9.6-1");
    }
  },
);

it.each([
  ["stable", "sha1"],
  ["beta", "sha1"],
  ["stable", "sha256"],
] as const)(
  "selects the advertised %s release without retiring local tags (%s)",
  async (channel, objectFormat) => {
    const base = tempDirs.make("openclaw-release-target-");
    const source = path.join(base, "source");
    const checkout = path.join(base, "checkout");
    const unrelated = path.join(base, "unrelated");
    const git = async (cwd: string, ...args: string[]) =>
      (
        await exec("git", [
          "-c",
          `core.hooksPath=${path.join(base, "no-hooks")}`,
          "-c",
          "commit.gpgsign=false",
          "-c",
          "tag.gpgsign=false",
          "-C",
          cwd,
          ...args,
        ])
      ).stdout.trim();
    const initialize = async (root: string) => {
      await git(
        base,
        "init",
        "--template=",
        "--initial-branch=main",
        `--object-format=${objectFormat}`,
        root,
      );
      await git(root, "config", "user.name", "OpenClaw Test");
      await git(root, "config", "user.email", "test@openclaw.invalid");
    };
    const commit = async (root: string, version: string) => {
      await fs.writeFile(path.join(root, "package.json"), JSON.stringify({ version }));
      await git(root, "add", "package.json");
      await git(root, "commit", "-m", version);
      return git(root, "rev-parse", "HEAD");
    };

    await initialize(source);
    const original = await commit(source, "2026.9.1");
    for (const tag of ["v", "vtest", "vnext-dev.notes\u00a0archive", "v0-archive\u2028mirror"]) {
      await git(source, "tag", tag);
    }
    await git(source, "tag", "v2026.9.1");
    await commit(source, "2026.9.2");
    await git(source, "tag", "-a", "v2026.9.2", "-m", "stable release");
    const stable = await commit(source, "2026.9.2-1");
    await git(source, "tag", "-a", "v2026.9.2-1", "-m", "stable correction");
    const beta = await commit(source, "2026.9.3-beta.1");
    await git(source, "tag", "-a", "v2026.9.3-beta.1", "-m", "beta release");
    await git(source, "tag", "v2098.1.1", original);
    await git(base, "clone", "--template=", "--origin", "upstream", source, checkout);
    // Both a withdrawn release and an operator-only tag stay in the local namespace.
    await git(source, "tag", "-d", "v2098.1.1");
    await git(checkout, "tag", "v2099.1.1", original);
    await initialize(unrelated);
    await commit(unrelated, "2100.1.1");
    await git(unrelated, "tag", "v2100.1.1");
    await git(checkout, "remote", "add", "origin", unrelated);

    const selected = await resolveTarget({ kind: "git", checkout, channel });
    expect(selected).toMatchObject({
      kind: "git",
      sha: channel === "stable" ? stable : beta,
      version: channel === "stable" ? "2026.9.2-1" : "2026.9.3-beta.1",
    });
    for (const tag of ["v2098.1.1", "v2099.1.1"]) {
      expect(await git(checkout, "rev-parse", `${tag}^{commit}`)).toBe(original);
    }
    // Explicit local targets retain their meaning; only implicit release selection changes.
    expect(await resolveTarget({ kind: "git", checkout, channel, sha: original })).toMatchObject({
      sha: original,
      version: "2026.9.1",
    });
    expect(await resolveTarget({ kind: "git", checkout, channel: "dev" })).toMatchObject({
      sha: beta,
      version: "2026.9.3-beta.1",
    });
    await git(source, "tag", "v9999.1.1", `${original}^{tree}`);
    await expect(resolveTarget({ kind: "git", checkout, channel })).rejects.toThrow(
      "does not point to a commit",
    );
    await git(source, "tag", "-d", "v9999.1.1");
    const actualRun = processExec.runCommandWithTimeout;
    let advertisements = 0;
    const transient = vi
      .spyOn(processExec, "runCommandWithTimeout")
      .mockImplementation((argv, options) => {
        if (argv.includes("ls-remote") && ++advertisements === 1) {
          return Promise.resolve(createCommandResult({ code: 128, stderr: "connection reset" }));
        }
        return actualRun(argv, options);
      });
    try {
      expect(
        await resolveTarget({ kind: "git", checkout, channel, timeoutMs: 5_000 }),
      ).toMatchObject({
        sha: channel === "stable" ? stable : beta,
      });
      expect(advertisements).toBe(2);
    } finally {
      transient.mockRestore();
    }
    advertisements = 0;
    const remoteFailure = vi
      .spyOn(processExec, "runCommandWithTimeout")
      .mockImplementation((argv, options) => {
        if (argv.includes("ls-remote")) {
          advertisements += 1;
          return Promise.resolve(
            createCommandResult({ code: 128, stderr: "repository not found" }),
          );
        }
        return actualRun(argv, options);
      });
    try {
      await expect(resolveTarget({ kind: "git", checkout, channel })).rejects.toMatchObject({
        reason: "git-target-lookup-failed",
      });
      expect(advertisements).toBe(1);
    } finally {
      remoteFailure.mockRestore();
    }
    const pinned = await commit(source, "2026.9.4");
    await git(unrelated, "branch", "retained", "HEAD");
    await git(checkout, "fetch", "--no-tags", "origin");
    await git(unrelated, "branch", "-D", "retained");
    await git(checkout, "config", "fetch.prune", "true");
    await git(checkout, "config", "fetch.pruneTags", "true");
    await git(checkout, "config", "--add", "remote.upstream.fetch", "^refs/heads/private/*");
    await fs.appendFile(
      path.join(checkout, ".git", "config"),
      '[remote "upstream"]\n' +
        Array.from(
          { length: 250 },
          (_, index) => `\tfetch = ^refs/heads/excluded-long-name-${index}\n`,
        ).join(""),
    );
    expect(
      (await git(checkout, "config", "--null", "--get-all", "remote.upstream.fetch")).length,
    ).toBeGreaterThan(8000);
    const protectedRefs = await git(checkout, "show-ref");
    const fetchHeadPath = path.join(checkout, ".git", "FETCH_HEAD");
    const fetchHead = await fs.readFile(fetchHeadPath, "utf8");
    const configPath = path.join(checkout, ".git", "config");
    const config = await fs.readFile(configPath, "utf8");
    await expect(
      resolveTarget({ kind: "git", checkout, channel: "dev", sha: pinned }),
    ).resolves.toMatchObject({ sha: pinned, version: "2026.9.4" });
    expect(await git(checkout, "show-ref")).toBe(protectedRefs);
    expect(await fs.readFile(fetchHeadPath, "utf8")).toBe(fetchHead);
    expect(await fs.readFile(configPath, "utf8")).toBe(config);
    const historical = await commit(source, "2026.9.5");
    await git(source, "branch", "private/retained", original);
    await commit(source, "2026.9.6");
    // The wanted head precedes a tag advertisement larger than the diagnostic log tail.
    const seeded = await actualRun(["git", "-C", source, "update-ref", "--stdin"], {
      timeoutMs: 5_000,
      input:
        Array.from(
          { length: 250 },
          (_, index) => `update refs/heads/advertised-long-branch-${index} ${original}`,
        ).join("\n") + "\n",
    });
    expect(seeded.code).toBe(0);
    expect((await git(source, "ls-remote", source)).length).toBeGreaterThan(8000);
    const attemptedSources: string[] = [];
    const strictServer = vi
      .spyOn(processExec, "runCommandWithTimeout")
      .mockImplementation((argv, options) => {
        if (argv.includes("ls-remote") && argv.at(-1) === "upstream") {
          return Promise.resolve(
            createCommandResult({
              code: 0,
              stdout: "",
              outputLimitExceeded: true,
            }),
          );
        }
        if (argv.includes("fetch")) {
          const input = typeof options === "object" ? options.input : undefined;
          const requested = input ? String(input).trim().split("\n") : argv;
          attemptedSources.push(...requested);
          expect(argv).toContain("--stdin");
          expect(argv).toHaveLength(13);
          expect(input).toMatch(/\n$/u);
          if (requested.includes(historical)) {
            return Promise.resolve(
              createCommandResult({
                code: 1,
                stderr: "Server does not allow request for unadvertised object",
              }),
            );
          }
        }
        return actualRun(argv, options);
      });
    try {
      await expect(
        resolveTarget({ kind: "git", checkout, channel: "dev", sha: historical }),
      ).resolves.toMatchObject({ sha: historical, version: "2026.9.5" });
      expect(attemptedSources).toContain("refs/heads/main");
      expect(attemptedSources).not.toContain("refs/heads/private/retained");
    } finally {
      strictServer.mockRestore();
    }
    expect(await git(checkout, "show-ref")).toBe(protectedRefs);
    expect(await fs.readFile(fetchHeadPath, "utf8")).toBe(fetchHead);
    expect(await fs.readFile(configPath, "utf8")).toBe(config);
    const secondary = await commit(unrelated, "2100.1.2");
    await expect(
      resolveTarget({ kind: "git", checkout, channel: "dev", sha: secondary }),
    ).resolves.toMatchObject({ sha: secondary, version: "2100.1.2" });
    expect(await git(checkout, "show-ref")).toBe(protectedRefs);
    expect(await fs.readFile(fetchHeadPath, "utf8")).toBe(fetchHead);
    expect(await fs.readFile(configPath, "utf8")).toBe(config);
    const missing = "0".repeat(pinned.length);
    const cappedSources: string[] = [];
    const outputLimit = vi
      .spyOn(processExec, "runCommandWithTimeout")
      .mockImplementation((argv, options) => {
        if (argv.includes("ls-remote")) {
          expect(options).toMatchObject({ terminateOnOutputLimit: true });
          return Promise.resolve(
            createCommandResult({
              code: 0,
              stdout: `${historical}\trefs/heads/main\n`,
              outputLimitExceeded: true,
            }),
          );
        }
        if (argv.includes("fetch")) {
          const input = typeof options === "object" ? options.input : undefined;
          cappedSources.push(...(input ? String(input).trim().split("\n") : argv));
        }
        return actualRun(argv, options);
      });
    try {
      await expect(
        resolveTarget({ kind: "git", checkout, channel: "dev", sha: missing }),
      ).rejects.toThrow();
      expect(cappedSources).not.toContain("refs/heads/main");
    } finally {
      outputLimit.mockRestore();
    }
    await expect(
      resolveTarget({ kind: "git", checkout, channel: "dev", sha: missing }),
    ).rejects.toThrow();
    expect(await git(checkout, "show-ref")).toBe(protectedRefs);
    expect(await fs.readFile(fetchHeadPath, "utf8")).toBe(fetchHead);
    expect(await fs.readFile(configPath, "utf8")).toBe(config);

    await git(source, "tag", "-d", "v2026.9.1", "v2026.9.2", "v2026.9.2-1", "v2026.9.3-beta.1");
    await expect(resolveTarget({ kind: "git", checkout, channel })).rejects.toThrow(
      "No Git release is available for this channel.",
    );
    const tagObject = await git(checkout, "rev-parse", "refs/tags/v2026.9.2-1");
    await git(checkout, "remote", "remove", "upstream");
    await git(checkout, "remote", "remove", "origin");
    await expect(
      resolveTarget({ kind: "git", checkout, channel: "dev", sha: tagObject }),
    ).resolves.toMatchObject({ sha: stable, version: "2026.9.2-1" });
    await expect(resolveTarget({ kind: "git", checkout, channel: "dev" })).rejects.toThrow(
      "Configure a tracking branch",
    );
  },
);

it("fetches a configured object source when a server refuses its unadvertised ancestor", async () => {
  const base = tempDirs.make("openclaw-object-source-");
  const source = path.join(base, "source");
  const checkout = path.join(base, "checkout");
  const git = async (root: string, ...args: string[]) =>
    (await exec("git", ["-c", "commit.gpgsign=false", "-C", root, ...args])).stdout.trim();
  await git(base, "init", "--template=", "--initial-branch=main", source);
  await git(source, "config", "user.name", "OpenClaw Test");
  await git(source, "config", "user.email", "test@openclaw.invalid");
  const commit = async (version: string) => {
    await fs.writeFile(path.join(source, "package.json"), JSON.stringify({ version }));
    await git(source, "add", "package.json");
    await git(source, "commit", "-m", version);
    return git(source, "rev-parse", "HEAD");
  };
  await commit("2026.9.1");
  await git(base, "clone", "--template=", source, checkout);
  await git(checkout, "fetch", "origin");
  const ancestor = await commit("2026.9.2");
  const tip = await commit("2026.9.3");
  await git(checkout, "config", "remote.origin.fetch", `+${tip}:refs/status/main`);
  await git(checkout, "config", "--add", "remote.origin.fetch", "^refs/heads/main");
  const refs = await git(checkout, "show-ref");
  const config = await fs.readFile(path.join(checkout, ".git", "config"), "utf8");
  const fetchHead = await fs.readFile(path.join(checkout, ".git", "FETCH_HEAD"), "utf8");
  const actual = processExec.runCommandWithTimeout;
  const attempted: string[] = [];
  const command = vi
    .spyOn(processExec, "runCommandWithTimeout")
    .mockImplementation((argv, options) => {
      const input = typeof options === "object" ? options.input : undefined;
      if (argv.includes("fetch") && input) {
        attempted.push(String(input).trim());
        if (String(input).trim() === ancestor) {
          return Promise.resolve(
            createCommandResult({
              code: 1,
              stderr: "Server does not allow request for unadvertised object",
            }),
          );
        }
      }
      return actual(argv, options);
    });
  try {
    await expect(
      resolveTarget({ kind: "git", checkout, channel: "dev", sha: ancestor }),
    ).resolves.toMatchObject({ sha: ancestor, version: "2026.9.2" });
    expect(attempted).toEqual([ancestor, tip]);
    expect(await git(checkout, "show-ref")).toBe(refs);
    expect(await fs.readFile(path.join(checkout, ".git", "config"), "utf8")).toBe(config);
    expect(await fs.readFile(path.join(checkout, ".git", "FETCH_HEAD"), "utf8")).toBe(fetchHead);
  } finally {
    command.mockRestore();
  }
});

it("guides a missing development target toward tracking or an explicit commit", async () => {
  const root = tempDirs.make("openclaw-no-dev-target-");
  await exec("git", ["init", "--quiet", "--initial-branch=main", root]);
  await expect(resolveTarget({ kind: "git", checkout: root, channel: "dev" })).rejects.toThrow(
    "Configure a tracking branch",
  );
});

it.each(["stdoutTruncatedBytes", "stderrTruncatedBytes"] as const)(
  "refuses complete-looking target metadata with %s",
  async (field) => {
    const sha = "a".repeat(40);
    const runCommand = vi.fn(async () =>
      createCommandResult({ code: 0, stdout: `${sha} commit\n`, [field]: 1 }),
    );
    await expect(
      readGitTargetCommit({ root: "/checkout", sha, runCommand, timeoutMs: 1000 }),
    ).rejects.toMatchObject({ reason: "git-target-lookup-failed" });
    runCommand.mockResolvedValue(
      createCommandResult({ code: 0, stdout: `${sha}\trefs/tags/v2026.9.1\n`, [field]: 1 }),
    );
    await expect(
      readGitRemoteChannelTarget({
        root: "/checkout",
        remote: "origin",
        channel: "stable",
        runCommand,
        timeoutMs: 1000,
      }),
    ).rejects.toMatchObject({ reason: "git-target-lookup-failed" });
    expect(runCommand).toHaveBeenCalledTimes(2);
  },
);

it.each([
  { code: 0, stdout: "" },
  { code: 128, stderr: "object database unavailable" },
  { code: 0, stdout: `${"a".repeat(40)} commit\n`, stdoutTruncatedBytes: 1 },
  { code: 0, stdout: `${"a".repeat(40)}^{} missing\n`, termination: "timeout" as const },
])("does not fetch after an invalid cached-pin inspection (%j)", async (result) => {
  const root = tempDirs.make("openclaw-cached-pin-");
  await exec("git", ["init", "--quiet", "--initial-branch=main", root]);
  const actual = processExec.runCommandWithTimeout;
  const commands: string[][] = [];
  const spy = vi.spyOn(processExec, "runCommandWithTimeout").mockImplementation((argv, options) => {
    commands.push(argv);
    return argv.includes("cat-file")
      ? Promise.resolve(createCommandResult(result))
      : actual(argv, options);
  });
  try {
    await expect(
      resolveTarget({ kind: "git", checkout: root, channel: "dev", sha: "a".repeat(40) }),
    ).rejects.toMatchObject({ reason: "git-target-lookup-failed" });
    expect(commands.some((argv) => argv.includes("fetch") || argv.includes("ls-remote"))).toBe(
      false,
    );
  } finally {
    spy.mockRestore();
  }
});
