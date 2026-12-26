import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import {
  expandHomePrefix,
  resolveEffectiveHomeDir,
  resolveFilesystemPath,
  resolveHomeRelativePath,
  resolveOsHomeDir,
  resolveOsHomeRelativePath,
  resolveRequiredHomeDir,
  resolveRequiredOsHomeDir,
  resolveUserPath,
  withUserPathBaseDirectory,
} from "./home-dir.js";

describe("resolveEffectiveHomeDir", () => {
  it.each([
    {
      name: "prefers OPENCLAW_HOME over HOME and USERPROFILE",
      env: {
        OPENCLAW_HOME: " /srv/openclaw-home ",
        HOME: "/home/other",
        USERPROFILE: "C:/Users/other",
      } as NodeJS.ProcessEnv,
      homedir: () => "/fallback",
      expected: "/srv/openclaw-home",
    },
    {
      name: "falls back to HOME",
      env: { HOME: " /home/alice " } as NodeJS.ProcessEnv,
      expected: "/home/alice",
    },
    {
      name: "falls back to USERPROFILE when HOME is blank",
      env: {
        HOME: "   ",
        USERPROFILE: " C:/Users/alice ",
      } as NodeJS.ProcessEnv,
      expected: "C:/Users/alice",
    },
    {
      name: "falls back to homedir when env values are blank",
      env: {
        OPENCLAW_HOME: " ",
        HOME: " ",
        USERPROFILE: "\t",
      } as NodeJS.ProcessEnv,
      homedir: () => " /fallback ",
      expected: "/fallback",
    },
    {
      name: "treats literal undefined env values as unset",
      env: {
        OPENCLAW_HOME: "undefined",
        HOME: "undefined",
        USERPROFILE: "null",
      } as NodeJS.ProcessEnv,
      homedir: () => " /fallback ",
      expected: "/fallback",
    },
  ])("$name", ({ env, homedir, expected }) => {
    expect(resolveEffectiveHomeDir(env, homedir)).toBe(path.resolve(expected));
  });

  it.each([
    {
      name: "expands ~/ using HOME",
      env: {
        OPENCLAW_HOME: "~/svc",
        HOME: "/home/alice",
      } as NodeJS.ProcessEnv,
      expected: "/home/alice/svc",
    },
    {
      name: "expands ~\\\\ using USERPROFILE",
      env: {
        OPENCLAW_HOME: "~\\svc",
        HOME: " ",
        USERPROFILE: "C:/Users/alice",
      } as NodeJS.ProcessEnv,
      expected: "C:/Users/alice\\svc",
    },
  ])("$name", ({ env, expected }) => {
    expect(resolveEffectiveHomeDir(env)).toBe(path.resolve(expected));
  });

  it("derives home from PREFIX on Android/Termux when HOME is unset", () => {
    const env = {
      PREFIX: "/data/data/com.termux/files/usr",
      ANDROID_DATA: "/data",
    } as NodeJS.ProcessEnv;
    expect(resolveEffectiveHomeDir(env, () => "/home")).toBe(
      path.resolve("/data/data/com.termux/files/home"),
    );
  });

  it("prefers HOME over PREFIX-derived path on Termux", () => {
    const env = {
      HOME: "/data/data/com.termux/files/home",
      PREFIX: "/data/data/com.termux/files/usr",
      ANDROID_DATA: "/data",
    } as NodeJS.ProcessEnv;
    expect(resolveEffectiveHomeDir(env)).toBe(path.resolve("/data/data/com.termux/files/home"));
  });

  it("ignores PREFIX without com.termux to avoid false positives in generic chroots", () => {
    const env = {
      PREFIX: "/usr",
      ANDROID_DATA: "/data",
    } as NodeJS.ProcessEnv;
    expect(resolveEffectiveHomeDir(env, () => "/fallback")).toBe(path.resolve("/fallback"));
  });

  it("ignores PREFIX values that only mention com.termux outside the Termux app root", () => {
    const env = {
      PREFIX: "/tmp/com.termux/usr",
      ANDROID_DATA: "/data",
    } as NodeJS.ProcessEnv;
    expect(resolveEffectiveHomeDir(env, () => "/fallback")).toBe(path.resolve("/fallback"));
  });

  it("uses Termux PREFIX for tilde expansion when HOME is unset", () => {
    const env = {
      OPENCLAW_HOME: "~/workspace",
      PREFIX: "/data/data/com.termux/files/usr",
      ANDROID_DATA: "/data",
    } as NodeJS.ProcessEnv;
    expect(
      resolveEffectiveHomeDir(env, () => {
        throw new Error("no homedir");
      }),
    ).toBe(path.resolve("/data/data/com.termux/files/home/workspace"));
  });

  it("does not interpret $ patterns in HOME when expanding OPENCLAW_HOME tilde", () => {
    const env = {
      OPENCLAW_HOME: "~/state",
      HOME: "/home/$&user",
    } as NodeJS.ProcessEnv;

    expect(resolveEffectiveHomeDir(env)).toBe(path.resolve("/home/$&user/state"));
  });
});

describe("resolveRequiredHomeDir", () => {
  it.each([
    ["no home source", {}, process.cwd()],
    ["an explicit home", { OPENCLAW_HOME: "/custom/home" }, path.resolve("/custom/home")],
    ["tilde without a fallback home", { OPENCLAW_HOME: "~" }, process.cwd()],
  ] as const)("resolves required home with %s", (_name, env, expected) => {
    expect(
      resolveRequiredHomeDir(env, () => {
        throw new Error("no home");
      }),
    ).toBe(expected);
  });

  it("fails clearly when both home and cwd are unavailable", () => {
    const cwdSpy = vi.spyOn(process, "cwd").mockImplementation(() => {
      throw new Error("ENOENT: uv_cwd");
    });
    const noHome = () => {
      throw new Error("no home");
    };

    try {
      expect(() => resolveRequiredHomeDir({}, noHome)).toThrow(/set OPENCLAW_HOME/i);
      expect(() => resolveRequiredOsHomeDir({}, noHome)).toThrow(/set HOME/i);
    } finally {
      cwdSpy.mockRestore();
    }
  });
});

describe("resolveOsHomeDir", () => {
  it("ignores OPENCLAW_HOME and uses HOME", () => {
    expect(
      resolveOsHomeDir(
        {
          OPENCLAW_HOME: "/srv/openclaw-home",
          HOME: "/home/alice",
          USERPROFILE: "C:/Users/alice",
        } as NodeJS.ProcessEnv,
        () => "/fallback",
      ),
    ).toBe(path.resolve("/home/alice"));
  });
});

describe("expandHomePrefix", () => {
  it.each([
    {
      name: "expands ~/ using effective home",
      input: "~/x",
      opts: {
        env: { OPENCLAW_HOME: "/srv/openclaw-home" } as NodeJS.ProcessEnv,
      },
      expected: `${path.resolve("/srv/openclaw-home")}/x`,
    },
    {
      name: "expands exact ~ using explicit home",
      input: "~",
      opts: { home: " /srv/openclaw-home " },
      expected: "/srv/openclaw-home",
    },
    {
      name: "expands ~\\\\ using resolved env home",
      input: "~\\x",
      opts: {
        env: { HOME: "/home/alice" } as NodeJS.ProcessEnv,
      },
      expected: `${path.resolve("/home/alice")}\\x`,
    },
    {
      name: "keeps non-tilde values unchanged",
      input: "/tmp/x",
      expected: "/tmp/x",
    },
    {
      name: "does not interpret $ patterns in home when expanding tilde",
      input: "~/x",
      opts: { home: "/home/$&user" },
      expected: "/home/$&user/x",
    },
  ])("$name", ({ input, opts, expected }) => {
    expect(expandHomePrefix(input, opts)).toBe(expected);
  });
});

describe("resolveHomeRelativePath", () => {
  it.each([
    {
      name: "returns blank input unchanged",
      input: "   ",
      expected: "",
    },
    {
      name: "resolves trimmed relative paths",
      input: " ./tmp/file.txt ",
      expected: path.resolve("./tmp/file.txt"),
    },
    {
      name: "resolves trimmed absolute paths",
      input: " /tmp/file.txt ",
      expected: path.resolve("/tmp/file.txt"),
    },
    {
      name: "expands tilde paths using the resolved home directory",
      input: "~/docs",
      opts: {
        env: { OPENCLAW_HOME: "/srv/openclaw-home" } as NodeJS.ProcessEnv,
      },
      expected: path.resolve("/srv/openclaw-home/docs"),
    },
    {
      name: "falls back to cwd when tilde paths have no home source",
      input: "~",
      opts: {
        env: {} as NodeJS.ProcessEnv,
        homedir: () => {
          throw new Error("no home");
        },
      },
      expected: path.resolve(process.cwd()),
    },
  ])("$name", ({ input, opts, expected }) => {
    expect(resolveHomeRelativePath(input, opts)).toBe(expected);
  });
});

describe("resolveUserPath", () => {
  it("preserves the historical falsy-input contract", () => {
    expect(resolveUserPath(undefined as unknown as string)).toBe("");
    expect(resolveUserPath(null as unknown as string)).toBe("");
  });
});

describe("resolveOsHomeRelativePath", () => {
  it("expands tilde paths using the OS home instead of OPENCLAW_HOME", () => {
    expect(
      resolveOsHomeRelativePath("~/docs", {
        env: {
          OPENCLAW_HOME: "/srv/openclaw-home",
          HOME: "/home/alice",
        } as NodeJS.ProcessEnv,
      }),
    ).toBe(path.resolve("/home/alice/docs"));
  });
});

describe.skipIf(process.platform === "win32")("resolveFilesystemPath", () => {
  const tempDirs = useAutoCleanupTempDirTracker(afterEach);

  it("follows a symlink before `..` like the OS and keeps every other segment as typed", () => {
    const root = fs.realpathSync(tempDirs.make("filesystem-path-"));
    fs.mkdirSync(path.join(root, "physical", "nested"), { recursive: true });
    fs.symlinkSync(path.join(root, "physical", "nested"), path.join(root, "selected"));
    fs.symlinkSync("plugin-real", path.join(root, "physical", "plugin-link"));

    expect(resolveFilesystemPath(`${root}/selected/../plugin-link`)).toBe(
      path.join(root, "physical", "plugin-link"),
    );
    expect(resolveFilesystemPath(`${root}/selected/nested-file`)).toBe(
      path.join(root, "selected", "nested-file"),
    );
    fs.writeFileSync(path.join(root, "physical", "nested", "file"), "");
    fs.symlinkSync(path.join(root, "physical", "nested", "file"), path.join(root, "file-link"));
    expect(() => resolveFilesystemPath(`${root}/missing/../plugin-link`)).toThrow("ENOENT");
    expect(() => resolveFilesystemPath(`${root}/file-link/../plugin-link`)).toThrow("ENOTDIR");
  });

  it("requires a directory for trailing slash or `/.` on existing files", () => {
    const root = fs.realpathSync(tempDirs.make("filesystem-path-directory-suffix-"));
    const file = path.join(root, "existing.zip");
    const nested = path.join(root, "nested");
    fs.writeFileSync(file, "marker");
    fs.mkdirSync(nested);

    for (const candidate of [
      `${file}/`,
      `${file}/.`,
      `${nested}/../existing.zip/`,
      `${nested}/../existing.zip/.`,
    ]) {
      let error: unknown;
      try {
        resolveFilesystemPath(candidate);
      } catch (caught) {
        error = caught;
      }
      expect(error, candidate).toMatchObject({ code: "ENOTDIR", path: file });
    }

    let relativeError: unknown;
    try {
      withUserPathBaseDirectory(root, () => resolveFilesystemPath("existing.zip/"));
    } catch (caught) {
      relativeError = caught;
    }
    expect(relativeError).toMatchObject({ code: "ENOTDIR", path: file });
    expect(fs.readFileSync(file, "utf8")).toBe("marker");
  });

  it("keeps plain files, directories, and missing targets compatible", () => {
    const root = fs.realpathSync(tempDirs.make("filesystem-path-directory-compat-"));
    const file = path.join(root, "existing.zip");
    const nested = path.join(root, "nested");
    const directory = path.join(root, "folder");
    fs.writeFileSync(file, "marker");
    fs.mkdirSync(nested);
    fs.mkdirSync(directory);

    expect(resolveFilesystemPath(file)).toBe(file);
    expect(resolveFilesystemPath(`${directory}/`)).toBe(directory);
    expect(resolveFilesystemPath(`${directory}/.`)).toBe(directory);
    expect(resolveFilesystemPath(`${nested}/../folder/`)).toBe(directory);
    expect(resolveFilesystemPath(`${root}/missing/`)).toBe(path.join(root, "missing"));
    expect(resolveFilesystemPath(`${root}/missing/.`)).toBe(path.join(root, "missing"));
  });
});
