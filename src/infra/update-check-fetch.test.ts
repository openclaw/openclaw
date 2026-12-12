import { randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, expect, it, vi } from "vitest";
import {
  awaitGateBeforeSettlement,
  createDeferred,
  nextEventLoopTurn,
  withinTest,
} from "../../test/helpers/promise.js";
import { resolveUpdateAvailability } from "../commands/status.update.js";
import { CommandProcessCleanupError, readCommandProcessFailure } from "../process/exec-result.js";
import { runCommandWithTimeout } from "../process/exec.js";
import { withTestDir } from "../test-helpers/temp-dir.js";
import { createCommandResult } from "../test-utils/process-result.js";
import * as gitExecution from "./git-exec.js";
import { checkUpdateStatus } from "./update-check.js";
import { readGitRemoteFetchRefs } from "./update-git-metadata.js";
import { withUpdateInstallStatus } from "./update-install-status.js";

afterEach(() => vi.restoreAllMocks());

async function git(root: string, ...args: string[]) {
  const result = await runCommandWithTimeout(["git", "-C", root, ...args], { timeoutMs: 5000 });
  if (result.code !== 0) {
    throw new Error(result.stderr || `git ${args.join(" ")} failed`);
  }
  return result.stdout.trim();
}

async function initialize(root: string) {
  await fs.mkdir(root, { recursive: true });
  await git(root, "init", "--initial-branch=main");
  await identify(root);
}

async function identify(root: string) {
  await git(root, "config", "user.name", "OpenClaw Test");
  await git(root, "config", "user.email", "test@openclaw.invalid");
}

const commit = (root: string, message: string) =>
  git(root, "commit", "--allow-empty", "-am", message);
const oneBehind = { ahead: 0, behind: 1, fetchOk: true };
const failedFetch = { fetchOk: false, upstreamSha: null, ahead: null, behind: null };

it.each([
  ["+refs/heads/*:refs/remotes/origin/*\0^refs/heads/private/*\0", ["refs/heads/main"]],
  ["+refs/heads/main:refs/cache/main\0", ["refs/heads/main"]],
  ["main:refs/cache/main\0", ["refs/tags/main"]],
  ["HEAD:refs/cache/head\0", ["HEAD"]],
  ["", ["HEAD"]],
  ["\0", ["HEAD"]],
  ["\0^HEAD\0", []],
  ["\0\0", ["HEAD"]],
  ["\0^refs/heads/main\0", ["HEAD"]],
  ["^refs/heads/main\0\0", ["HEAD"]],
  ["\0^refs/heads/private/*\0", ["HEAD"]],
  ["\0+refs/heads/main:refs/cache/main\0", ["HEAD", "refs/heads/main"]],
  ["^refs/heads/private/*\0", []],
  [null, null],
] as const)(
  "resolves only configured advertised fetch sources (%j)",
  async (configured, expected) => {
    const advertisement = [
      "HEAD",
      "refs/heads/main",
      "refs/heads/private/work",
      "refs/tags/main",
      "refs/tags/main^{}",
    ]
      .map((ref) => `${"a".repeat(40)}\t${ref}`)
      .join("\n");
    expect(
      await readGitRemoteFetchRefs(
        async (...args) => (args[0] === "config" ? configured : advertisement),
        "origin",
      ),
    ).toEqual(expected);
  },
);

it.each([
  { format: "sha1", length: 40, expected: true },
  { format: "sha256", length: 64, expected: true },
  { format: "sha1", length: 64, expected: false },
  { format: "sha256", length: 40, expected: false },
  { format: null, length: 40, expected: null },
] as const)(
  "retains only repository-format object fetch sources ($format/$length)",
  async ({ format, length, expected }) => {
    const oid = "a".repeat(length);
    const advertised: string[][] = [];
    const result = await readGitRemoteFetchRefs(async (...args) => {
      if (args[0] === "config") {
        return `+${oid}:refs/status/main\0^refs/heads/main\0`;
      }
      if (args[0] === "rev-parse") {
        return format === null ? null : `${format}\n`;
      }
      advertised.push(args);
      return "";
    }, "origin");
    expect(result).toEqual(expected === null ? null : expected ? [oid] : []);
    expect(advertised).toEqual([]);
  },
);

it.each([null, "invalid", ""])(
  "does not invent a source after an unavailable advertisement (%j)",
  async (advertisement) => {
    expect(
      await readGitRemoteFetchRefs(
        async (...args) => (args[0] === "config" ? "" : advertisement),
        "origin",
      ),
    ).toEqual(advertisement === "" ? [] : null);
  },
);

const inspect = (root: string, options: Partial<Parameters<typeof checkUpdateStatus>[0]> = {}) =>
  checkUpdateStatus({
    root,
    fetchGit: true,
    includeRegistry: false,
    useDetachedDevUpstream: true,
    ...options,
  });

function withRemote(run: (source: string, receiver: string, initial: string) => Promise<void>) {
  return () =>
    withTestDir({ prefix: "openclaw-status-fetch-" }, async (base) => {
      const source = path.join(base, "source");
      await initialize(source);
      await commit(source, "initial");
      await run(source, path.join(base, "receiver"), await git(source, "rev-parse", "HEAD"));
    });
}

it(
  "preserves native signals from a private source fetch",
  withRemote(async (source, receiver) => {
    await git(source, "clone", source, receiver);
    const before = await git(receiver, "show-ref");
    const execute = gitExecution.executeGitCommand;
    let reached = false;
    vi.spyOn(gitExecution, "executeGitCommand").mockImplementation(async (...args) => {
      if (args[1].some((arg) => arg.startsWith("--git-dir=")) && args[1].includes("fetch")) {
        reached = true;
        return {
          ...createCommandResult({ code: null, termination: "signal", signal: "SIGTERM" }),
          timeoutMs: 5000,
        };
      }
      return execute(...args);
    });
    const failure = await inspect(receiver, {
      preparationSourceRoot: receiver,
      resolveRegistryChannel: () => "dev",
    }).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(reached).toBe(true);
    expect(readCommandProcessFailure(failure)).toMatchObject({ termination: "signal", code: null });
    expect(await git(receiver, "show-ref")).toBe(before);
  }),
);

it("joins shallow ancestry siblings before propagating late cleanup", async ({ signal }) => {
  await withRemote(async (source, receiver) => {
    await git(source, "clone", "--depth=1", pathToFileURL(source).href, receiver);
    expect(await git(receiver, "rev-parse", "--is-shallow-repository")).toBe("true");
    const execute = gitExecution.executeGitCommand;
    const started = createDeferred();
    const release = createDeferred();
    const cleanup = new CommandProcessCleanupError();
    let probes = 0;
    let inspectionRoot: string | undefined;
    vi.spyOn(gitExecution, "executeGitCommand").mockImplementation(async (...args) => {
      const gitDir = args[1].find((arg) => arg.startsWith("--git-dir="));
      if (gitDir) {
        inspectionRoot = gitDir.slice("--git-dir=".length);
      }
      if (args[1].includes("--ancestry-path")) {
        probes += 1;
        if (probes === 1) {
          throw new Error("first ancestry observation failed");
        }
        started.resolve();
        await release.promise;
        throw cleanup;
      }
      return execute(...args);
    });
    let settled = false;
    const outcome = inspect(receiver, {
      preparationSourceRoot: receiver,
      resolveRegistryChannel: () => "dev",
    })
      .then(
        () => undefined,
        (error: unknown) => error,
      )
      .finally(() => {
        settled = true;
      });
    try {
      await withinTest(
        awaitGateBeforeSettlement(
          started.promise,
          outcome,
          "Ancestry inspection ended before its sibling started",
        ),
        signal,
      );
      await nextEventLoopTurn();
      expect(probes).toBe(2);
      expect(inspectionRoot).toBeDefined();
      expect(settled).toBe(false);
      release.resolve();
      expect(await outcome).toBe(cleanup);
      if (inspectionRoot) {
        expect((await fs.stat(inspectionRoot)).isDirectory()).toBe(true);
      }
    } finally {
      release.resolve();
      await outcome;
      // No child was launched for the injected failure; release its retained fixture only.
      if (inspectionRoot) {
        const temporary = path.dirname(inspectionRoot);
        expect(path.basename(temporary)).toMatch(/^openclaw-git-admission-/u);
        await fs.rm(temporary, { recursive: true, force: true });
      }
    }
  })();
});

async function objectStorageKiB(root: string) {
  const counts = await git(root, "count-objects", "-v");
  return [...counts.matchAll(/^size(?:-pack)?: (\d+)$/gm)].reduce(
    (total, match) => total + Number(match[1]),
    0,
  );
}

it.each([false, true])(
  "compares the private dev fetch without a tracking destination (excluded=%s)",
  (excluded) =>
    withRemote(async (source, receiver, initial) => {
      await git(source, "branch", "other");
      await git(source, "clone", source, receiver);
      await git(
        receiver,
        "config",
        "remote.origin.fetch",
        "+refs/heads/other:refs/remotes/origin/other",
      );
      await git(receiver, "update-ref", "-d", "refs/remotes/origin/main");
      if (excluded) {
        await git(receiver, "config", "--add", "remote.origin.fetch", "^refs/heads/main");
      }
      await commit(source, "new main commit");
      const target = await git(source, "rev-parse", "HEAD");
      const fetchHead = path.join(receiver, ".git", "FETCH_HEAD");
      await fs.writeFile(fetchHead, "retained fetch record\n");
      const refs = await git(receiver, "show-ref");
      const config = await fs.readFile(path.join(receiver, ".git", "config"));
      const result = await inspect(receiver, {
        preparationSourceRoot: receiver,
        resolveRegistryChannel: () => "dev",
      });
      expect(result.git).toMatchObject({
        sha: initial,
        upstream: null,
        upstreamSha: excluded ? null : target,
        fetchOk: !excluded,
        ahead: excluded ? null : 0,
        behind: excluded ? null : 1,
      });
      expect(await git(receiver, "show-ref")).toBe(refs);
      expect(await fs.readFile(path.join(receiver, ".git", "config"))).toEqual(config);
      expect(await fs.readFile(fetchHead, "utf8")).toBe("retained fetch record\n");
    })(),
);

it.each(["stdoutTruncatedBytes", "stderrTruncatedBytes"] as const)(
  "does not select or fetch a fallback after incomplete status metadata (%s)",
  (field) =>
    withRemote(async (source, receiver) => {
      await git(source, "clone", source, receiver);
      const execute = gitExecution.executeGitCommand;
      let fetches = 0;
      vi.spyOn(gitExecution, "executeGitCommand").mockImplementation(async (...args) => {
        if (args[1][0] === "fetch") {
          fetches++;
        }
        const result = await execute(...args);
        return args[1].includes("branch.main.remote") ? { ...result, [field]: 1 } : result;
      });
      const before = await git(receiver, "show-ref");
      expect((await inspect(receiver)).git).toMatchObject({
        error: expect.stringContaining("incomplete metadata"),
        upstream: null,
        fetchOk: null,
      });
      expect(fetches).toBe(0);
      expect(await git(receiver, "show-ref")).toBe(before);
    })(),
);

it(
  "refreshes a shallow detached Dev checkout without importing unrelated objects or tags",
  withRemote(async (source, receiver, initial) => {
    await git(source, "switch", "--create", "unrelated");
    await fs.writeFile(path.join(source, "unrelated.bin"), randomBytes(256 * 1024));
    await git(source, "add", "unrelated.bin");
    await commit(source, "unrelated payload");
    const unrelatedBlob = await git(source, "rev-parse", "HEAD:unrelated.bin");
    await git(source, "tag", "unrelated-tag");
    await git(source, "switch", "main");
    await commit(source, "new main commit");
    const upstreamSha = await git(source, "rev-parse", "HEAD");

    await initialize(receiver);
    await git(receiver, "remote", "add", "origin", pathToFileURL(source).href);
    await git(receiver, "fetch", "--depth=1", "origin", initial);
    await git(receiver, "checkout", "--detach", initial);
    const shallowBefore = await fs.readFile(path.join(receiver, ".git", "shallow"), "utf8");
    // Operator fetch preferences must not widen a status check's selected upstream.
    await git(receiver, "config", "fetch.prune", "true");
    await git(receiver, "config", "fetch.pruneTags", "true");
    await git(receiver, "config", "remote.origin.tagOpt", "--tags");
    await git(receiver, "tag", "operator-tag");
    await git(receiver, "update-ref", "refs/remotes/origin/retained", initial);
    const beforeKiB = await objectStorageKiB(receiver);
    const configBefore = await fs.readFile(path.join(receiver, ".git", "config"), "utf8");

    const result = await inspect(receiver, { timeoutMs: 5000 });
    const unrelated = await runCommandWithTimeout(
      ["git", "-C", receiver, "cat-file", "-e", unrelatedBlob],
      { timeoutMs: 5000 },
    );
    expect.soft(result.git).toMatchObject({
      sha: initial,
      upstream: "origin/main",
      upstreamSha,
      ...oneBehind,
    });
    expect
      .soft(resolveUpdateAvailability(result))
      .toMatchObject({ hasGitUpdate: true, gitBehind: 1 });
    expect
      .soft(await git(receiver, "for-each-ref", "--format=%(refname)", "refs/remotes", "refs/tags"))
      .toBe("refs/remotes/origin/main\nrefs/remotes/origin/retained\nrefs/tags/operator-tag");
    expect.soft(unrelated.code).not.toBe(0);
    expect.soft(await objectStorageKiB(receiver)).toBeLessThan(beforeKiB + 32);
    expect(await fs.readFile(path.join(receiver, ".git", "shallow"), "utf8")).toBe(shallowBefore);
    expect(await fs.readFile(path.join(receiver, ".git", "config"), "utf8")).toBe(configBefore);
  }),
);

it(
  "refreshes only the custom destination without a local main branch",
  withRemote(async (source, receiver, initial) => {
    await git(source, "branch", "unrelated");
    await initialize(receiver);
    await git(receiver, "remote", "add", "foo/bar", pathToFileURL(source).href);
    await git(receiver, "config", "remote.foo/bar.fetch", "+refs/heads/*:refs/status/*");
    await git(receiver, "fetch", "--depth=1", "foo/bar", initial);
    await git(receiver, "checkout", "--detach", initial);
    await git(receiver, "branch", "main", initial);
    await git(receiver, "config", "branch.main.remote", "foo/bar");
    await git(receiver, "config", "branch.main.merge", "refs/heads/main");
    await git(receiver, "update-ref", "-d", "refs/heads/main");
    await commit(source, "new main commit");
    const upstreamSha = await git(source, "rev-parse", "HEAD");
    const result = await inspect(receiver, { timeoutMs: 5000 });
    expect(result.git).toMatchObject({ ...oneBehind, upstream: "status/main", upstreamSha });
    expect(
      await git(receiver, "for-each-ref", "--format=%(refname)", "refs/status", "refs/remotes"),
    ).toBe("refs/status/main");
  }),
);

it(
  "honors a non-force fetch mapping into a local branch",
  withRemote(async (source, receiver) => {
    await git(source, "clone", pathToFileURL(source).href, receiver);
    await identify(receiver);
    await git(receiver, "switch", "--create", "protected");
    await commit(receiver, "local protected work");
    const protectedSha = await git(receiver, "rev-parse", "HEAD");
    await git(receiver, "switch", "main");
    await git(receiver, "config", "remote.origin.fetch", "refs/heads/main:refs/heads/protected");
    await commit(source, "divergent remote work");
    expect((await inspect(receiver, { useDetachedDevUpstream: false })).git).toMatchObject(
      failedFetch,
    );
    expect(await git(receiver, "rev-parse", "protected")).toBe(protectedSha);
  }),
);

it.each(["local", "local-detached", "missing"])("does not fetch for a %s upstream", (upstream) =>
  withTestDir({ prefix: "openclaw-status-local-upstream-" }, async (root) => {
    await initialize(root);
    await commit(root, "initial");
    await git(root, "branch", "base");
    await commit(root, "local work");
    if (upstream !== "missing") {
      await git(root, "config", "branch.main.remote", ".");
      await git(root, "config", "branch.main.merge", "refs/heads/base");
    }
    if (upstream === "local-detached") {
      await git(root, "checkout", "--detach");
    }
    const result = await inspect(root);
    expect(result.git).toMatchObject(
      upstream !== "missing"
        ? { upstream: "base", ahead: 1, behind: 0, fetchOk: true }
        : { upstream: null, ahead: null, behind: null, fetchOk: null },
    );
    await expect(fs.stat(path.join(root, ".git", "FETCH_HEAD"))).rejects.toMatchObject({
      code: "ENOENT",
    });
    expect(
      withUpdateInstallStatus({ channel: "dev", autoEnabled: false }, result, true, null, root)
        .install?.git,
    ).toMatchObject(
      upstream !== "missing"
        ? { status: "ahead", commitsAhead: 1 }
        : { status: "unavailable", reason: "no-upstream" },
    );
  }),
);

it.each(["refs/remotes/origin/main", "refs/heads/saved"])(
  "does not report excluded remote data as fresh (%s)",
  (destination) =>
    withRemote(async (source, receiver) => {
      await git(source, "clone", pathToFileURL(source).href, receiver);
      const sha = await git(receiver, "rev-parse", "HEAD");
      await git(receiver, "checkout", "--detach");
      await git(receiver, "update-ref", destination, sha);
      await git(receiver, "config", "remote.origin.fetch", "+refs/heads/main:" + destination);
      await git(receiver, "config", "--add", "remote.origin.fetch", "^refs/heads/main");
      await commit(source, "remote advances");
      expect((await inspect(receiver)).git).toMatchObject(failedFetch);
      expect(await git(receiver, "rev-parse", destination)).toBe(sha);
    })(),
);

it(
  "preserves configured custom tracking ahead of the Dev origin default",
  withRemote(async (source, receiver, currentSha) => {
    await git(source, "switch", "--create", "release");
    await commit(source, "release advances");
    const releaseSha = await git(source, "rev-parse", "HEAD");
    await git(source, "switch", "main");
    await commit(source, "main advances");
    await initialize(receiver);
    await git(receiver, "remote", "add", "origin", pathToFileURL(source).href);
    await git(receiver, "config", "remote.origin.fetch", "+refs/heads/release:refs/status/release");
    await git(receiver, "fetch", "--depth=1", "--no-tags", "origin", currentSha);
    await git(receiver, "checkout", "--detach", currentSha);
    await git(receiver, "config", "branch.main.remote", "origin");
    await git(receiver, "config", "branch.main.merge", "refs/heads/release");
    const result = await inspect(receiver, { timeoutMs: 5000 });
    expect(result.git).toMatchObject({
      sha: currentSha,
      upstream: "status/release",
      upstreamSha: releaseSha,
      ...oneBehind,
    });
  }),
);

it.each([
  ["full", "refs/heads/main", true, false],
  ["missing-full", "refs/heads/main", true, false],
  ["missing-short", "refs/heads/main", true, false],
  ["local", "refs/heads/main", true, true],
  ["excluded", "refs/heads/main", false, false],
  ["ambiguous", "refs/heads/main", false, false],
  ["configured", "refs/heads/main", false, false],
  ["tag-priority", "main", true, true],
  ["tail-nonmatch", "missing", false, false],
  ["abbreviated-excluded", "main", false, false],
  ["object-source", "object", true, true],
  ["wrong-object-format", "wrong", false, false],
  ["at-source", "@", true, false],
] as const)(
  "resolves optional source hints through live Git mappings (%s)",
  (mode, sourceKind, usesHint, selectsCurrent) =>
    withRemote(async (source, root, sha) => {
      await git(source, "clone", "--quiet", source, root);
      await git(root, "checkout", "--detach", sha);
      await git(root, "branch", "-D", "main");
      await git(root, "remote", "add", "team/fork", source);
      const sourceRef =
        sourceKind === "wrong" ? sha + "a".repeat(24) : sourceKind === "object" ? sha : sourceKind;
      await git(root, "config", "remote.team/fork.fetch", "+" + sourceRef + ":refs/status/main");
      if (!mode.startsWith("missing")) {
        await git(root, "update-ref", "refs/status/main", sha);
      }
      if (mode === "local") {
        await git(root, "branch", "saved", sha);
      } else if (mode === "excluded" || mode === "abbreviated-excluded") {
        await git(root, "config", "--add", "remote.team/fork.fetch", "^refs/heads/main");
      } else if (mode === "ambiguous") {
        await git(root, "remote", "add", "other", source);
        await git(root, "config", "remote.other.fetch", "+refs/heads/main:refs/status/main");
      } else if (mode === "configured") {
        await git(root, "config", "branch.main.remote", "origin");
        await git(root, "config", "branch.main.merge", "refs/heads/main");
      }
      if (mode === "tag-priority") {
        await git(source, "tag", "main", sha);
      } else if (mode === "tail-nonmatch") {
        await git(source, "branch", "other/missing", sha);
      }
      await commit(source, "available");
      const target = await git(source, "rev-parse", "HEAD");
      const upstreamRef =
        mode === "local" ? "saved" : mode === "missing-short" ? "status/main" : "refs/status/main";
      const configBefore = await fs.readFile(path.join(root, ".git", "config"));
      const result = await inspect(root, { gitSourceHint: { root, sha, upstreamRef } });
      expect(result.git).toMatchObject({
        upstream: usesHint ? upstreamRef : "origin/main",
        upstreamSource: usesHint ? "receipt" : "tracking",
        upstreamSha: selectsCurrent ? sha : target,
        fetchOk: true,
        ahead: 0,
        behind: selectsCurrent ? 0 : 1,
      });
      expect(await fs.readFile(path.join(root, ".git", "config"))).toEqual(configBefore);
      expect(await git(root, "rev-parse", "HEAD")).toBe(sha);
    })(),
);

it("rejects an ambiguous hexadecimal receipt prefix without interpreting it as a ref", () =>
  withTestDir({ prefix: "openclaw-source-hint-ambiguous-sha-" }, async (root) => {
    await git(root, "init", "--initial-branch=main", "--object-format=sha1");
    const writeObject = async (type: "tree" | "commit", input: string) => {
      const result = await runCommandWithTimeout(
        ["git", "-C", root, "hash-object", "-t", type, "-w", "--stdin"],
        { timeoutMs: 5000, input },
      );
      expect(result.code, result.stderr).toBe(0);
      return result.stdout.trim();
    };
    const tree = await writeObject("tree", "");
    // These two synthetic commits share seven hex digits. No collision search runs in CI.
    const commitWithNonce = (nonce: number) =>
      writeObject(
        "commit",
        `tree ${tree}\nauthor Test <test@openclaw.invalid> 1 +0000\ncommitter Test <test@openclaw.invalid> 1 +0000\n\nambiguity fixture ${nonce}\n`,
      );
    const sha = await commitWithNonce(2465);
    expect(sha).toBe("4c236745f0e4c2f009c8042ce7e712df871bd0de");
    await git(root, "update-ref", "refs/heads/main", sha);
    await git(root, "checkout", "--detach", sha);
    await git(root, "remote", "add", "origin", root);
    await git(root, "remote", "add", "upstream", root);
    const receiptSha = sha.slice(0, 7);
    const inspectReceipt = () =>
      inspect(root, { gitSourceHint: { root, sha: receiptSha, upstreamRef: "upstream/main" } });
    expect((await inspectReceipt()).git).toMatchObject({
      upstream: "upstream/main",
      upstreamSource: "receipt",
    });
    const collision = await commitWithNonce(11791);
    expect(collision).toBe("4c236746ae2c51a39c70d768fe4fe99c426fc830");
    expect(
      (await git(root, "rev-parse", "--disambiguate=" + receiptSha)).split("\n").toSorted(),
    ).toEqual([sha, collision]);
    expect((await inspectReceipt()).git).toMatchObject({
      upstream: "origin/main",
      upstreamSource: "tracking",
    });
  }));
