import { execFileSync, type SpawnSyncOptions } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmdirSync,
  truncateSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { deflateSync } from "node:zlib";
import { afterEach, describe, expect, it, vi } from "vitest";
import { verifySourceWitness, type FrozenSource } from "../../scripts/crabbox-staging-witness.mts";
import type { RunManagedCommandOptions } from "../../scripts/lib/managed-child-process.mts";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";
import { createNestedGitEnv } from "../helpers/temp-repo.js";

const fsck = vi.hoisted(() => ({
  duringCheck: undefined as ((options: RunManagedCommandOptions) => Promise<number>) | undefined,
  older: false,
  timeOut: false,
  checks: [] as Pick<RunManagedCommandOptions, "args" | "timeoutMs">[],
}));

vi.mock("node:child_process", async (importOriginal) => {
  const original = await importOriginal<typeof import("node:child_process")>();
  return {
    ...original,
    spawnSync: (command: string, args: readonly string[], options: SpawnSyncOptions) => {
      const version = args.includes("version");
      if (fsck.older && (version || args.includes("--no-references"))) {
        return {
          status: version ? 0 : 129,
          stdout: Buffer.from(version ? "git version 2.49.0\n" : ""),
        };
      }
      return original.spawnSync(command, args, options);
    },
  };
});

vi.mock("../../scripts/lib/managed-child-process.mts", async (importOriginal) => {
  const original =
    await importOriginal<typeof import("../../scripts/lib/managed-child-process.mts")>();
  return {
    ...original,
    runManagedCommand: (options: RunManagedCommandOptions) => {
      if (options.args?.includes("fsck")) {
        fsck.checks.push({ args: options.args, timeoutMs: options.timeoutMs });
        if (fsck.duringCheck) {
          return fsck.duringCheck(options);
        }
        if (fsck.timeOut) {
          throw Object.assign(new Error("Managed command timed out"), { code: "ETIMEDOUT" });
        }
      }
      return original.runManagedCommand(options);
    },
  };
});

const temporary = useAutoCleanupTempDirTracker(afterEach);
afterEach(() => {
  vi.restoreAllMocks();
  fsck.duringCheck = undefined;
  fsck.timeOut = false;
  fsck.older = false;
  fsck.checks.length = 0;
});

function fixture(bytes = 0) {
  const root = temporary.make("openclaw-staging-witness-");
  const repository = join(root, "witness");
  const payloadRoot = join(root, "payload");
  for (const directory of [repository, payloadRoot]) {
    mkdirSync(directory);
  }
  const env: NodeJS.ProcessEnv = {
    ...createNestedGitEnv(),
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_COUNT: "0",
    GIT_AUTHOR_NAME: "Fixture",
    GIT_AUTHOR_EMAIL: "fixture@example.invalid",
    GIT_COMMITTER_NAME: "Fixture",
    GIT_COMMITTER_EMAIL: "fixture@example.invalid",
  };
  delete env.GIT_CONFIG_PARAMETERS;
  // The fixture checkout hydrates from its local file remote. Verification disables lazy fetch itself.
  delete env.GIT_NO_LAZY_FETCH;
  const git = (...args: string[]) =>
    execFileSync("git", ["-C", repository, ...args], { env, encoding: "utf8" }).trim();
  git("init", "--quiet", "--initial-branch=main", "--template=");
  writeFileSync(join(repository, "history.txt"), "retained history only\n");
  git("add", "history.txt");
  git("-c", "commit.gpgsign=false", "commit", "--quiet", "-m", "retained history");
  const historyBlob = git("rev-parse", "HEAD:history.txt");
  writeFileSync(join(repository, "source.txt"), "witnessed source\n");
  unlinkSync(join(repository, "history.txt"));
  git("add", "source.txt", "history.txt");
  git("-c", "commit.gpgsign=false", "commit", "--quiet", "-m", "witnessed source");
  const source: FrozenSource = {
    files: [{ path: "source.txt", mode: "100644", blob: git("hash-object", "source.txt") }],
    deleted: ["history.txt"],
  };
  if (bytes) {
    const sizing = join(repository, ".git/objects/info/sizing");
    writeFileSync(sizing, "");
    truncateSync(sizing, bytes);
  }
  const witness = {
    gitDir: realpathSync(join(repository, ".git")),
    ref: "refs/heads/main",
    commit: git("rev-parse", "HEAD"),
  };
  const metadataPaths = ["refs/.DS_Store", "refs/heads/.DS_Store"].map((path) =>
    join(witness.gitDir, path),
  );
  const addFinderMetadata = () => {
    for (const path of metadataPaths) {
      writeFileSync(path, Buffer.from([0, 0, 0, 1, 0x42, 0x75, 0x64, 0x31]));
    }
  };
  return {
    git,
    historyBlob,
    metadataPaths,
    addFinderMetadata,
    params: { source, witness, payloadRoot },
    async verify() {
      const result = await verifySourceWitness({ source, witness, payloadRoot });
      expect(result).toMatchObject({ ok: true });
      if (!result.ok) {
        throw new Error("fixture witness must verify");
      }
      if (bytes) {
        expect(fsck.checks[0]?.timeoutMs).toBeGreaterThan(200_000);
      }
      vi.spyOn(Date, "now").mockReturnValue(Date.now() + 121_000);
      await expect(result.revalidate()).resolves.toBeUndefined();
    },
  };
}

describe.skipIf(process.platform === "win32")("Crabbox staging witness object proof", () => {
  it.each([
    [false, false],
    [true, false],
    [false, true],
    [true, true],
  ])("bounds fsck mappings unless configured (window=%s, limit=%s)", async (window, limit) => {
    const f = fixture();
    if (window) {
      f.git("config", "core.packedGitWindowSize", "8m");
    }
    if (limit) {
      f.git("config", "core.packedGitLimit", "64m");
    }
    await f.verify();
    expect(fsck.checks).toHaveLength(1);
    const args = fsck.checks[0]?.args ?? [];
    expect(args.filter((arg) => arg.startsWith("core.packedGit"))).toEqual([
      ...(window ? [] : ["core.packedGitWindowSize=32m"]),
      ...(limit ? [] : ["core.packedGitLimit=256m"]),
    ]);
  });

  it.each([
    ["native", 4 * 1024 ** 3],
    ["older", 0],
  ] as const)(
    "verifies %s Git references with %i extra bytes and refreshes the budget",
    async (git, bytes) => {
      const f = fixture(bytes);
      if (git === "native") {
        f.addFinderMetadata();
        await f.verify();
        expect(f.metadataPaths.map((path) => existsSync(path))).toEqual([true, true]);
        return;
      }
      const version = /^git version (\d+)\.(\d+)/u.exec(f.git("version"));
      fsck.older = true;

      await f.verify();
      if (
        version &&
        (Number(version[1]) > 2 || (Number(version[1]) === 2 && Number(version[2]) >= 50))
      ) {
        f.addFinderMetadata();
        expect(await verifySourceWitness(f.params)).toMatchObject({
          ok: false,
          reason: expect.stringContaining("reference database has errors"),
        });
      }
    },
  );

  it.each([false, true])(
    "requires local source blobs in a partial clone (available=%s)",
    async (available) => {
      const f = fixture();
      const partial = join(f.params.payloadRoot, "..", "partial");
      f.git("config", "uploadpack.allowFilter", "true");
      f.git(
        "clone",
        "--filter=blob:none",
        "--no-checkout",
        pathToFileURL(f.params.witness.gitDir).href,
        partial,
      );
      const git = (...args: string[]) => f.git("-C", partial, ...args);
      if (available) {
        git("checkout", "--quiet", "main");
      }
      git("remote", "set-url", "origin", pathToFileURL(join(partial, "unavailable-origin")).href);
      expect(git("config", "--bool", "remote.origin.promisor")).toBe("true");
      const missing = () =>
        git("--no-lazy-fetch", "rev-list", "--objects", "--missing=print", "HEAD");
      const before = missing();
      expect(before).toContain(`?${f.historyBlob}`);
      const result = await verifySourceWitness({
        ...f.params,
        witness: { ...f.params.witness, gitDir: join(partial, ".git") },
      });
      if (available) {
        expect(result).toMatchObject({ ok: true });
        if (result.ok) {
          await expect(result.revalidate()).resolves.toBeUndefined();
        }
      } else {
        expect(result).toMatchObject({ ok: false });
      }
      expect(missing()).toBe(before);
    },
  );

  it("lets Git assess an unchanged pack path in a loose object store", async () => {
    const f = fixture();
    const pack = join(f.params.witness.gitDir, "objects", "pack");
    rmdirSync(pack);
    const absent = await verifySourceWitness(f.params);
    expect(absent.ok).toBe(true);
    writeFileSync(pack, "unchanged");
    if (absent.ok) {
      await expect(absent.revalidate()).rejects.toThrow("source witness changed");
    }
    await verifySourceWitness(f.params);
    expect(fsck.checks).toHaveLength(2);
  });

  it.each([
    { directory: "objects/pack", unjoined: false },
    { directory: "objects/pack", unjoined: true },
    { directory: "objects", unjoined: false },
    { directory: ".", unjoined: false },
  ])(
    "stops obsolete fsck and preserves staged files when $directory is replaced (unjoined=$unjoined)",
    async ({ directory, unjoined }) => {
      const f = fixture();
      const draft = join(f.params.payloadRoot, "draft.txt");
      writeFileSync(draft, "pending");
      const caller = new AbortController();
      const failure = Object.assign(new Error("managed command aborted"), {
        code: "ABORT_ERR",
        processTreeState: unjoined ? "indeterminate" : "terminated",
      });
      vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
      try {
        fsck.duringCheck = async ({ signal }) => {
          vi.advanceTimersByTime(2_000);
          expect(signal?.aborted).toBe(false);
          const replaced = join(f.params.witness.gitDir, directory);
          renameSync(replaced, join(f.params.payloadRoot, "replaced-storage"));
          mkdirSync(replaced);
          vi.advanceTimersByTime(2_000);
          expect(signal?.aborted).toBe(true);
          throw failure;
        };
        const result = await verifySourceWitness({ ...f.params, signal: caller.signal });
        expect(result).toMatchObject(
          unjoined
            ? { ok: false, unjoined: true, error: failure }
            : { ok: false, reason: expect.stringContaining("source witness changed") },
        );
        expect(caller.signal.aborted).toBe(false);
        expect(existsSync(draft)).toBe(true);
        expect(vi.getTimerCount()).toBe(0);
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it("accepts Git pack timestamp refreshes but rejects changed object content", async () => {
    const f = fixture();
    f.git("-c", "pack.compression=0", "repack", "-ad", "--window=0");
    const directory = join(f.params.witness.gitDir, "objects/pack");
    const pack = join(
      directory,
      readdirSync(directory).find((name) => name.endsWith(".pack"))!,
    );
    const original = await vi.importActual<
      typeof import("../../scripts/lib/managed-child-process.mts")
    >("../../scripts/lib/managed-child-process.mts");
    const refresh = () => {
      const now = new Date(Date.now() + 60_000);
      utimesSync(pack, now, now);
    };
    fsck.duringCheck = (options) => {
      const pending = original.runManagedCommand(options);
      refresh();
      f.git("branch", "--track", "other-session", "main");
      return pending;
    };
    const result = await verifySourceWitness(f.params);
    expect(result).toMatchObject({ ok: true });
    if (!result.ok) {
      throw new Error("fixture source must be preserved");
    }
    refresh();
    await expect(result.revalidate()).resolves.toBeUndefined();
    f.git("config", "fsck.missingEmail", "ignore");
    await expect(result.revalidate()).rejects.toThrow(
      "configuration that prevents independent local verification",
    );
    f.git("config", "--unset", "fsck.missingEmail");
    const bytes = readFileSync(pack);
    const encoded = deflateSync(Buffer.from("witnessed source\n"), { level: 0 });
    const replacement = deflateSync(Buffer.from("corrupted source\n"), { level: 0 });
    const offset = bytes.indexOf(encoded);
    expect(offset).toBeGreaterThanOrEqual(0);
    expect(replacement.length).toBe(encoded.length);
    replacement.copy(bytes, offset);
    chmodSync(pack, 0o644);
    writeFileSync(pack, bytes);
    chmodSync(pack, 0o444);
    await expect(result.revalidate()).rejects.toThrow("raw object identity mismatch");
  });
  it.each([
    ["missing history", "missing, corrupt, or unconnected objects"],
    ["timeout", "exceeded its work budget"],
  ] as const)("classifies %s without permitting disposal", async (failure, reason) => {
    const f = fixture();
    if (failure === "timeout") {
      fsck.timeOut = true;
    } else {
      unlinkSync(
        join(f.params.witness.gitDir, "objects", f.historyBlob.slice(0, 2), f.historyBlob.slice(2)),
      );
    }
    const result = await verifySourceWitness(f.params);
    expect(result).toMatchObject({ ok: false, reason: expect.stringContaining(reason) });
    if (failure === "timeout" && !result.ok) {
      expect(result.reason).not.toContain("fsck");
    }
  });
});
