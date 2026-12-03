import fs from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  awaitGateBeforeSettlement,
  createDeferred,
  withinTest,
} from "../../../test/helpers/promise.js";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import * as gitExec from "../../infra/git-exec.js";
import * as execRunner from "../../process/exec-runner.js";
import * as commandExec from "../../process/exec.js";
import { resolveWorktreeBase as resolveBase } from "./base-ref.js";
import { estimateWorktreeCheckoutTransitionBytes, estimateWorktreeGitBytes } from "./capacity.js";
import { git, initializeGitFixture } from "./git-fixture.test-support.js";
import { runGit } from "./git.js";
import { hydrateCommitObjects } from "./object-hydration.js";

describe("worktree Git size estimates", () => {
  const tempDirs = useAutoCleanupTempDirTracker(afterEach);

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  async function expectMissing(clone: string, objects: string[]) {
    for (const object of objects) {
      await expect(runGit(clone, ["cat-file", "-e", object])).resolves.toMatchObject({ code: 1 });
    }
  }

  async function partialClone() {
    const root = tempDirs.make("openclaw-partial-worktree-");
    const source = await initializeGitFixture(root, "source", "base.txt", "base\n");
    const origin = path.join(root, "origin.git");
    const clone = path.join(root, "clone");
    await git(root, "clone", "--bare", source, origin);
    await git(origin, "config", "uploadpack.allowFilter", "true");
    await git(origin, "config", "uploadpack.allowAnySHA1InWant", "true");
    await git(root, "clone", "--filter=blob:none", pathToFileURL(origin).href, clone);
    await fs.writeFile(path.join(source, "small.txt"), "small\n");
    await fs.writeFile(path.join(source, "large.txt"), "x".repeat(5000));
    await git(source, "add", ".");
    await git(source, "commit", "-m", "add absent blobs");
    await git(source, "push", origin, "main");
    await git(clone, "fetch", "origin");
    const commit = await git(clone, "rev-parse", "origin/main");
    vi.stubEnv("GIT_NO_LAZY_FETCH", "1");
    const missing = (await git(clone, "rev-list", "--objects", "--missing=print", commit))
      .split("\n")
      .filter((line) => line.startsWith("?"))
      .map((line) => line.slice(1));
    expect(missing).toHaveLength(2);
    // The production executor inherits this guard, so old objectsize cannot hydrate the fixture.
    await expectMissing(clone, [missing[0]!]);
    return { root, source, origin, clone, commit, missing };
  }

  it("reuses unchanged blob sizes when a complete commit advances", async () => {
    const root = tempDirs.make("openclaw-complete-worktree-");
    const repo = await initializeGitFixture(root, "repo", "base.txt", "base\n");
    const commands = vi.spyOn(commandExec, "runCommandBuffered");
    const calls = (arg: string) => commands.mock.calls.filter(([argv]) => argv.includes(arg));
    await expect(estimateWorktreeGitBytes(repo, "HEAD")).resolves.toBe(4096);
    expect(calls("--missing=print")).toHaveLength(0);
    await fs.writeFile(path.join(repo, "large.txt"), "x".repeat(5000));
    await git(repo, "add", ".");
    await git(repo, "commit", "-m", "advance complete base");
    await expect(estimateWorktreeGitBytes(repo, "HEAD")).resolves.toBe(12_288);

    expect(calls("--format=%(objectsize)")).toHaveLength(1);
    expect(calls("--missing=print")).toHaveLength(1);
  });

  it("uses Git 2.34 tree sizes when formatted ls-tree is unavailable", async () => {
    const root = tempDirs.make("openclaw-legacy-tree-size-");
    const repo = await initializeGitFixture(root, "repo", "base.txt", "base\n");
    const run = commandExec.runCommandBuffered;
    const commands = vi
      .spyOn(commandExec, "runCommandBuffered")
      .mockImplementation(async (argv, options) => {
        if (argv.includes("--format=%(objectsize)")) {
          return {
            stdout: Buffer.alloc(0),
            stderr: Buffer.from("unbekannte Option"),
            code: 129,
            signal: null,
            killed: false,
            termination: "exit",
          };
        }
        return await run(argv, options);
      });

    await expect(estimateWorktreeGitBytes(repo, "HEAD")).resolves.toBe(4096);
    expect(commands.mock.calls.some(([argv]) => argv.includes("-l") && argv.includes("-z"))).toBe(
      true,
    );
  });

  it.each([
    Buffer.from("100644 blob 0123456789012345678901234567890123456789       4\tsecret"),
    Buffer.from("100644 blob invalid       4\tsecret\0"),
    Buffer.from("\0"),
  ])("rejects a malformed Git 2.34 tree inventory without disclosing it", async (stdout) => {
    const root = tempDirs.make("openclaw-invalid-legacy-tree-size-");
    const repo = await initializeGitFixture(root, "repo", "base.txt", "base\n");
    const run = commandExec.runCommandBuffered;
    vi.spyOn(commandExec, "runCommandBuffered").mockImplementation(async (argv, options) => {
      if (!argv.includes("ls-tree")) {
        return await run(argv, options);
      }
      return {
        stdout: argv.includes("--format=%(objectsize)") ? Buffer.alloc(0) : Buffer.from(stdout),
        stderr: Buffer.alloc(0),
        code: argv.includes("--format=%(objectsize)") ? 129 : 0,
        signal: null,
        killed: false,
        termination: "exit",
      };
    });

    const error = await estimateWorktreeGitBytes(repo, "HEAD").catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain("Git tree inventory");
    expect((error as Error).message).not.toContain("secret");
  });

  it.each(["blob", "commit"])("sizes the target when a cached %s is gone", async (missing) => {
    const root = tempDirs.make("openclaw-collected-checkout-size-");
    const repo = await initializeGitFixture(root, "repo", "old.txt", "x".repeat(5000));
    const oldCommit = await git(repo, "rev-parse", "HEAD");
    const oldBlob = await git(repo, "rev-parse", "HEAD:old.txt");
    const origin = path.join(root, "origin.git");
    await git(root, "clone", "--bare", repo, origin);
    await git(repo, "remote", "add", "origin", origin);
    await git(repo, "config", "remote.origin.promisor", "true");
    await expect(estimateWorktreeGitBytes(repo, "HEAD")).resolves.toBe(8192);

    await git(repo, "rm", "old.txt");
    await fs.writeFile(path.join(repo, "new.txt"), "new\n");
    await git(repo, "add", "new.txt");
    const tree = await git(repo, "write-tree");
    const target = await git(repo, "commit-tree", tree, "-m", "replace source history");
    await git(repo, "update-ref", "refs/heads/main", target);
    const object = missing === "blob" ? oldBlob : oldCommit;
    await fs.unlink(path.join(repo, ".git", "objects", object.slice(0, 2), object.slice(2)));
    const commands = vi.spyOn(gitExec, "executeGitCommandBytes");

    await expect(estimateWorktreeGitBytes(repo, "HEAD")).resolves.toBe(4096);
    expect(commands.mock.calls.filter(([, args]) => args[0] === "fetch")).toHaveLength(0);
  });

  it("hydrates a partial-clone default before advancing the local branch", async () => {
    const { clone, commit } = await partialClone();
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    const objects = vi.spyOn(commandExec, "runCommandBuffered");
    const selected = await resolveBase(clone, undefined, undefined, undefined, "fast-forward");
    expect(selected.commit).toBe(commit);
    expect(await git(clone, "rev-parse", "main")).toBe(commit);
    expect(await fs.readFile(path.join(clone, "large.txt"), "utf8")).toBe("x".repeat(5000));
    const scans = () => objects.mock.calls.filter(([argv]) => argv.includes("--missing=print"));
    expect(scans()).toHaveLength(1);
    clock.mockReturnValue(now + 30_000);
    expect((await resolveBase(clone)).commit).toBe(commit);
    expect(scans()).toHaveLength(1);
  });

  it("hydrates missing contents with 20,000 unrelated repository config entries", async () => {
    const { clone, commit, missing } = await partialClone();
    const common = path.join(path.dirname(clone), process.platform === "win32" ? "meta" : "meta ");
    await git(clone, "init", "--template=", `--separate-git-dir=${common}`);
    await fs.appendFile(
      path.join(common, "config"),
      Array.from(
        { length: 10_000 },
        (_, index) =>
          `[branch "session-${index}"]\nremote = origin\n[remote "unused-${index}"]\nurl = https://example.invalid/repository.git\n`,
      ).join(""),
    );
    await hydrateCommitObjects(clone, commit, missing);
    for (const object of missing) {
      await expect(runGit(clone, ["cat-file", "-e", object])).resolves.toMatchObject({ code: 0 });
    }
    expect(await estimateWorktreeGitBytes(clone, commit)).toBe(16_384);
  });

  it("preserves admitted caller ownership config through text and buffered sizing without changing defaults", async () => {
    const root = tempDirs.make("openclaw-capacity-caller-git-");
    const repo = await initializeGitFixture(root, "repo", "README.md", "capacity\n");
    vi.stubEnv("GIT_TEST_ASSUME_DIFFERENT_OWNER", "1");
    vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1");
    vi.stubEnv("GIT_CONFIG_GLOBAL", gitExec.gitNullConfigPath());
    vi.stubEnv("GIT_CONFIG_COUNT", "1");
    vi.stubEnv("GIT_CONFIG_KEY_0", "safe.directory");
    vi.stubEnv("GIT_CONFIG_VALUE_0", await fs.realpath(repo));
    // Managed Git intentionally replaces caller config with its hook/fsmonitor policy.
    await expect(estimateWorktreeGitBytes(repo, "HEAD")).rejects.toThrow("dubious ownership");
    const pending = estimateWorktreeGitBytes(repo, "HEAD", {
      git: {
        text: gitExec.executeGitCommandBytes,
        buffered: gitExec.executeGitCommandBuffered,
      },
    });
    // Later caller changes must not replace the environment captured at admission.
    vi.stubEnv("GIT_CONFIG_VALUE_0", path.join(root, "not-the-repository"));
    await expect(pending).resolves.toBe(4096);
    await expect(estimateWorktreeGitBytes(repo, "HEAD")).rejects.toThrow("dubious ownership");
  });

  it.each(["remote promisor", "partialclone extension"])(
    "prefetches missing blobs once from the %s and skips fetching local objects",
    async (remoteConfig) => {
      const { clone, commit, missing } = await partialClone();
      if (remoteConfig === "partialclone extension") {
        await git(clone, "config", "extensions.partialclone", "origin");
        await git(clone, "config", "--unset", "remote.origin.promisor");
      }
      const commandSpy = vi.spyOn(gitExec, "executeGitCommandBytes");
      const runBuffered = commandExec.runCommandBuffered;
      const censusBytes: number[] = [];
      const bufferedSpy = vi
        .spyOn(commandExec, "runCommandBuffered")
        .mockImplementation(async (argv, options) => {
          // Older Git ignores GIT_NO_LAZY_FETCH; transport denial must still prevent per-blob fetches.
          const executionOptions = argv.includes("ls-tree")
            ? { ...options, env: { ...options?.env, GIT_NO_LAZY_FETCH: "0" } }
            : options;
          const result = await runBuffered(argv, executionOptions);
          if (argv.includes("--missing=print")) {
            censusBytes.push(result.stdout.byteLength);
          }
          return result;
        });
      const packetTrace = path.join(clone, "hydrate-packets.log");
      vi.stubEnv("GIT_TRACE_PACKET", packetTrace);
      const objects = async () =>
        (await git(clone, "cat-file", "--batch-all-objects", "--batch-check=%(objectname)")).split(
          "\n",
        );
      const objectsBefore = new Set(await objects());
      const configBefore = await fs.readFile(path.join(clone, ".git", "config"), "utf8");
      const refsBefore = await git(clone, "show-ref");
      const fetchHeadBefore = await fs.readFile(path.join(clone, ".git", "FETCH_HEAD"), "utf8");
      await expect(estimateWorktreeGitBytes(clone, commit)).resolves.toBe(16_384);
      const packets = await fs.readFile(packetTrace, "utf8");
      expect(packets).not.toMatch(/>\s+have [0-9a-f]{40}/u);
      expect(
        new Set([...packets.matchAll(/>\s+want ([0-9a-f]{40})/gu)].map((match) => match[1])),
      ).toEqual(new Set(missing));
      expect(new Set((await objects()).filter((oid) => !objectsBefore.has(oid)))).toEqual(
        new Set(missing),
      );
      expect(await fs.readFile(path.join(clone, ".git", "config"), "utf8")).toBe(configBefore);
      expect(await git(clone, "show-ref")).toBe(refsBefore);
      expect(await fs.readFile(path.join(clone, ".git", "FETCH_HEAD"), "utf8")).toBe(
        fetchHeadBefore,
      );
      const fetches = commandSpy.mock.calls.filter(([, args]) => args[0] === "fetch");
      expect(fetches).toHaveLength(1);
      // Promisor membership scans every promised pack, even with --max-count=1.
      // Creation needs the selected tree's contents, not snapshot retirement proof.
      expect(
        commandSpy.mock.calls.filter(([, args]) => args.includes("--missing=allow-promisor")),
      ).toHaveLength(0);
      expect(fetches[0]?.[1]).toContain("--no-auto-maintenance");
      const fetchOptions = fetches[0]?.[2];
      expect(fetchOptions?.timeoutMs).toBe(300_000);
      const input = fetchOptions?.input;
      expect(typeof input === "string" ? input : Buffer.from(input ?? []).toString("utf8")).toBe(
        `${missing.join("\n")}\n`,
      );
      const sizeAttempts = bufferedSpy.mock.calls.filter(
        ([argv]) => argv[0] === "git" && argv.includes("--format=%(objectsize)"),
      );
      expect(sizeAttempts).toHaveLength(2);
      expect(sizeAttempts[0]?.[1]?.env?.GIT_NO_LAZY_FETCH).toBe("1");
      // The worker boundary carries only missing IDs, not the complete checkout inventory.
      expect(censusBytes).toEqual([missing.reduce((bytes, oid) => bytes + oid.length + 2, 0)]);
      commandSpy.mockClear();
      await expect(estimateWorktreeGitBytes(clone, commit)).resolves.toBe(16_384);
      expect(commandSpy.mock.calls.filter(([, args]) => args[0] === "fetch").length).toBe(0);
      // Another preparation can finish after this caller captured its missing-object inventory.
      await fs.writeFile(packetTrace, "");
      await hydrateCommitObjects(clone, commit, missing);
      expect(await fs.readFile(packetTrace, "utf8")).not.toMatch(/>\s+want [0-9a-f]{40}/u);
    },
  );

  it("hydrates without reading unrelated ref tips or starting auto-maintenance", async () => {
    const { root, clone, commit } = await partialClone();
    const tree = await git(clone, "rev-parse", `${commit}^{tree}`);
    // Clones do not inherit the fixture's repo-local identity; CI has no global one.
    await git(clone, "config", "user.name", "OpenClaw Test");
    await git(clone, "config", "user.email", "openclaw-test@example.invalid");
    const unrelated = await git(clone, "commit-tree", tree, "-m", "unrelated session");
    await git(clone, "update-ref", "refs/heads/unrelated", unrelated);
    const packed = await runGit(clone, ["pack-objects", ".git/objects/pack/pack"], {
      input: `${unrelated}\n`,
    });
    expect(packed.code).toBe(0);
    await fs.unlink(path.join(clone, ".git/objects", unrelated.slice(0, 2), unrelated.slice(2)));
    const packAccess = path.join(root, "hydrate-pack-access.log");
    vi.stubEnv("GIT_TRACE_PACK_ACCESS", packAccess);
    const traceDir = path.join(root, "hydrate-trace2");
    await fs.mkdir(traceDir);
    // A directory target gives one event file per Git process, so nothing interleaves.
    vi.stubEnv("GIT_TRACE2_EVENT", traceDir);
    await expect(estimateWorktreeGitBytes(clone, commit)).resolves.toBe(16_384);
    expect(await fs.readFile(packAccess, "utf8")).not.toContain(
      `pack-${packed.stdout.trim()}.pack`,
    );
    const events = (
      await Promise.all(
        (await fs.readdir(traceDir)).map(async (name) =>
          (await fs.readFile(path.join(traceDir, name), "utf8"))
            .split("\n")
            .filter((line) => line.length > 0)
            .map(
              (line) =>
                JSON.parse(line) as { event: string; sid: string; name?: string; argv?: string[] },
            ),
        ),
      )
    ).flat();
    const fetchSid = events.find(
      (event) => event.event === "cmd_name" && event.name === "fetch",
    )?.sid;
    expect(fetchSid).toBeTruthy();
    const spawned = events
      .filter((event) => event.event === "child_start" && event.sid.startsWith(fetchSid ?? ""))
      .map((event) => event.argv ?? []);
    // The transfer itself still happens inside the fetch; only the maintenance child must go.
    expect(spawned.some((argv) => argv.includes("index-pack"))).toBe(true);
    expect(spawned.filter((argv) => argv[1] === "maintenance" || argv[1] === "gc")).toEqual([]);
  });

  it("hydrates missing objects while a shared ref writer is held", async ({ signal }) => {
    const { clone, commit, missing } = await partialClone();
    const refs = await git(clone, "show-ref");
    const started = createDeferred();
    const release = createDeferred();
    const held = gitExec.enqueueGitRefMutation(clone, ".git", async () => {
      started.resolve();
      await release.promise;
    });
    await started.promise;
    const pending = estimateWorktreeGitBytes(clone, commit);
    try {
      await expect(withinTest(pending, signal)).resolves.toBe(16_384);
      for (const object of missing) {
        expect((await runGit(clone, ["cat-file", "-e", object])).code).toBe(0);
      }
      expect(await git(clone, "show-ref")).toBe(refs);
    } finally {
      release.resolve();
      await Promise.allSettled([held, pending]);
    }
  });

  it.each(["cancel", "revoke"] as const)(
    "honors %s before fetching through the transport queue",
    async (action) => {
      const { clone, commit, missing } = await partialClone();
      const started = createDeferred();
      const release = createDeferred();
      const discovered = createDeferred();
      let held: Promise<void> | undefined;
      const enqueue = gitExec.enqueueGitRefMutation;
      vi.spyOn(gitExec, "enqueueGitRefMutation").mockImplementation(async (...args) => {
        held ??= enqueue(args[0], args[1], async () => {
          started.resolve();
          await release.promise;
        });
        await started.promise;
        const queued = enqueue(...args);
        discovered.resolve();
        return queued;
      });
      const controller = new AbortController();
      const revoked = new Error("hydration authority revoked");
      const authority = new AbortController();
      const pending = estimateWorktreeGitBytes(clone, commit, {
        signal: controller.signal,
        assertCurrent: () => authority.signal.throwIfAborted(),
      });
      try {
        await awaitGateBeforeSettlement(
          discovered.promise,
          pending,
          "hydration bypassed the queued ref writer",
        );
        await expectMissing(clone, missing);
        const rejected = expect(pending).rejects.toThrow(revoked.message);
        (action === "cancel" ? controller : authority).abort(revoked);
        release.resolve();
        await rejected;
        await expectMissing(clone, missing);
      } finally {
        release.resolve();
        await Promise.allSettled([held, pending]);
      }
    },
  );

  it("hydrates both the source and destination when the overlay deletes missing source blobs", async () => {
    const { root, source, origin } = await partialClone();
    const base = await git(source, "rev-parse", "HEAD");
    await git(source, "rm", "base.txt", "large.txt");
    await git(source, "commit", "-m", "remove source blobs from overlay");
    await git(source, "push", origin, "main");
    const target = await git(source, "rev-parse", "HEAD");
    const clone = path.join(root, "without-checkout");
    await git(
      root,
      "clone",
      "--filter=blob:none",
      "--no-checkout",
      pathToFileURL(origin).href,
      clone,
    );
    const deleted = await git(source, "rev-parse", `${base}:large.txt`);
    await expect(runGit(clone, ["cat-file", "-e", deleted])).resolves.toMatchObject({ code: 1 });

    await expect(estimateWorktreeCheckoutTransitionBytes(clone, base, target)).resolves.toEqual({
      targetBytes: 4096,
      changedBytes: 0,
      requiresFullCheckout: false,
    });

    await expect(runGit(clone, ["cat-file", "-e", deleted])).resolves.toMatchObject({ code: 0 });
    await expect(estimateWorktreeCheckoutTransitionBytes(clone, target, target)).resolves.toEqual({
      targetBytes: 4096,
      changedBytes: 0,
      requiresFullCheckout: false,
    });
  });

  it("recovers a transient missing-object fetch before estimating the checkout", async () => {
    const { clone, commit, missing } = await partialClone();
    const run = execRunner.runCommandBuffersWithTimeout;
    let attempts = 0;
    vi.spyOn(execRunner, "runCommandBuffersWithTimeout").mockImplementation((argv, options) => {
      if (argv.includes("fetch") && ++attempts === 1) {
        return Promise.resolve({
          stdout: Buffer.alloc(0),
          stderr: Buffer.from("error: origin did not send all necessary objects\n"),
          code: 1,
          signal: null,
          killed: false,
          termination: "exit",
          windowsEncoding: null,
        });
      }
      return run(argv, options);
    });

    await expect(estimateWorktreeGitBytes(clone, commit)).resolves.toBe(16_384);
    expect(attempts).toBe(2);
    for (const object of missing) {
      await expect(runGit(clone, ["cat-file", "-e", object])).resolves.toMatchObject({ code: 0 });
    }
  });

  it("budgets each changed destination path with raw names and without credit for source deletions", async () => {
    const { source } = await partialClone();
    const base = await git(source, "rev-parse", "HEAD");
    await expect(estimateWorktreeGitBytes(source, base)).resolves.toBe(16_384);
    await git(source, "rm", "base.txt");
    await fs.writeFile(path.join(source, "small.txt"), "y".repeat(5000));
    await fs.writeFile(path.join(source, "copy-a.txt"), "same\n");
    await fs.writeFile(path.join(source, "copy-b.txt"), "same\n");
    const renamed = process.platform === "win32" ? "é space.txt" : "é space\nname.txt";
    await git(source, "mv", "large.txt", renamed);
    await git(source, "add", ".");
    await git(source, "commit", "-m", "overlay with duplicate blobs and unusual path");
    const target = await git(source, "rev-parse", "HEAD");
    const commands = vi.spyOn(commandExec, "runCommandBuffered");

    await expect(estimateWorktreeCheckoutTransitionBytes(source, base, target)).resolves.toEqual({
      targetBytes: 24_576,
      changedBytes: 24_576,
      requiresFullCheckout: false,
    });
    expect(commands.mock.calls.filter(([argv]) => argv.includes("diff-tree"))).toHaveLength(1);
  });

  it.each([".gitattributes", "nested/.gitattributes"])(
    "budgets the full target when changing %s requires rematerializing unchanged files",
    async (attributesPath) => {
      const { source, commit } = await partialClone();
      await estimateWorktreeGitBytes(source, commit);
      await fs.mkdir(path.dirname(path.join(source, attributesPath)), { recursive: true });
      await fs.writeFile(path.join(source, attributesPath), "*.txt text eol=crlf\n");
      await git(source, "add", attributesPath);
      await git(source, "commit", "-m", "change checkout attributes");
      const target = await git(source, "rev-parse", "HEAD");

      await expect(
        estimateWorktreeCheckoutTransitionBytes(source, commit, target),
      ).resolves.toEqual({
        targetBytes: 20_480,
        changedBytes: 20_480,
        requiresFullCheckout: true,
      });
      await expect(
        estimateWorktreeCheckoutTransitionBytes(source, target, commit),
      ).resolves.toEqual({
        targetBytes: 16_384,
        changedBytes: 16_384,
        requiresFullCheckout: true,
      });
    },
  );

  it.each(["refs/replace/", "refs/size-replacements/"])(
    "does not reuse byte totals across effective replacements in %s",
    async (namespace) => {
      const { source, commit } = await partialClone();
      const options = { preparationKey: "creation-cohort" };
      await expect(estimateWorktreeGitBytes(source, commit, options)).resolves.toBe(16_384);
      vi.stubEnv("GIT_REPLACE_REF_BASE", namespace);
      const original = await git(source, "rev-parse", `${commit}:base.txt`);
      const replacementPath = path.join(source, "replacement.txt");
      await fs.writeFile(replacementPath, "r".repeat(20_000));
      const replacement = await git(source, "hash-object", "-w", replacementPath);
      await git(source, "replace", original, replacement);

      await expect(estimateWorktreeGitBytes(source, commit, options)).resolves.toBe(32_768);
      await git(source, "replace", "-d", original);
      await expect(estimateWorktreeGitBytes(source, commit, options)).resolves.toBe(16_384);
    },
  );

  it.each([undefined, "creation-cohort"])(
    "rechecks missing objects after preparation %s",
    async (preparationKey) => {
      const { source, commit } = await partialClone();
      await expect(estimateWorktreeGitBytes(source, commit, { preparationKey })).resolves.toBe(
        16_384,
      );
      const blob = await git(source, "rev-parse", `${commit}:large.txt`);
      await fs.unlink(path.join(source, ".git", "objects", blob.slice(0, 2), blob.slice(2)));

      await expect(
        estimateWorktreeGitBytes(source, commit, {
          preparationKey: preparationKey ? "next-cohort" : undefined,
        }),
      ).rejects.toThrow(
        `Repository is missing 1 objects for ${commit}; fetch or repair the clone.`,
      );
    },
  );

  it("explains missing objects when no promisor remote can repair the clone", async () => {
    const { clone, commit } = await partialClone();
    await git(clone, "config", "--unset", "remote.origin.promisor");
    const commandSpy = vi.spyOn(gitExec, "executeGitCommandBytes");
    await expect(estimateWorktreeGitBytes(clone, commit)).rejects.toThrow(
      `Repository is missing 2 objects for ${commit}; fetch or repair the clone.`,
    );
    expect(commandSpy.mock.calls.filter(([, args]) => args[0] === "fetch").length).toBe(0);
  });
});
