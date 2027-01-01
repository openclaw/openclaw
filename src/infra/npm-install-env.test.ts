import fsSync from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { restoreTimersAndMocks } from "../test-utils/mock-cleanup.js";
import { withTempDir } from "../test-utils/temp-dir.js";
import { withMockedPlatform } from "../test-utils/vitest-spies.js";
import {
  applyNpmFreshnessBypassEnv,
  createNpmFreshnessBypassArgs,
  createNpmProjectInstallEnv,
} from "./npm-install-env.js";
import { mergeProcessEnv } from "./process-env.js";

const FROZEN_NOW = new Date("2026-05-18T19:55:00.000Z");
const BEFORE_ARGS = [`--before=${FROZEN_NOW.toISOString()}`];

function writePolicy(file: string, policy = "before=2026-01-01T00:00:00.000Z") {
  fsSync.mkdirSync(path.dirname(file), { recursive: true });
  fsSync.writeFileSync(file, `${policy}\n`, "utf-8");
}
const EXPECTED_PROJECT_ENV = {
  NPM_CONFIG_BEFORE: "",
  NPM_CONFIG_MIN_RELEASE_AGE: "",
  "NPM_CONFIG_MIN-RELEASE-AGE": "",
  npm_config_before: "",
  "npm_config_min-release-age": "",
  npm_config_min_release_age: "0",
  npm_config_dry_run: "false",
  npm_config_fetch_retries: "5",
  npm_config_fetch_retry_maxtimeout: "120000",
  npm_config_fetch_retry_mintimeout: "10000",
  npm_config_fetch_timeout: "300000",
  npm_config_global: "false",
  npm_config_location: "project",
  npm_config_package_lock: "false",
  npm_config_save: "false",
};

function withNpmConfig(run: (dir: string, env: NodeJS.ProcessEnv) => void) {
  return withTempDir("openclaw-npm-config-", async (dir) => {
    const home = path.join(dir, "home");
    const globalconfig = path.join(dir, "global-npmrc");
    fsSync.mkdirSync(home);
    fsSync.writeFileSync(globalconfig, "");
    run(dir, { HOME: home, NPM_CONFIG_GLOBALCONFIG: globalconfig });
  });
}

function expectBefore(env: NodeJS.ProcessEnv, dir: string, npmConfigPrefix?: string) {
  expect(
    createNpmFreshnessBypassArgs(env, FROZEN_NOW, { npmConfigCwd: dir, npmConfigPrefix }),
  ).toEqual(BEFORE_ARGS);
}

describe("npm project install env", () => {
  afterEach(restoreTimersAndMocks);
  it("preserves explicit network config without a competing default", () => {
    const key = "NPM_CONFIG_FETCH_RETRIES";
    const env = createNpmProjectInstallEnv({ [key]: "0" });
    expect(env[key]).toBe("0");
    expect(Object.keys(env).filter((name) => name.toLowerCase() === key.toLowerCase())).toEqual([
      key,
    ]);
  });
  it.each([undefined, "NPM_CONFIG_SCRIPT_SHELL", "npm_config_script_shell"])(
    "uses a POSIX lifecycle shell unless %s overrides it",
    (key) => {
      withMockedPlatform("linux", () => {
        vi.spyOn(fsSync, "existsSync").mockImplementation((candidate) => candidate === "/bin/sh");
        const input = key ? { [key]: "/custom/sh" } : { PATH: "/tmp/openclaw-npm-global/bin" };
        expect(createNpmProjectInstallEnv(input)).toEqual({
          ...EXPECTED_PROJECT_ENV,
          ...(key ? input : { ...input, NPM_CONFIG_SCRIPT_SHELL: "/bin/sh" }),
        });
      });
    },
  );

  it.each([
    ["before", "before=2026-01-01T00:00:00.000Z", FROZEN_NOW.toISOString(), ""],
    ["min-release-age", "min-release-age=7", "", "0"],
  ])(
    "keeps one Windows %s override through case-insensitive env merging",
    (_mode, policy, before, minReleaseAge) =>
      withNpmConfig((dir, env) => {
        writePolicy(path.join(dir, "home", ".npmrc"), policy);
        withMockedPlatform("win32", () => {
          const parent = { ...env, npm_config_before: "2026-01-01T00:00:00.000Z" };
          const expected = {
            ...env,
            NPM_CONFIG_BEFORE: before,
            NPM_CONFIG_MIN_RELEASE_AGE: minReleaseAge,
          };
          const full = { ...parent };
          applyNpmFreshnessBypassEnv(full, FROZEN_NOW, { npmConfigCwd: dir });
          expect(mergeProcessEnv([full], "win32")).toEqual(expected);
          const overlay: NodeJS.ProcessEnv = { ...env };
          applyNpmFreshnessBypassEnv(overlay, FROZEN_NOW, { npmConfigCwd: dir });
          expect(mergeProcessEnv([parent, overlay], "win32")).toEqual(expected);
        });
      }),
  );

  it("uses release-age args by default", () => {
    expect(createNpmFreshnessBypassArgs({}, FROZEN_NOW)).toEqual(["--min-release-age=0"]);
  });

  it("resolves global config from the explicitly selected npm working directory", async () => {
    await withTempDir("openclaw-npm-config-", async (dir) => {
      const home = path.join(dir, "home");
      const callerDir = path.join(dir, "caller");
      const npmRoot = path.join(dir, "npm-root");
      for (const entry of [home, callerDir, npmRoot]) {
        fsSync.mkdirSync(entry);
        fsSync.writeFileSync(path.join(entry, "package.json"), "{}");
      }
      const callerGlobalConfig = path.join(dir, "caller-global-npmrc");
      writePolicy(callerGlobalConfig);
      fsSync.writeFileSync(path.join(callerDir, ".npmrc"), `globalconfig=${callerGlobalConfig}\n`);
      const callerCwd = process.cwd();
      process.chdir(callerDir);
      try {
        expect(
          createNpmFreshnessBypassArgs({ HOME: home }, FROZEN_NOW, { npmConfigCwd: npmRoot }),
        ).toEqual(["--min-release-age=0"]);
        expect(
          createNpmFreshnessBypassArgs({ HOME: home }, FROZEN_NOW, { npmConfigCwd: callerDir }),
        ).toEqual(BEFORE_ARGS);
      } finally {
        process.chdir(callerCwd);
      }
    });
  });

  it.each([
    ["user", "~/.npmrc"],
    ["user", "${HOME}/.npmrc"],
    ["global", undefined],
    ["project", undefined],
    ["scoped", undefined],
  ])("uses before policy from %s config (%s)", async (source, userconfig) => {
    vi.useFakeTimers({ now: FROZEN_NOW, toFake: ["Date"] });
    await withNpmConfig((dir, env) => {
      let npmConfigPrefix: string | undefined;
      if (source === "user") {
        writePolicy(path.join(dir, "home", ".npmrc"));
        env.NPM_CONFIG_USERCONFIG = userconfig;
      } else if (source === "global") {
        delete env.NPM_CONFIG_GLOBALCONFIG;
        env.NPM_CONFIG_PREFIX = dir;
        writePolicy(path.join(dir, "etc", "npmrc"));
      } else if (source === "scoped") {
        npmConfigPrefix = path.join(dir, "scoped-prefix");
        env.NPM_CONFIG_PREFIX = path.join(dir, "parent-prefix");
        writePolicy(path.join(npmConfigPrefix, "etc", "npmrc"));
        writePolicy(path.join(env.NPM_CONFIG_PREFIX, "etc", "npmrc"), "min-release-age=7");
      } else {
        writePolicy(path.join(dir, ".npmrc"));
      }
      expectBefore(env, dir, npmConfigPrefix);
      if (source === "project") {
        expect(createNpmProjectInstallEnv(env, { npmConfigCwd: dir })).toMatchObject({
          npm_config_min_release_age: "",
          npm_config_before: FROZEN_NOW.toISOString(),
        });
      }
    });
  });
});
