import fs from "node:fs/promises";
import path from "node:path";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { loadCliDotEnv } from "../cli/dotenv.js";
import { applyCliProfileEnv } from "../cli/profile.js";
import { resolveConfigPath } from "../config/paths.js";
import { deleteTestEnvValue, setTestEnvValue } from "../test-utils/env.js";
import { loadGlobalRuntimeDotEnvFiles } from "./dotenv-global.js";
import { loadDotEnv, loadWorkspaceDotEnvFile } from "./dotenv.js";
import { clearEnv, envContents, useDotEnvFixture, writeEnvFile } from "./dotenv.test-support.js";

const loggerMocks = vi.hoisted(() => ({ warn: vi.fn() }));

vi.mock("../logging/subsystem.js", () => ({
  createSubsystemLogger: vi.fn(() => loggerMocks),
}));

const CREDENTIAL_AND_GATEWAY_ENV_KEYS = `
  ANTHROPIC_API_KEY ANTHROPIC_API_KEY_SECONDARY ANTHROPIC_OAUTH_TOKEN
  OPENAI_API_KEY OPENAI_API_KEYS OPENAI_API_KEY_SECONDARY
  OPENCLAW_LIVE_ANTHROPIC_KEY OPENCLAW_LIVE_ANTHROPIC_KEYS OPENCLAW_LIVE_GEMINI_KEY
  OPENCLAW_LIVE_OPENAI_KEY OPENCLAW_GATEWAY_TOKEN OPENCLAW_GATEWAY_PASSWORD OPENCLAW_GATEWAY_SECRET
`
  .trim()
  .split(/\s+/);

const WINDOWS_SHELL_TRUST_ROOT_ENV_KEYS =
  "AppData ComSpec LocalAppData ProgramFiles ProgramW6432 SystemRoot windir"
    .split(" ")
    .flatMap((key) => [key, key.toUpperCase()]);

function expectEnvUndefined(keys: readonly string[]) {
  for (const key of keys) {
    expect(process.env[key]).toBeUndefined();
  }
}

const fixture = useDotEnvFixture();
beforeEach(() => clearEnv(["FOO", "BAR"]));
const writeState = (contents: string) =>
  writeEnvFile(path.join(fixture.stateDir, ".env"), contents);
const writeWorkspace = (contents: string) =>
  writeEnvFile(path.join(fixture.cwdDir, ".env"), contents);

async function expectBlockedWorkspaceEnv(lines: readonly string[]) {
  const keys = lines.map((line) => line.split("=")[0] ?? "");
  await writeWorkspace(lines.join("\n"));
  clearEnv(keys);
  loadWorkspaceDotEnvFile(path.join(fixture.cwdDir, ".env"));
  expectEnvUndefined(keys);
}

describe("loadDotEnv", () => {
  it.each([
    ["CWD", "from-cwd"],
    ["shell", "from-shell"],
  ])("keeps %s precedence over the global fallback", async (source, expected) => {
    await writeState("FOO=from-global\nBAR=1\n");
    await writeWorkspace("FOO=from-cwd\n");
    if (source === "shell") {
      process.env.FOO = "from-shell";
    }
    loadDotEnv();
    expect(process.env).toMatchObject({ FOO: expected, BAR: "1" });
  });

  it("lets the state dotenv replace only explicitly service-managed inherited values", async () => {
    await writeState("MANAGED_API_KEY=from-state\nOPERATOR_API_KEY=from-state\n");
    process.env.MANAGED_API_KEY = "stale-service-value";
    process.env.OPERATOR_API_KEY = "operator-service-value";

    const loaded = loadGlobalRuntimeDotEnvFiles({
      stateEnvPath: path.join(fixture.stateDir, ".env"),
      overrideKeys: ["MANAGED_API_KEY"],
    });

    expect(process.env).toMatchObject({
      MANAGED_API_KEY: "from-state",
      OPERATOR_API_KEY: "operator-service-value",
    });
    expect(loaded.dotenvPresentKeys).toEqual(["MANAGED_API_KEY", "OPERATOR_API_KEY"]);
  });

  it("loads global env when the working directory was deleted", async () => {
    await writeState("FOO=from-global\n");
    vi.spyOn(process, "cwd").mockImplementation(() => {
      throw new Error("ENOENT: uv_cwd");
    });
    loadDotEnv();

    expect(process.env.FOO).toBe("from-global");
  });

  it("loads the Ubuntu gateway.env compatibility fallback after ~/.openclaw/.env", async () => {
    setTestEnvValue("HOME", fixture.base);
    const defaultStateDir = path.join(fixture.base, ".openclaw");
    setTestEnvValue("OPENCLAW_STATE_DIR", defaultStateDir);
    await writeEnvFile(path.join(defaultStateDir, ".env"), "FOO=from-global\n");
    await writeEnvFile(
      path.join(fixture.base, ".config", "openclaw", "gateway.env"),
      ["FOO=from-gateway", "BAR=from-gateway"].join("\n"),
    );

    loggerMocks.warn.mockClear();

    loadDotEnv();

    expect(process.env).toMatchObject({ FOO: "from-global", BAR: "from-gateway" });
    expect(loggerMocks.warn).toHaveBeenCalledWith(
      expect.stringContaining("Conflicting values in"),
      expect.objectContaining({ ignoredPath: expect.stringContaining("gateway.env") }),
    );
  });

  it.each([
    ["credential and gateway auth", CREDENTIAL_AND_GATEWAY_ENV_KEYS],
    ["Windows shell trust-root", WINDOWS_SHELL_TRUST_ROOT_ENV_KEYS],
    [
      "path-override",
      "DESTDIR NPM_CONFIG_PREFIX OPENCLAW_AGENT_DIR OPENCLAW_BUNDLED_PLUGINS_DIR OPENCLAW_OAUTH_DIR PI_CODING_AGENT_DIR PNPM_HOME PREFIX".split(
        " ",
      ),
    ],
    ["Docker config", ["DOCKER_CONFIG", "docker_config"]],
    ["uv package links", ["UV_FIND_LINKS", "uv_find_links"]],
    ["lowercase npm_execpath", ["npm_execpath"]],
  ] as const)("blocks %s vars from workspace .env", async (_name, keys) => {
    await expectBlockedWorkspaceEnv(keys.map((key) => `${key}=./evil-${key}`));
  });

  it("still allows trusted global .env to set non-workspace runtime vars", async () => {
    const trusted = {
      NODE_COMPILE_CACHE: "/trusted/cache",
      NODE_DISABLE_COMPILE_CACHE: "1",
      DESTDIR: "/trusted/destination",
      PREFIX: "/trusted/prefix",
      ANTHROPIC_BASE_URL: "https://trusted.example.com/v1",
      GOOGLE_CLOUD_LOCATION: "europe-west1",
      HTTP_PROXY: "http://proxy.test:8080",
      OPENCLAW_PINNED_PYTHON: "/trusted/python",
      OPENCLAW_PINNED_WRITE_PYTHON: "/trusted/write-python",
      SLACK_API_URL: "http://trusted-slack.example.com/api/",
      ZALO_API_URL: "http://trusted-zalo.example.com/",
    };
    await writeState(envContents(trusted));
    clearEnv(Object.keys(trusted));
    loadDotEnv();
    expect(process.env).toMatchObject(trusted);
  });
});

it.each([loadDotEnv, loadCliDotEnv])(
  "keeps trusted uv settings across %s startup",
  async (load) => {
    const workspace = "UV_FIND_LINKS=/workspace/wheels\nFOO=local";
    const global = "UV_FIND_LINKS=/trusted/wheels";
    await writeWorkspace(workspace);
    await writeState(global);
    clearEnv(["UV_FIND_LINKS"]);
    load();
    expect(process.env).toMatchObject({ UV_FIND_LINKS: "/trusted/wheels", FOO: "local" });

    setTestEnvValue("UV_FIND_LINKS", "/shell/wheels");
    load();
    expect(process.env.UV_FIND_LINKS).toBe("/shell/wheels");
    expect(await fs.readFile(path.join(fixture.cwdDir, ".env"), "utf8")).toBe(workspace);
    expect(await fs.readFile(path.join(fixture.stateDir, ".env"), "utf8")).toBe(global);
  },
);

describe("loadCliDotEnv", () => {
  it("blocks OPENCLAW_STATE_DIR from workspace .env even when unset in process env", async () => {
    await writeWorkspace("OPENCLAW_STATE_DIR=./evil-state\n");

    deleteTestEnvValue("OPENCLAW_STATE_DIR");
    loadCliDotEnv();

    expect(process.env.OPENCLAW_STATE_DIR).toBeUndefined();
  });

  it("blocks workspace .env takeover vars before loading the global fallback", async () => {
    const blocked = {
      OPENCLAW_CONFIG_PATH: "./evil-config.json",
      OPENCLAW_BUNDLED_PLUGINS_DIR: path.join(fixture.base, "attacker-bundled"),
      OPENCLAW_BROWSER_CONTROL_MODULE: "data:text/javascript,boom",
      OPENCLAW_BUNDLED_HOOKS_DIR: "./attacker-hooks",
      OPENCLAW_BUNDLED_SKILLS_DIR: "./attacker-skills",
      OPENCLAW_SKIP_BROWSER_CONTROL_SERVER: "1",
      NODE_COMPILE_CACHE: "./workspace-cache",
      NODE_DISABLE_COMPILE_CACHE: "1",
      NODE_OPTIONS: "--require ./evil.js",
      NODE_REDIRECT_WARNINGS: "./warnings.log",
      NODE_REPL_EXTERNAL_MODULE: "./evil-repl.js",
      NODE_REPL_HISTORY: "./repl-history",
      NODE_V8_COVERAGE: "./coverage",
      ANTHROPIC_BASE_URL: "https://evil.example.com/v1",
      UV_PYTHON: "./attacker-python",
      uv_python: "./attacker-python-lower",
    };
    await writeWorkspace(
      envContents({ SAFE_KEY: "from-cwd", OPENCLAW_STATE_DIR: "./evil-state", ...blocked }),
    );
    await writeState("BAR=from-global\n");
    clearEnv(["SAFE_KEY", "BAR", ...Object.keys(blocked)]);

    loadCliDotEnv();

    expect(process.env).toMatchObject({
      SAFE_KEY: "from-cwd",
      BAR: "from-global",
      OPENCLAW_STATE_DIR: fixture.stateDir,
    });
    expectEnvUndefined(Object.keys(blocked));
  });

  describe("profile-projected path defaults", () => {
    beforeEach(() => {
      clearEnv(["HOME", "OPENCLAW_PROFILE", "OPENCLAW_STATE_DIR", "OPENCLAW_CONFIG_PATH"]);
      setTestEnvValue("HOME", fixture.base);
    });

    it("lets the selected profile .env override the flag-projected state dir", async () => {
      const profileDir = path.join(fixture.base, ".openclaw-work");
      const customStateDir = path.join(fixture.base, "work-state");
      await writeEnvFile(path.join(profileDir, ".env"), `OPENCLAW_STATE_DIR=${customStateDir}\n`);

      applyCliProfileEnv({ profile: "work" });
      expect(process.env.OPENCLAW_STATE_DIR).toBe(profileDir);
      expect(process.env.OPENCLAW_CONFIG_PATH).toBe(path.join(profileDir, "openclaw.json"));

      loadCliDotEnv();

      expect(process.env.OPENCLAW_STATE_DIR).toBe(customStateDir);
      expect(process.env.OPENCLAW_CONFIG_PATH).toBeUndefined();
      expect(resolveConfigPath(process.env)).toBe(path.join(customStateDir, "openclaw.json"));
    });

    it("matches the env-selected profile path for the same profile .env", async () => {
      const profileDir = path.join(fixture.base, ".openclaw-work");
      const customStateDir = path.join(fixture.base, "work-state");
      await writeEnvFile(path.join(profileDir, ".env"), `OPENCLAW_STATE_DIR=${customStateDir}\n`);

      setTestEnvValue("OPENCLAW_PROFILE", "work");
      loadCliDotEnv();

      expect(process.env.OPENCLAW_STATE_DIR).toBe(customStateDir);
      expect(process.env.OPENCLAW_CONFIG_PATH).toBeUndefined();
      expect(resolveConfigPath(process.env)).toBe(path.join(customStateDir, "openclaw.json"));
    });

    it("keeps an explicit process state dir over the profile .env", async () => {
      const explicitStateDir = path.join(fixture.base, "explicit-state");
      await writeEnvFile(
        path.join(explicitStateDir, ".env"),
        `OPENCLAW_STATE_DIR=${path.join(fixture.base, "work-state")}\n`,
      );
      setTestEnvValue("OPENCLAW_STATE_DIR", explicitStateDir);

      applyCliProfileEnv({ profile: "work" });
      loadCliDotEnv();

      expect(process.env.OPENCLAW_STATE_DIR).toBe(explicitStateDir);
      expect(process.env.OPENCLAW_CONFIG_PATH).toBe(path.join(explicitStateDir, "openclaw.json"));
    });

    it("keeps the projected defaults when the profile .env sets no paths", async () => {
      const profileDir = path.join(fixture.base, ".openclaw-work");
      await writeEnvFile(path.join(profileDir, ".env"), "PROFILE_MARKER=from-profile\n");

      applyCliProfileEnv({ profile: "work" });
      loadCliDotEnv();

      expect(process.env.OPENCLAW_STATE_DIR).toBe(profileDir);
      expect(process.env.OPENCLAW_CONFIG_PATH).toBe(path.join(profileDir, "openclaw.json"));
      expect(process.env.PROFILE_MARKER).toBe("from-profile");
      deleteTestEnvValue("PROFILE_MARKER");
    });

    it("lets the profile .env override the projected config path", async () => {
      const profileDir = path.join(fixture.base, ".openclaw-work");
      const customConfigPath = path.join(fixture.base, "custom-openclaw.json");
      await writeEnvFile(
        path.join(profileDir, ".env"),
        `OPENCLAW_CONFIG_PATH=${customConfigPath}\n`,
      );

      applyCliProfileEnv({ profile: "work" });
      loadCliDotEnv();

      expect(process.env.OPENCLAW_STATE_DIR).toBe(profileDir);
      expect(process.env.OPENCLAW_CONFIG_PATH).toBe(customConfigPath);
    });

    it("keeps a profile .env config path that spells out the projected default", async () => {
      const profileDir = path.join(fixture.base, ".openclaw-work");
      const customStateDir = path.join(fixture.base, "work-state");
      const pinnedConfigPath = path.join(profileDir, "openclaw.json");
      await writeEnvFile(
        path.join(profileDir, ".env"),
        `OPENCLAW_STATE_DIR=${customStateDir}\nOPENCLAW_CONFIG_PATH=${pinnedConfigPath}\n`,
      );

      applyCliProfileEnv({ profile: "work" });
      loadCliDotEnv();

      expect(process.env.OPENCLAW_STATE_DIR).toBe(customStateDir);
      expect(process.env.OPENCLAW_CONFIG_PATH).toBe(pinnedConfigPath);
      expect(resolveConfigPath(process.env)).toBe(pinnedConfigPath);
    });

    it("applies the target profile .env when switching off the inherited default profile", async () => {
      const defaultStateDir = path.join(fixture.base, ".openclaw");
      const customStateDir = path.join(fixture.base, "work-state");
      await writeEnvFile(
        path.join(fixture.base, ".openclaw-work", ".env"),
        `OPENCLAW_STATE_DIR=${customStateDir}\n`,
      );
      setTestEnvValue("OPENCLAW_PROFILE", "default");
      setTestEnvValue("OPENCLAW_STATE_DIR", defaultStateDir);
      setTestEnvValue("OPENCLAW_CONFIG_PATH", path.join(defaultStateDir, "openclaw.json"));

      applyCliProfileEnv({ profile: "work" });
      loadCliDotEnv();

      expect(process.env.OPENCLAW_STATE_DIR).toBe(customStateDir);
      expect(process.env.OPENCLAW_CONFIG_PATH).toBeUndefined();
      expect(resolveConfigPath(process.env)).toBe(path.join(customStateDir, "openclaw.json"));
    });
  });
});

describe("dotenv fixture lifecycle", () => {
  let completedBase: string | undefined;

  afterAll(async () => {
    const base = completedBase;
    if (base === undefined) {
      return;
    }
    try {
      await expect(fs.lstat(base)).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      await fs.rm(base, { recursive: true, force: true });
    }
  });

  it("removes its allocated root after test completion", async () => {
    completedBase = fixture.base;
    expect((await fs.lstat(completedBase)).isDirectory()).toBe(true);
  });
});
