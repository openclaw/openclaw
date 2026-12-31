import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { resolveConfigIncludes } from "../config/includes.js";
import { resolveIncludeRoots, resolveIsConfigReadOnly, resolveIsNixMode } from "../config/paths.js";
import { loadGlobalRuntimeDotEnvFiles } from "../infra/dotenv-global.js";
import * as hostMemory from "../infra/host-memory.js";
import { resolveGatewayStateDir } from "./paths.js";
import {
  buildNodeServiceEnvironment,
  buildServiceEnvironment,
  getMinimalServicePathPartsFromEnv,
} from "./service-env.js";
import { buildSystemdUnit, parseSystemdInlineEnvironment } from "./systemd-unit.js";

type PathOptions = NonNullable<Parameters<typeof getMinimalServicePathPartsFromEnv>[0]>;
type ServiceOptions = Partial<Omit<Parameters<typeof buildServiceEnvironment>[0], "env">>;
const home = "/home/u";
const userPath = (suffix: string) => `${home}/${suffix}`;
const paths = (env: NodeJS.ProcessEnv = {}, options: PathOptions = {}) =>
  getMinimalServicePathPartsFromEnv({ platform: "linux", env: { HOME: home, ...env }, ...options });
const serviceEnv = (env: NodeJS.ProcessEnv = {}, options: ServiceOptions = {}) =>
  buildServiceEnvironment({ env: { HOME: home, ...env }, port: 18789, ...options });
afterEach(() => vi.restoreAllMocks());
const tempDirs = useAutoCleanupTempDirTracker(afterEach);
function mockPaths(exists: boolean, cwd?: string) {
  vi.spyOn(fs, "existsSync").mockReturnValue(exists);
  if (cwd) {
    vi.spyOn(process, "cwd").mockReturnValue(cwd);
  }
}

function readNodeInclude(env: NodeJS.ProcessEnv, configDir: string, includePath: string) {
  return resolveConfigIncludes(
    { nodeHost: { $include: includePath } },
    path.join(configDir, "openclaw.json"),
    undefined,
    { allowedRoots: resolveIncludeRoots(env) },
  );
}

function expectPathOrder(actual: string[], expected: string[]) {
  const indices = expected.map((entry) => actual.indexOf(entry));
  for (const index of indices) {
    expect(index).toBeGreaterThan(-1);
  }
  expect(indices).toEqual(indices.toSorted((a, b) => a - b));
  expect(new Set(indices).size).toBe(indices.length);
}

describe("service PATH", () => {
  it("excludes user bins without HOME", () => {
    expect(paths({ HOME: undefined })).toEqual(["/usr/local/bin", "/usr/bin", "/bin"]);
  });
  it("uses explicit service home before the invocation home", () => {
    expect(paths({ HOME: "/home/installer" }, { home: "/home/operator" })).toContain(
      "/home/operator/.local/bin",
    );
  });
  it("places package-manager bins after trusted system directories", () => {
    mockPaths(true);
    const result = paths({
      PNPM_HOME: userPath(".local/share/pnpm"),
      NPM_CONFIG_PREFIX: userPath(".npm-global"),
    });
    for (const suffix of [".local/share/pnpm", ".local/share/pnpm/bin", ".npm-global/bin"]) {
      expectPathOrder(result, ["/usr/bin", userPath(suffix)]);
    }
  });
  it("does not include Linux user directories on Windows", () => {
    expect(paths({ HOME: "C:\\Users\\u" }, { platform: "win32" })).toStrictEqual([]);
  });
  it("can omit missing stable user-bin defaults for audits", () => {
    vi.spyOn(fs, "existsSync").mockImplementation(
      (candidate) => candidate === userPath(".local/bin"),
    );
    const result = paths({}, { includeMissingUserBinDefaults: false });
    expect(result).toContain(userPath(".local/bin"));
    for (const suffix of [".npm-global/bin", "bin", ".nix-profile/bin"]) {
      expect(result).not.toContain(userPath(suffix));
    }
  });
  it("excludes env-configured bins derived from the install workspace", () => {
    mockPaths(false, userPath("workspace"));
    const result = paths({
      PNPM_HOME: userPath("workspace/evil-pnpm"),
      NPM_CONFIG_PREFIX: "/proc/thread-self/cwd/evil-npm",
      BUN_INSTALL: "/proc/12345/cwd/evil-bun",
      VOLTA_HOME: "/opt/volta",
      ASDF_DATA_DIR: "relative-asdf",
      NIX_PROFILES: `/nix/default ${home}/workspace/evil-nix`,
    });
    for (const entry of [
      userPath("workspace/evil-pnpm"),
      "/proc/thread-self/cwd/evil-npm/bin",
      "/proc/12345/cwd/evil-bun/bin",
      "relative-asdf/shims",
      userPath("workspace/evil-nix/bin"),
    ]) {
      expect(result).not.toContain(entry);
    }
    expect(result).toEqual(expect.arrayContaining(["/opt/volta/bin", "/nix/default/bin"]));
  });
  it("excludes bins whose existing parent resolves into the workspace", () => {
    mockPaths(false, userPath("workspace"));
    vi.spyOn(fs.realpathSync, "native").mockImplementation((candidate) => {
      const value = String(candidate);
      if (value === "/tmp/link") {
        return userPath("workspace");
      }
      if (value === userPath("workspace") || value === home) {
        return value;
      }
      throw Object.assign(new Error("missing"), { code: "ENOENT" });
    });
    const result = paths({ PNPM_HOME: "/tmp/link/missing", VOLTA_HOME: "/opt/volta" });
    expect(result).not.toContain("/tmp/link/missing");
    expect(result).toContain("/opt/volta/bin");
  });
  it("keeps toolchain roots when the install cwd is HOME", () => {
    mockPaths(false, home);
    const result = paths({
      PNPM_HOME: userPath(".local/share/pnpm"),
      FNM_DIR: userPath(".local/share/fnm"),
    });
    for (const suffix of ["pnpm", "pnpm/bin", "fnm/aliases/default/bin", "fnm/current/bin"]) {
      expect(result).toContain(userPath(`.local/share/${suffix}`));
    }
  });
  it("preserves Nix precedence across three profiles", () => {
    mockPaths(true);
    const profiles = [userPath(".nix-profile"), "/nix/custom", "/nix/default"];
    const result = paths({ NIX_PROFILES: profiles.toReversed().join(" ") });
    expectPathOrder(
      result,
      profiles.map((profile) => `${profile}/bin`),
    );
  });
});

describe("service environment", () => {
  it("preserves config write protection without enabling Nix mode", () => {
    const env = serviceEnv(
      { OPENCLAW_CONFIG_READONLY: "1", OPENCLAW_CONFIG_READONLY_NOTICE: "Edit the deployment." },
      { platform: "linux" },
    );
    expect([resolveIsConfigReadOnly(env), resolveIsNixMode(env)]).toEqual([true, false]);
    expect(env.OPENCLAW_CONFIG_READONLY_NOTICE).toBe("Edit the deployment.");
  });
  it.each([
    ["TMPDIR", "/tmp/service/", "/tmp/service/"],
    ["OPENCLAW_PROXY_URL", " http://127.0.0.1:3128 ", "http://127.0.0.1:3128"],
    ["OPENCLAW_SYSTEMD_UNIT", "maintenance", "maintenance.service"],
    ["OPENCLAW_SYSTEMD_UNIT", "maintenance.service", "maintenance.service"],
  ])("normalizes %s=%s", (key, input, value) => {
    expect(serviceEnv({ OPENCLAW_PROFILE: "work", [key]: input }, { platform: "linux" })[key]).toBe(
      value,
    );
  });
  it("leaves TMPDIR unset on Linux when the installer has none", () => {
    const env = serviceEnv({ OPENCLAW_PROFILE: "work" }, { platform: "linux" });
    expect(env.TMPDIR).toBeUndefined();
  });
  it.each([" ", ""])("treats a blank Linux TMPDIR (%j) as unset", (value) => {
    expect(serviceEnv({ TMPDIR: value }, { platform: "linux" }).TMPDIR).toBeUndefined();
  });
  it("keeps an explicit Linux TMPDIR", () => {
    expect(serviceEnv({ TMPDIR: " /var/tmp " }, { platform: "linux" }).TMPDIR).toBe("/var/tmp");
  });
  it("keeps the macOS state-dir TMPDIR", () => {
    const env = { HOME: "/Users/u", OPENCLAW_STATE_DIR: "/Users/u/.openclaw-work" };
    expect(serviceEnv(env, { platform: "darwin" }).TMPDIR).toBe(
      path.join("/Users/u/.openclaw-work", "tmp"),
    );
  });
  it("keeps the host temporary root on Windows", () => {
    expect(serviceEnv({ HOME: "C:\\Users\\u" }, { platform: "win32" }).TMPDIR).toBe(os.tmpdir());
  });
  it("preserves profile identity", () => {
    expect(serviceEnv({ OPENCLAW_PROFILE: "work" }, { platform: "darwin" })).toMatchObject({
      OPENCLAW_SYSTEMD_UNIT: "openclaw-gateway-work.service",
      OPENCLAW_WINDOWS_TASK_NAME: "OpenClaw Gateway (work)",
      OPENCLAW_LAUNCHD_LABEL: "ai.openclaw.work",
    });
  });
  it("does not persist ambient proxy variables", () => {
    const proxies = {
      HTTP_PROXY: " http://proxy:7890 ",
      HTTPS_PROXY: "https://proxy:7890",
      NO_PROXY: "localhost,127.0.0.1",
      http_proxy: "http://proxy:7890",
      all_proxy: "socks5://proxy:1080",
    };
    const env = serviceEnv(proxies);
    for (const key of Object.keys(proxies)) {
      expect(env[key]).toBeUndefined();
    }
  });
  it("omits Windows PATH so tasks inherit the current shell path", () => {
    const env = serviceEnv(
      { HOME: "C:\\Users\\u", PATH: "C:\\Windows\\System32;C:\\Tools" },
      { platform: "win32" },
    );
    expect(env).not.toHaveProperty("PATH");
    expect(env.OPENCLAW_WINDOWS_TASK_NAME).toBe("OpenClaw Gateway");
  });
  it.each([
    [undefined, "--max-old-space-size=8192"],
    ["/custom/launcher", ""],
  ])("retains only direct Bun's prior heap budget (wrapper=%s)", (wrapper, expected) => {
    vi.spyOn(os, "totalmem").mockReturnValue(65536 * 1024 ** 2);
    vi.spyOn(hostMemory, "readProcessMemoryLimitBytes").mockReturnValue(0);
    expect(serviceEnv({ OPENCLAW_WRAPPER: wrapper }, { runtime: "bun" }).NODE_OPTIONS).toBe(
      expected,
    );
  });
  it.each([
    [undefined, ""],
    ["--require /tmp/preload.js --max_old_space_size=6144", "--max-old-space-size=6144"],
  ])("filters ambient options and existing service options %s", (existingNodeOptions, expected) => {
    const env = { NODE_OPTIONS: "--require /tmp/preload.js --max-old-space-size=16384" };
    expect(serviceEnv(env, { existingNodeOptions }).NODE_OPTIONS).toBe(expected);
  });
  it("builds a profile node environment without Gateway heap or inherited compile cache", () => {
    const environment = buildNodeServiceEnvironment({
      env: { HOME: "/Users/u", OPENCLAW_PROFILE: "work", NODE_COMPILE_CACHE: "/tmp/ambient-cache" },
      platform: "darwin",
    });
    expect(environment).toMatchObject({
      OPENCLAW_PROFILE: "work",
      OPENCLAW_LAUNCHD_LABEL: "ai.openclaw.node.work",
      OPENCLAW_SYSTEMD_UNIT: "openclaw-node-work",
      OPENCLAW_WINDOWS_TASK_NAME: "OpenClaw Node (work)",
      NODE_DISABLE_COMPILE_CACHE: "1",
    });
    expect([environment.NODE_OPTIONS, environment.NODE_COMPILE_CACHE]).toEqual([
      undefined,
      undefined,
    ]);
  });
  it("keeps approved node config includes readable from the service working directory", () => {
    const root = tempDirs.make("node-service-includes-");
    const configDir = path.join(root, "config");
    const sharedDir = path.join(root, "shared");
    fs.mkdirSync(configDir);
    fs.mkdirSync(sharedDir);
    fs.writeFileSync(path.join(sharedDir, "node.json5"), "{ browserProxy: { enabled: false } }");
    const environment = buildNodeServiceEnvironment({
      env: { HOME: root, OPENCLAW_INCLUDE_ROOTS: path.relative(process.cwd(), sharedDir) },
    });
    vi.spyOn(process, "cwd").mockReturnValue(configDir);
    const readInclude = (env: NodeJS.ProcessEnv) =>
      readNodeInclude(env, configDir, "../shared/node.json5");
    expect(readInclude(environment)).toEqual({ nodeHost: { browserProxy: { enabled: false } } });
    expect(() => readInclude(buildNodeServiceEnvironment({ env: { HOME: root } }))).toThrow(
      /Include path escapes config directory/,
    );
  });
  it.each([undefined, "", " \t ", path.delimiter])(
    "preserves an explicit empty include selection through service startup: %j",
    (selection) => {
      const root = tempDirs.make("node-service-empty-includes-");
      const configDir = path.join(root, "config");
      const sharedDir = path.join(root, "shared");
      fs.mkdirSync(configDir);
      fs.mkdirSync(sharedDir);
      fs.writeFileSync(path.join(sharedDir, "node.json5"), "{ browserProxy: { enabled: false } }");
      const stateEnvPath = path.join(configDir, ".env");
      fs.writeFileSync(stateEnvPath, `OPENCLAW_INCLUDE_ROOTS=${sharedDir}\n`);
      const environment = parseSystemdInlineEnvironment(
        buildSystemdUnit({
          programArguments: ["/usr/bin/openclaw", "node", "run"],
          environment: buildNodeServiceEnvironment({
            env: { HOME: root, OPENCLAW_INCLUDE_ROOTS: selection },
          }),
        }),
      );
      loadGlobalRuntimeDotEnvFiles({ env: environment, stateEnvPath });
      const readInclude = () => readNodeInclude(environment, configDir, "../shared/node.json5");
      if (selection === undefined) {
        expect(readInclude()).toEqual({ nodeHost: { browserProxy: { enabled: false } } });
      } else {
        expect(readInclude).toThrow(/Include path escapes config directory/);
      }
    },
  );
  it("refuses node include roots that would authorize another directory after serialization", () => {
    const root = tempDirs.make("node-service-include-delimiter-");
    const configDir = path.join(root, "config");
    const workingDir = path.join(root, `working${path.delimiter}part`);
    const sharedDir = path.join(workingDir, "shared");
    const widenedDir = path.join(root, "working");
    fs.mkdirSync(configDir);
    fs.mkdirSync(sharedDir, { recursive: true });
    fs.mkdirSync(widenedDir);
    fs.writeFileSync(path.join(widenedDir, "node.json5"), "{ browserProxy: { enabled: false } }");
    vi.spyOn(process, "cwd").mockReturnValue(workingDir);
    const env = { HOME: root, OPENCLAW_INCLUDE_ROOTS: "./shared" };
    const readInclude = (environment: NodeJS.ProcessEnv) =>
      readNodeInclude(environment, configDir, "../working/node.json5");

    expect(resolveIncludeRoots(env)).toEqual([sharedDir]);
    expect(() => readInclude(env)).toThrow(/Include path escapes config directory/);
    expect(() => readInclude(buildNodeServiceEnvironment({ env }))).toThrow(
      "Cannot save OPENCLAW_INCLUDE_ROOTS without changing the approved directories.",
    );
  });
  it.each([
    ["node-home", path.resolve("node-home")],
    ["undefined", undefined],
  ])("saves OPENCLAW_HOME=%s for the node service", (value, expected) => {
    const environment = buildNodeServiceEnvironment({ env: { HOME: home, OPENCLAW_HOME: value } });
    expect(environment.OPENCLAW_HOME).toBe(expected);
  });
});

it.each([
  [{ HOME: "/home/$&user", OPENCLAW_STATE_DIR: "~/state" }, path.resolve("/home/$&user/state")],
  [{ OPENCLAW_STATE_DIR: "C:\\State\\openclaw" }, "C:\\State\\openclaw"],
])("resolves state paths literally: %j", (env, expected) => {
  expect(resolveGatewayStateDir(env)).toBe(expected);
});

describe("process-owned egress trust", () => {
  it.each(["darwin", "linux", "win32"] as const)(
    "does not persist a Gateway CA on %s",
    (platform) => {
      const env = {
        HOME: home,
        NODE_EXTRA_CA_CERTS: "/state/a/secret-egress-proxy/gateway-expired/trust-bundle.pem",
      };
      for (const environment of [
        buildServiceEnvironment({ env, platform, port: 18789 }),
        buildNodeServiceEnvironment({ env, platform }),
      ]) {
        expect(environment.NODE_EXTRA_CA_CERTS).not.toEqual(
          expect.stringContaining("secret-egress-proxy"),
        );
      }
    },
  );
});

describe("macOS service trust", () => {
  it.each([undefined, "/etc/ssl/cert.pem"])(
    "uses the system trust store, not the stale /etc/ssl/cert.pem (inherited %s)",
    (inherited) => {
      const env = { HOME: home, NODE_EXTRA_CA_CERTS: inherited };
      for (const environment of [
        buildServiceEnvironment({ env, platform: "darwin", port: 18789 }),
        buildNodeServiceEnvironment({ env, platform: "darwin" }),
      ]) {
        expect(environment.NODE_USE_SYSTEM_CA).toBe("1");
        expect(environment.NODE_EXTRA_CA_CERTS).toBeUndefined();
      }
    },
  );
});
