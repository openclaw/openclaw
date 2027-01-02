import fs from "node:fs";
import path from "node:path";
import { withTempWorkspace } from "@openclaw/fs-safe/temp";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import * as nodeFilesystemPolicy from "./node-filesystem-policy.js";
import {
  DEFAULT_POSIX_TMP_ROOT,
  resolvePreferredOpenClawTmpDir,
  resolveExistingPreferredOpenClawTmpDir,
  UnsafeTempDirectoryError,
} from "./tmp-openclaw-dir.js";

type TmpDirOptions = NonNullable<Parameters<typeof resolvePreferredOpenClawTmpDir>[0]>;

const fallbackTmp = path.join("/var/fallback", "openclaw-501");

function nodeErrorWithCode(code: string) {
  return Object.assign(new Error(code), { code });
}

function makeDirStat(params?: {
  isDirectory?: boolean;
  isSymbolicLink?: boolean;
  uid?: number;
  mode?: number;
}) {
  return {
    isDirectory: () => params?.isDirectory ?? true,
    isSymbolicLink: () => params?.isSymbolicLink ?? false,
    uid: params?.uid ?? 501,
    mode: params?.mode ?? 0o40700,
  };
}

function resolveWithStats(
  preferred: ReturnType<typeof makeDirStat>,
  fallback = makeDirStat(),
  options: TmpDirOptions = {},
) {
  return resolvePreferredOpenClawTmpDir({
    accessSync: vi.fn(),
    lstatSync: (target) =>
      target === DEFAULT_POSIX_TMP_ROOT
        ? preferred
        : target === fallbackTmp
          ? fallback
          : makeDirStat(),
    mkdirSync: vi.fn(),
    getuid: () => 501,
    tmpdir: () => "/var/fallback",
    warn: vi.fn(),
    ...options,
  });
}

describe.skipIf(process.platform === "win32")("POSIX preferred temp directory selection", () => {
  it.each([
    ["private and writable", {}],
    ["not a directory", { isDirectory: false, mode: 0o100644 }],
    ["a symlink", { isSymbolicLink: true, mode: 0o120777 }],
    ["owned by another user", { uid: 0 }],
    ["group/other writable", { mode: 0o40777 }],
  ] as const)("selects a safe root when /tmp/openclaw is %s", (name, shape) => {
    expect(resolveWithStats(makeDirStat(shape))).toBe(
      name === "private and writable" ? DEFAULT_POSIX_TMP_ROOT : fallbackTmp,
    );
  });

  it("throws when fallback path is a symlink", () => {
    const symlink = makeDirStat({ isSymbolicLink: true, mode: 0o120777 });
    expect(() => resolveWithStats(symlink, symlink)).toThrow(/Unsafe fallback OpenClaw temp dir/);
  });
});

it("skips the POSIX preferred path on Windows even when /tmp is accessible (#60713)", () => {
  const winFallback = path.win32.join("C:\\Users\\u\\AppData\\Local\\Temp", "openclaw-501");
  const result = resolveWithStats(makeDirStat(), makeDirStat(), {
    platform: "win32",
    chmodSync: vi.fn(),
    tmpdir: () => "C:\\Users\\u\\AppData\\Local\\Temp",
    lstatSync: (target) => {
      if (target === DEFAULT_POSIX_TMP_ROOT || target === winFallback) {
        return makeDirStat();
      }
      throw nodeErrorWithCode("ENOENT");
    },
  });
  expect(result).toBe(winFallback);
});

it("leaves Android ancestor group admission with fs-safe", () => {
  expect(
    resolveWithStats(makeDirStat(), makeDirStat(), {
      platform: "android",
      lstatSync: (directory) =>
        makeDirStat({ mode: directory === DEFAULT_POSIX_TMP_ROOT ? 0o40700 : 0o40775 }),
    }),
  ).toBe(DEFAULT_POSIX_TMP_ROOT);
});

function resolveVirtualTempRoot(preferredDir: string, platform: NodeJS.Platform) {
  return resolvePreferredOpenClawTmpDir({
    accessSync: vi.fn(),
    chmodSync: vi.fn(),
    getuid: () => 501,
    lstatSync: (directory) =>
      makeDirStat({
        uid: directory === preferredDir ? 501 : 0,
        mode: directory === preferredDir ? 0o40700 : 0o40775,
      }),
    mkdirSync: vi.fn(),
    platform,
    preferredDir,
    tmpdir: () => "/var/fallback",
    warn: vi.fn(),
  });
}

it("accepts an Android app-data temp root when Node reports linux", () => {
  for (const preferredDir of [
    "/data/user/0/com.openclaw.android/files/tmp/openclaw",
    "/data/data/com.termux/files/usr/tmp/openclaw",
  ]) {
    expect(resolveVirtualTempRoot(preferredDir, "linux")).toBe(preferredDir);
  }
});

it("keeps the ancestor check for an ordinary linux temp root", () => {
  expect(() => resolveVirtualTempRoot("/var/openclaw-app/tmp/openclaw", "linux")).toThrow(
    "writable by group or others",
  );
});

describe.skipIf(process.platform === "win32")("POSIX temp directory admission and repair", () => {
  const tempDirs = useAutoCleanupTempDirTracker((cleanup) => {
    afterEach(() => {
      vi.restoreAllMocks();
      vi.unstubAllEnvs();
      cleanup();
    });
  });

  it("refuses a group-writable state fallback without creating its temp directory", () => {
    const root = fs.realpathSync(tempDirs.make("openclaw-temp-state-"));
    const stateDir = path.join(root, "state");
    const previousUmask = process.umask(0o002);
    try {
      fs.mkdirSync(stateDir, { mode: 0o775 });
    } finally {
      process.umask(previousUmask);
    }
    expect(fs.statSync(stateDir).mode & 0o777).toBe(0o775);
    const resolve = () =>
      resolvePreferredOpenClawTmpDir({
        preferredDir: path.join(stateDir, "logs"),
        tmpdir: () => stateDir,
        stateDir,
        warn: vi.fn(),
      });

    expect(resolve).toThrow(/writable by group or others/);
    expect(fs.existsSync(path.join(stateDir, "tmp"))).toBe(false);
  });

  it("names every unsafe parent directory in one refusal", () => {
    const root = fs.realpathSync(tempDirs.make("openclaw-temp-ancestors-"));
    const outer = path.join(root, "outer");
    const safe = path.join(outer, "safe");
    const inner = path.join(safe, "inner");
    const stateDir = path.join(inner, "state");
    fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    fs.chmodSync(outer, 0o777);
    fs.chmodSync(inner, 0o775);
    const resolve = () =>
      resolvePreferredOpenClawTmpDir({
        preferredDir: path.join(stateDir, "logs"),
        tmpdir: () => path.join(stateDir, "tmp"),
        stateDir,
        warn: vi.fn(),
      });
    const refusal = (directory: string) =>
      `Directory "${directory}" is writable by group or others and has no sticky bit. Have its owner run chmod go-w '${directory}' for a private directory or chmod +t '${directory}' for a shared temp directory.`;

    expect(resolve).toThrow(
      expect.objectContaining({ message: `${refusal(inner)} ${refusal(outer)}` }),
    );

    fs.chmodSync(inner, 0o755);
    fs.chmodSync(outer, 0o1777);
    expect(resolve()).toBe(path.join(stateDir, "logs"));
  });

  it.each(["fallback", "preferred"] as const)(
    "lists shared unsafe parents once when the %s candidate has an extra one",
    (route) => {
      const root = fs.realpathSync(tempDirs.make("openclaw-temp-shared-"));
      const shared = path.join(root, "shared");
      const stateDir = path.join(shared, "state");
      const extra = path.join(stateDir, route === "fallback" ? "tmp" : "cache");
      fs.mkdirSync(extra, { recursive: true, mode: 0o700 });
      fs.chmodSync(shared, 0o777);
      fs.chmodSync(extra, 0o775);
      let message = "";
      try {
        resolvePreferredOpenClawTmpDir({
          preferredDir: path.join(route === "preferred" ? extra : stateDir, "logs"),
          tmpdir: () => stateDir,
          stateDir,
          warn: vi.fn(),
        });
      } catch (error) {
        expect(error).toBeInstanceOf(UnsafeTempDirectoryError);
        message = String(error);
      }
      const listed = [...message.matchAll(/Directory "([^"]+)" is writable/g)].map(
        ([, directory]) => directory,
      );
      expect(listed).toEqual(route === "fallback" ? [shared, extra] : [extra, shared]);
    },
  );

  it.each(["private-state", "captured-state", "unsafe-state", "coordination", "worker"] as const)(
    "handles a real writable temp ancestor with %s policy",
    async (fallback) => {
      const root = fs.realpathSync(tempDirs.make("openclaw-temp-ancestor-"));
      const unsafe = path.join(root, "unsafe");
      fs.mkdirSync(unsafe);
      fs.chmodSync(unsafe, 0o775);
      const state = path.join(fallback === "unsafe-state" ? unsafe : root, "state");
      vi.stubEnv(
        "OPENCLAW_STATE_DIR",
        fallback === "captured-state" ? path.join(unsafe, "other-state") : state,
      );
      if (fallback === "worker") {
        vi.spyOn(nodeFilesystemPolicy, "getNodeTrustedWritableAncestors").mockReturnValue([unsafe]);
      }
      const warn = vi.fn();
      const resolve = () =>
        resolvePreferredOpenClawTmpDir({
          preferredDir: path.join(unsafe, "openclaw"),
          tmpdir: () => unsafe,
          ...(fallback === "captured-state" ? { stateDir: state } : {}),
          purpose: fallback === "worker" || fallback === "coordination" ? fallback : "workspace",
          warn,
        });
      if (fallback === "coordination") {
        const selected = resolve();
        expect(selected).toBe(path.join(unsafe, "openclaw"));
        vi.stubEnv("OPENCLAW_STATE_DIR", path.join(root, "other-profile"));
        expect(resolve()).toBe(selected);
        expect(warn).not.toHaveBeenCalled();
        return;
      }
      if (fallback === "unsafe-state") {
        expect(resolve).toThrow(unsafe);
        expect(resolve).toThrow(/chmod \+t|chmod go-w/);
        return;
      }
      const selected = resolve();
      expect(path.dirname(selected)).toBe(path.join(state, "tmp"));
      expect(resolve()).toBe(selected);
      expect(fs.statSync(selected).mode & 0o7777).toBe(0o700);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining(unsafe));
      await withTempWorkspace(
        { rootDir: selected, prefix: "openclaw-update-admission-" },
        async (w) => {
          await w.writeText("admitted", "ok");
          expect((await w.read("admitted")).toString()).toBe("ok");
        },
      );
      expect(fs.readdirSync(selected)).toEqual([]);
      expect(fs.statSync(unsafe).mode & 0o7777).toBe(0o775);
    },
  );

  function fixture(route: "preferred" | "fallback") {
    const directory = tempDirs.make("openclaw-temp-repair-");
    const uid = process.getuid!();
    const preferredDir = path.join(directory, "preferred");
    const fallbackDir = path.join(directory, `openclaw-${uid}`);
    if (route === "fallback") {
      fs.writeFileSync(preferredDir, "not a directory");
    }
    const candidate = route === "preferred" ? preferredDir : fallbackDir;
    const warn = vi.fn();
    return {
      candidate,
      fallbackDir,
      uid,
      warn,
      resolve: () =>
        resolvePreferredOpenClawTmpDir({ preferredDir, tmpdir: () => directory, warn }),
    };
  }

  it.each(["absent", "broad", "private"] as const)("inspects a %s root without writes", (kind) => {
    const directory = fs.realpathSync(tempDirs.make("openclaw-temp-inspect-"));
    const preferredDir = path.join(directory, "preferred");
    vi.stubEnv("OPENCLAW_STATE_DIR", path.join(directory, "state"));
    if (kind !== "absent") {
      fs.mkdirSync(preferredDir, { mode: kind === "private" ? 0o700 : 0o777 });
      fs.chmodSync(preferredDir, kind === "private" ? 0o700 : 0o777);
    }
    expect(resolveExistingPreferredOpenClawTmpDir({ preferredDir, tmpdir: () => directory })).toBe(
      kind === "private" ? preferredDir : undefined,
    );
    expect(fs.readdirSync(directory)).toEqual(kind === "absent" ? [] : ["preferred"]);
    if (kind !== "absent") {
      expect(fs.statSync(preferredDir).mode & 0o777).toBe(kind === "private" ? 0o700 : 0o777);
    }
  });

  function expectPrivateDirectory(candidate: string, uid: number, identity?: fs.BigIntStats) {
    const stat = fs.lstatSync(candidate, { bigint: true });
    expect(stat.isDirectory()).toBe(true);
    expect(stat.isSymbolicLink()).toBe(false);
    expect(stat.uid).toBe(BigInt(uid));
    expect(stat.mode & 0o7777n).toBe(0o700n);
    fs.accessSync(candidate, fs.constants.W_OK | fs.constants.X_OK);
    if (identity) {
      expect(stat).toMatchObject({ dev: identity.dev, ino: identity.ino });
    }
    return stat;
  }

  it.each(["preferred", "fallback"] as const)(
    "creates a missing %s directory with private ownership and mode",
    (route) => {
      const f = fixture(route);
      expect(fs.existsSync(f.candidate)).toBe(false);

      expect(f.resolve()).toBe(f.candidate);

      expectPrivateDirectory(f.candidate, f.uid);
    },
  );

  it.each(
    (["preferred", "fallback"] as const).flatMap((route) =>
      (["existing", "created"] as const).map((state) => ({ route, state })),
    ),
  )("repairs the same $state $route directory when its mode is too broad", ({ route, state }) => {
    const f = fixture(route);
    let admitted: fs.BigIntStats | undefined;
    const broaden = () => {
      fs.chmodSync(f.candidate, 0o775);
      admitted = fs.lstatSync(f.candidate, { bigint: true });
    };
    if (state === "existing") {
      fs.mkdirSync(f.candidate);
      broaden();
    } else {
      const mkdirSync = fs.mkdirSync;
      vi.spyOn(fs, "mkdirSync").mockImplementation((candidate, options) => {
        const created = mkdirSync(candidate, options);
        if (candidate === f.candidate) {
          broaden();
        }
        return created;
      });
    }

    expect(f.resolve()).toBe(f.candidate);

    expect(admitted).toBeDefined();
    expectPrivateDirectory(f.candidate, f.uid, admitted);
    expect(f.warn).toHaveBeenCalledExactlyOnceWith(
      `[openclaw] tightened permissions on temp dir: ${f.candidate}`,
    );
  });

  it.each(
    (["preferred", "fallback"] as const).flatMap((route) =>
      (["before-open", "denied-repaired", "denied-unsafe"] as const).map((phase) => ({
        route,
        phase,
      })),
    ),
  )("handles $phase competition on the $route directory", ({ route, phase }) => {
    const f = fixture(route);
    fs.mkdirSync(f.candidate);
    fs.chmodSync(f.candidate, 0o777);
    const admitted = fs.lstatSync(f.candidate, { bigint: true });
    const fchmodSync = fs.fchmodSync;
    const fchmod = vi.spyOn(fs, "fchmodSync");
    let attempts = 0;
    if (phase === "before-open") {
      const openSync = fs.openSync;
      vi.spyOn(fs, "openSync").mockImplementation((candidate, flags, mode) => {
        if (candidate === f.candidate) {
          fs.chmodSync(f.candidate, 0o700);
        }
        const fd = openSync(candidate, flags, mode);
        if (candidate === f.candidate) {
          attempts++;
        }
        return fd;
      });
    } else {
      fchmod.mockImplementation((fd, mode) => {
        const stat = fs.fstatSync(fd, { bigint: true });
        if (stat.dev !== admitted.dev || stat.ino !== admitted.ino) {
          return fchmodSync(fd, mode);
        }
        attempts++;
        if (phase === "denied-repaired") {
          fchmodSync(fd, 0o700);
        }
        throw nodeErrorWithCode(route === "preferred" ? "EPERM" : "EACCES");
      });
    }
    if (phase !== "denied-unsafe") {
      expect(f.resolve()).toBe(f.candidate);
      expectPrivateDirectory(f.candidate, f.uid, admitted);
    } else {
      if (route === "preferred") {
        expect(f.resolve()).toBe(f.fallbackDir);
        expectPrivateDirectory(f.fallbackDir, f.uid);
      } else {
        expect(f.resolve).toThrow(/Unsafe fallback OpenClaw temp dir/);
      }
      expect(fs.lstatSync(f.candidate, { bigint: true })).toMatchObject({
        dev: admitted.dev,
        ino: admitted.ino,
        mode: admitted.mode,
      });
    }
    if (phase === "before-open") {
      expect(fchmod).not.toHaveBeenCalled();
    }
    expect(attempts).toBe(1);
    expect(f.warn).not.toHaveBeenCalled();
  });
});
