import fsSync, { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { resolveExistingPreferredOpenClawTmpDir } from "../infra/tmp-openclaw-dir.js";
import { CORE_HEALTH_CHECKS } from "./doctor-core-checks.js";

const check = CORE_HEALTH_CHECKS.find(
  (entry) => entry.id === "core/doctor/session-archive-read-cache",
)!;

vi.mock("../infra/tmp-openclaw-dir.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../infra/tmp-openclaw-dir.js")>()),
  resolveExistingPreferredOpenClawTmpDir: vi.fn(),
}));
const ctx = {
  mode: "fix" as const,
  cfg: {},
  env: {} as NodeJS.ProcessEnv,
  runtime: { log() {}, error() {}, exit() {} },
};
const name = "0123456789abcdef0123456789abcdef-10-1700000000000.jsonl";
let root: string;
let cache: string;
beforeEach(async () => {
  root = await fs.mkdtemp(path.join(tmpdir(), "archive-cache-"));
  cache = path.join(root, "session-archive-read-cache");
  vi.mocked(resolveExistingPreferredOpenClawTmpDir).mockReturnValue(root);
  await fs.mkdir(cache);
  await fs.writeFile(path.join(cache, name), "plaintext");
});
afterEach(async () => {
  vi.restoreAllMocks();
  await fs.rm(root, { recursive: true, force: true });
});
it("reports without deleting, repairs, and stays clean on a second run", async () => {
  expect(await check.detect({ ...ctx, mode: "lint" })).toMatchObject([
    { message: expect.stringContaining("9 bytes") },
  ]);
  await check.repair!({ ...ctx, dryRun: true }, []);
  expect(await fs.readFile(path.join(cache, name), "utf8")).toBe("plaintext");
  await fs.writeFile(
    path.join(cache, name + ".123.01234567-89ab-cdef-0123-456789abcdef.tmp"),
    "partial",
  );
  await check.repair!(ctx, []);
  await expect(fs.stat(cache)).rejects.toMatchObject({ code: "ENOENT" });
  expect(await check.detect(ctx)).toEqual([]);
});
it("leaves unrelated files, directories, and file symlinks alone", async () => {
  await fs.writeFile(path.join(cache, "notes.txt"), "keep");
  await fs.mkdir(path.join(cache, name.replace("-10-", "-12-")));
  await fs.symlink(path.join(cache, "notes.txt"), path.join(cache, name.replace("-10-", "-11-")));
  await check.repair!(ctx, []);
  expect((await fs.readdir(cache)).toSorted()).toEqual(
    [name.replace("-10-", "-12-"), name.replace("-10-", "-11-"), "notes.txt"].toSorted(),
  );
  expect(await check.detect(ctx)).toMatchObject([
    { message: expect.stringContaining("4 bytes in 3 entries") },
  ]);
});
it.each(process.getuid ? ["symlink", "foreign owner"] : ["symlink"])(
  "refuses a %s directory",
  async (kind) => {
    if (kind === "symlink") {
      await fs.rename(cache, path.join(root, "target"));
      await fs.symlink(path.join(root, "target"), cache, "dir");
    } else {
      vi.spyOn(process, "getuid").mockReturnValue(process.getuid!() + 1);
    }
    expect(await check.detect(ctx)).toMatchObject([
      { message: expect.stringContaining("Refusing") },
    ]);
    expect(await check.repair!(ctx, [])).toMatchObject({
      changes: [],
      warnings: [expect.stringContaining("Refusing")],
    });
    expect(await fs.readFile(path.join(cache, name), "utf8")).toBe("plaintext");
  },
);

it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
  "reports files left after a refused unlink without failing repair",
  async () => {
    await fs.chmod(cache, 0o500);
    try {
      expect(await check.repair!(ctx, [])).toMatchObject({
        changes: [],
        warnings: [expect.any(String)],
      });
      expect(await check.detect(ctx)).toMatchObject([
        { message: expect.stringContaining("9 bytes") },
      ]);
    } finally {
      await fs.chmod(cache, 0o700);
    }
  },
);

it("preserves shared host cache when OPENCLAW_STATE_DIR scopes doctor to an isolated state", async () => {
  const isolatedState = await fs.mkdtemp(path.join(tmpdir(), "isolated-state-"));
  try {
    const scopedCtx = { ...ctx, env: { OPENCLAW_STATE_DIR: isolatedState } };
    expect(await check.detect({ ...scopedCtx, mode: "lint" })).toEqual([]);
    expect(await check.repair!(scopedCtx, [])).toEqual({ changes: [] });
    expect(await fs.readFile(path.join(cache, name), "utf8")).toBe("plaintext");
  } finally {
    await fs.rm(isolatedState, { recursive: true, force: true });
  }
});

it("preserves shared host cache for named profiles but cleans default profile", async () => {
  const namedProfileCtx = { ...ctx, env: { OPENCLAW_PROFILE: "staging" } };
  expect(await check.detect({ ...namedProfileCtx, mode: "lint" })).toEqual([]);
  expect(await check.repair!(namedProfileCtx, [])).toEqual({ changes: [] });
  expect(await fs.readFile(path.join(cache, name), "utf8")).toBe("plaintext");

  const defaultProfileCtx = { ...ctx, env: { OPENCLAW_PROFILE: "default" } };
  expect(await check.detect({ ...defaultProfileCtx, mode: "lint" })).toMatchObject([
    { message: expect.stringContaining("9 bytes") },
  ]);
  await check.repair!(defaultProfileCtx, []);
  await expect(fs.stat(cache)).rejects.toMatchObject({ code: "ENOENT" });
});

it("keeps the selected profile in the repair hint", async () => {
  for (const [profile, command] of [
    ["work", "openclaw --profile work doctor --fix"],
    ["default", "openclaw --profile default doctor --fix"],
    [undefined, "openclaw doctor --fix"],
  ] as const) {
    const findings = await check.detect({
      ...ctx,
      mode: "lint",
      env: { OPENCLAW_STATE_DIR: root, ...(profile ? { OPENCLAW_PROFILE: profile } : {}) },
    });
    expect(findings).toMatchObject([
      { fixHint: expect.stringContaining(`Run \`${command}\` to remove recognized cache files`) },
    ]);
  }
});

it.each(["tmp", "..owned"])("cleans state-owned cache under %s", async (component) => {
  const isolatedState = await fs.mkdtemp(path.join(tmpdir(), "isolated-state-fallback-"));
  try {
    const stateTmp = path.join(isolatedState, component);
    const stateCache = path.join(stateTmp, "session-archive-read-cache");
    await fs.mkdir(stateCache, { recursive: true });
    await fs.writeFile(path.join(stateCache, name), "state-owned");
    vi.mocked(resolveExistingPreferredOpenClawTmpDir).mockReturnValue(stateTmp);

    const scopedCtx = { ...ctx, env: { OPENCLAW_STATE_DIR: isolatedState } };
    expect(await check.detect({ ...scopedCtx, mode: "lint" })).toMatchObject([
      { message: expect.stringContaining("11 bytes") },
    ]);
    await check.repair!(scopedCtx, []);
    await expect(fs.stat(stateCache)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await fs.readFile(path.join(cache, name), "utf8")).toBe("plaintext");
  } finally {
    await fs.rm(isolatedState, { recursive: true, force: true });
  }
});

it.each(["state", "cache"])("keeps scoped cache when %s realpath fails", async (target) => {
  const realpath = fsSync.realpathSync;
  vi.spyOn(fsSync, "realpathSync").mockImplementation((value, options) => {
    if (String(value) === (target === "state" ? root : cache)) {
      throw new Error("canonicalization failed");
    }
    return realpath(value, options);
  });
  fsSync.realpathSync.native = realpath.native;
  await check.repair!({ ...ctx, env: { OPENCLAW_STATE_DIR: root } }, []);
  expect(await fs.readFile(path.join(cache, name), "utf8")).toBe("plaintext");
});

it("uses directory identity when canonical state spelling differs", async () => {
  const alias = path.join(root, "state-alias");
  await fs.symlink(root, alias, "dir");
  const realpath = fsSync.realpathSync;
  vi.spyOn(fsSync, "realpathSync").mockImplementation((value, options) =>
    String(value) === alias ? alias : realpath(value, options),
  );
  fsSync.realpathSync.native = realpath.native;
  await check.repair!({ ...ctx, env: { OPENCLAW_STATE_DIR: alias } }, []);
  await expect(fs.stat(path.join(cache, name))).rejects.toMatchObject({ code: "ENOENT" });
});

it("keeps foreign cache when a parent is rebound before the directory pin", async () => {
  const state = await fs.mkdtemp(path.join(tmpdir(), "archive-cache-state-"));
  const temp = path.join(state, "tmp");
  const ownedCache = path.join(temp, "session-archive-read-cache");
  try {
    await fs.mkdir(ownedCache, { recursive: true });
    await fs.writeFile(path.join(ownedCache, name), "owned");
    vi.mocked(resolveExistingPreferredOpenClawTmpDir).mockReturnValue(temp);
    const realpath = fsSync.realpathSync;
    let rebound = false;
    vi.spyOn(fsSync, "realpathSync").mockImplementation((value, options) => {
      const resolved = realpath(value, options);
      if (!rebound && String(value) === ownedCache) {
        fsSync.renameSync(temp, `${temp}-original`);
        fsSync.symlinkSync(root, temp, "dir");
        rebound = true;
      }
      return resolved;
    });
    fsSync.realpathSync.native = realpath.native;
    await check.repair!({ ...ctx, env: { OPENCLAW_STATE_DIR: state } }, []);
    expect(rebound).toBe(true);
    expect(await fs.readFile(path.join(cache, name), "utf8")).toBe("plaintext");
    expect(
      await fs.readFile(path.join(`${temp}-original`, "session-archive-read-cache", name), "utf8"),
    ).toBe("owned");
  } finally {
    await fs.rm(state, { recursive: true, force: true });
  }
});

it.each(["persistent", "restored"])(
  "keeps foreign empty cache after %s parent rebind",
  async (kind) => {
    const state = await fs.mkdtemp(path.join(tmpdir(), "archive-empty-state-"));
    const temp = path.join(state, "tmp");
    const ownedCache = path.join(temp, "session-archive-read-cache");
    try {
      await fs.rm(path.join(cache, name));
      await fs.mkdir(ownedCache, { recursive: true });
      await fs.writeFile(path.join(ownedCache, name), "owned");
      vi.mocked(resolveExistingPreferredOpenClawTmpDir).mockReturnValue(temp);
      const readdir = fsSync.readdirSync;
      const stat = fs.stat;
      const statSync = fsSync.statSync;
      const parentIdentity = statSync(root, { bigint: true });
      const ownedIdentity = statSync(ownedCache, { bigint: true });
      let rebound = false;
      let restored = false;
      const restore = (observed: fsSync.Stats | fsSync.BigIntStats | undefined) => {
        if (
          kind === "restored" &&
          rebound &&
          !restored &&
          observed?.dev === parentIdentity.dev &&
          observed.ino === parentIdentity.ino
        ) {
          fsSync.unlinkSync(temp);
          fsSync.renameSync(`${temp}-original`, temp);
          restored = true;
        }
      };
      vi.spyOn(fsSync, "statSync").mockImplementation((value, options) => {
        const result = statSync(value, options);
        restore(result);
        return result;
      });
      vi.spyOn(fs, "stat").mockImplementation(async (value, options) => {
        const result = await stat(value, options);
        restore(result);
        return result;
      });
      vi.spyOn(fsSync, "readdirSync").mockImplementation((value, options) => {
        const entries = readdir(value, { ...options, recursive: false });
        if (!rebound && entries.length === 0) {
          const observed = statSync(value, { bigint: true });
          if (observed.dev === ownedIdentity.dev && observed.ino === ownedIdentity.ino) {
            fsSync.renameSync(temp, `${temp}-original`);
            fsSync.symlinkSync(root, temp, "dir");
            rebound = true;
          }
        }
        return entries;
      });
      await check.repair!({ ...ctx, env: { OPENCLAW_STATE_DIR: state } }, []);
      expect(rebound).toBe(true);
      expect((await fs.stat(cache)).isDirectory()).toBe(true);
      expect(restored).toBe(kind === "restored");
      expect(
        (
          await fs.stat(
            path.join(restored ? temp : `${temp}-original`, "session-archive-read-cache"),
          )
        ).isDirectory(),
      ).toBe(true);
    } finally {
      await fs.rm(state, { recursive: true, force: true });
    }
  },
);
