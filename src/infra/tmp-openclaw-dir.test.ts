import fs from "node:fs";
import path from "node:path";
import { withTempWorkspace } from "@openclaw/fs-safe/temp";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import * as nodeFilesystemPolicy from "./node-filesystem-policy.js";
import {
  DEFAULT_POSIX_TMP_ROOT,
  resolveOpenClawTmpDirCandidates,
  resolvePreferredOpenClawTmpDir,
  resolveExistingPreferredOpenClawTmpDir,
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

describe("temp root candidate inventory", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it.skipIf(process.platform === "win32").each([0, undefined])(
    "captures UID %s once and includes prior fallback roots",
    (uid) => {
      const getuid = vi.fn(() => uid);
      const suffix = uid === undefined ? "openclaw" : "openclaw-0";
      expect(
        resolveOpenClawTmpDirCandidates({
          platform: "linux",
          preferredDir: "/candidate/preferred",
          tmpdir: () => "/candidate/host",
          stateDir: "/candidate/state",
          getuid,
        }),
      ).toEqual([
        "/candidate/preferred",
        `/candidate/host/${suffix}`,
        `/candidate/state/tmp/${suffix}`,
      ]);
      expect(getuid).toHaveBeenCalledOnce();
    },
  );

  it.skipIf(process.platform === "win32")("deduplicates absolute candidate paths", () => {
    expect(
      resolveOpenClawTmpDirCandidates({
        preferredDir: "/candidate/host/../host/openclaw",
        tmpdir: () => "/candidate/host",
        stateDir: "/candidate/state",
        getuid: () => undefined,
      }),
    ).toEqual(["/candidate/host/openclaw", "/candidate/state/tmp/openclaw"]);
  });

  it.skipIf(process.platform === "win32").each(["option", "environment"] as const)(
    "does not treat an empty preferred %s as the working directory",
    (source) => {
      if (source === "environment") {
        vi.stubEnv("OPENCLAW_INTERNAL_WORKER_TMPDIR", "");
      }
      expect(
        resolveOpenClawTmpDirCandidates({
          preferredDir: source === "option" ? "" : undefined,
          tmpdir: () => "/candidate/host",
          stateDir: "/candidate/state",
          getuid: () => 0,
        }),
      ).toEqual(["/candidate/host/openclaw-0", "/candidate/state/tmp/openclaw-0"]);
    },
  );

  it("keeps Windows and coordination candidates aligned with runtime policy", () => {
    expect(
      resolveOpenClawTmpDirCandidates({
        platform: "win32",
        preferredDir: "C:\\candidate\\preferred",
        tmpdir: () => "C:\\candidate\\host",
        stateDir: "C:\\candidate\\state",
        getuid: () => undefined,
      }),
    ).toEqual(["C:\\candidate\\host\\openclaw", "C:\\candidate\\state\\tmp\\openclaw"]);
    expect(
      resolveOpenClawTmpDirCandidates({
        platform: "win32",
        preferredDir: "C:\\candidate\\host\\openclaw-0",
        tmpdir: () => "C:\\candidate\\host",
        stateDir: "C:\\candidate\\state",
        getuid: () => 0,
        purpose: "coordination",
      }),
    ).toEqual(["C:\\candidate\\host\\openclaw-0"]);
  });

  it("does not probe, create, or repair filesystem entries", () => {
    const probes = [
      vi.spyOn(fs, "accessSync"),
      vi.spyOn(fs, "lstatSync"),
      vi.spyOn(fs, "mkdirSync"),
      vi.spyOn(fs, "openSync"),
      vi.spyOn(fs, "fchmodSync"),
      vi.spyOn(fs, "chmodSync"),
    ];
    const candidates = resolveOpenClawTmpDirCandidates({
      preferredDir: "/candidate/preferred",
      tmpdir: () => "/candidate/host",
      stateDir: "/candidate/state",
      getuid: () => 0,
      platform: "linux",
    });
    for (const probe of probes) {
      expect(probe).not.toHaveBeenCalled();
    }
    expect(candidates).toHaveLength(3);
  });
});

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
describe.skipIf(process.platform === "win32")("POSIX temp directory admission and repair", () => {
  const tempDirs = useAutoCleanupTempDirTracker((cleanup) => {
    afterEach(() => {
      vi.restoreAllMocks();
      vi.unstubAllEnvs();
      cleanup();
    });
  });

  it("retains preferred and previous fallback candidates when availability changes", () => {
    const root = fs.realpathSync(tempDirs.make("openclaw-temp-candidates-"));
    const preferredDir = path.join(root, "preferred");
    const stateDir = path.join(root, "state");
    const options = { preferredDir, tmpdir: () => root, stateDir };
    const before = resolveOpenClawTmpDirCandidates(options);
    fs.writeFileSync(preferredDir, "not a directory");
    const fallback = resolvePreferredOpenClawTmpDir(options);
    expect(before).toContain(fallback);
    fs.unlinkSync(preferredDir);
    expect(resolvePreferredOpenClawTmpDir(options)).toBe(preferredDir);
    expect(resolveOpenClawTmpDirCandidates(options)).toEqual(before);
    expect(fs.statSync(fallback).isDirectory()).toBe(true);
  });

  it("uses one captured UID across preferred and private-state admission", () => {
    const getuid = vi.fn().mockReturnValueOnce(0).mockReturnValue(501);
    expect(
      resolvePreferredOpenClawTmpDir({
        preferredDir: "/unsafe/preferred",
        tmpdir: () => "/unsafe",
        stateDir: "/safe/state",
        getuid,
        accessSync: vi.fn(),
        mkdirSync: vi.fn(),
        lstatSync: (directory) =>
          makeDirStat({ uid: 0, mode: directory === "/unsafe" ? 0o40775 : 0o40700 }),
        warn: vi.fn(),
      }),
    ).toBe("/safe/state/tmp/openclaw-0");
    expect(getuid).toHaveBeenCalledOnce();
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
