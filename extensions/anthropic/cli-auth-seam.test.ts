import fs from "node:fs/promises";
import path from "node:path";
import { createWindowsCmdShimFixture, withTempDir } from "openclaw/plugin-sdk/test-env";
import { withRestoredMocks } from "openclaw/plugin-sdk/test-node-mocks";
import * as windowsSpawn from "openclaw/plugin-sdk/windows-spawn";
import { beforeEach, expect, it, vi } from "vitest";

const runCommand = vi.hoisted(() => vi.fn());

// mock-isolation: auth status fixtures must not execute the host's Claude CLI.
vi.mock("openclaw/plugin-sdk/process-runtime", () => ({ runUtf8CommandWithTimeout: runCommand }));

const { probeClaudeCliAuthStatus } = await import("./cli-auth-api.js");
const actual = await vi.importActual<typeof import("openclaw/plugin-sdk/process-runtime")>(
  "openclaw/plugin-sdk/process-runtime",
);

beforeEach(() => {
  runCommand.mockReset();
});

function mockStatus(payload: unknown, code: number | null = 0) {
  const termination = code === null ? "timeout" : "exit";
  const stdout = typeof payload === "string" ? payload : JSON.stringify(payload);
  runCommand.mockResolvedValue({ code, termination, stdout });
}

it("asks Claude CLI for its active account and returns only safe display fields", async () => {
  const account = {
    authMethod: "claude.ai",
    email: "account@example.test",
    subscriptionType: "max",
    orgId: "demo-organization",
  };
  mockStatus({
    loggedIn: true,
    ...account,
    email: " account@example.test ",
    orgId: "demo-organization",
    accessToken: "synthetic-access-token",
  });

  expect(await probeClaudeCliAuthStatus({ command: "/test/claude" })).toEqual({
    status: "available",
    ...account,
  });

  expect(runCommand).toHaveBeenCalledWith(
    ["/test/claude", "auth", "status", "--json"],
    expect.objectContaining({ timeoutMs: 10_000, killProcessTree: true }),
  );
});

it.each([
  ["/claude/config", { configDirectory: "/claude/config" }],
  ["relative/config", {}],
])("reports only an absolute Claude config directory: %s", async (configDirectory, expected) => {
  mockStatus({ loggedIn: true, authMethod: "claude.ai", configDirectory });
  expect(await probeClaudeCliAuthStatus({ command: "/test/claude" })).toEqual({
    status: "available",
    authMethod: "claude.ai",
    ...expected,
  });
});

it.each(['["CLAUDE_CODE_OAUTH_TOKEN"]', "CLAUDE_CODE_OAUTH_TOKEN, OTHER"])(
  "keeps the runtime child's preserved login: %s",
  async (preserve) => {
    mockStatus({ loggedIn: true, authMethod: "oauth_token" });

    const result = await probeClaudeCliAuthStatus({
      command: "/test/claude",
      env: {
        OPENCLAW_LIVE_CLI_BACKEND_PRESERVE_ENV: preserve,
        CLAUDE_CODE_OAUTH_TOKEN: "synthetic-preserved-token",
        ANTHROPIC_API_KEY: "synthetic-cleared-api-key",
      },
    });
    expect(result).toEqual({ status: "available", authMethod: "oauth_token" });

    const baseEnv = runCommand.mock.calls[0]?.[1]?.baseEnv;
    expect(baseEnv?.CLAUDE_CODE_OAUTH_TOKEN).toBe("synthetic-preserved-token");
    expect(baseEnv).not.toHaveProperty("ANTHROPIC_API_KEY");
  },
);

it("runs a Windows Claude npm shim selected by PATH", () =>
  withTempDir("anthropic-cli-auth-", async (dir) => {
    const home = await fs.realpath(dir);
    const shimPath = path.join(home, "claude.cmd");
    const scriptPath = path.join(home, "node_modules", "@anthropic-ai", "claude-code", "cli.cjs");
    const configDir = path.join(home, "selected account");
    const account = { authMethod: "claude.ai", email: "windows@example.test" };
    await createWindowsCmdShimFixture({
      shimPath,
      scriptPath,
      shimLine: [
        "GOTO start\r\n:find_dp0\r\nSET dp0=%~dp0\r\nEXIT /b\r\n:start\r\nCALL :find_dp0",
        `"${process.execPath}" "%dp0%\\node_modules\\@anthropic-ai\\claude-code\\cli.cjs" %*`,
      ].join("\r\n"),
    });
    await fs.writeFile(
      scriptPath,
      `
        const assert = require("node:assert/strict");
        assert.deepEqual(process.argv.slice(2), ["auth", "status", "--json"]);
        assert.equal(process.env.ANTHROPIC_API_KEY, undefined);
        assert.equal(process.env.CLAUDE_CODE_OAUTH_TOKEN, undefined);
        assert.equal(process.env.CLAUDE_CONFIG_DIR, ${JSON.stringify(configDir)});
        process.stdout.write(${JSON.stringify(JSON.stringify({ loggedIn: true, ...account }))});
      `,
    );
    runCommand.mockImplementation(actual.runUtf8CommandWithTimeout);
    const resolveProgram = windowsSpawn.resolveWindowsSpawnProgram;
    const resolver = vi
      .spyOn(windowsSpawn, "resolveWindowsSpawnProgram")
      .mockImplementation((params) => resolveProgram({ ...params, platform: "win32" }));
    // Resolve the Windows wrapper, then execute its real JS entrypoint on the host platform.
    await withRestoredMocks([resolver], async () => {
      const result = await probeClaudeCliAuthStatus({
        env: {
          PATH: `${home};${path.dirname(process.execPath)}`,
          PATHEXT: ".CMD;.EXE;.BAT",
          HOME: home,
          USERPROFILE: home,
          ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
          ANTHROPIC_API_KEY: "synthetic-ignored-api-key",
          CLAUDE_CODE_OAUTH_TOKEN: "synthetic-ignored-token",
          CLAUDE_CONFIG_DIR: configDir,
        },
      });
      expect(result).toEqual({ status: "available", ...account });
      expect(runCommand).toHaveBeenCalledWith(
        [process.execPath, scriptPath, "auth", "status", "--json"],
        expect.any(Object),
      );
    });
  }));

it.each([
  [
    { loggedIn: true, authMethod: "unknown-method", email: "inactive@example.test" },
    0,
    { status: "available" },
  ],
  [{ loggedIn: false }, 0, { status: "missing" }],
  [{ loggedIn: false }, 1, { status: "missing" }],
  ["keychain unavailable", 1, { status: "unreadable" }],
  [{}, 0, { status: "unreadable" }],
  [{ loggedIn: "false" }, 0, { status: "unreadable" }],
  [{ loggedIn: true }, 1, { status: "unreadable" }],
  [{ loggedIn: true }, null, { status: "timeout", timeoutMs: 10_000 }],
] as const)("auth status %j / %s", async (payload, code, expected) => {
  mockStatus(payload, code);
  expect(await probeClaudeCliAuthStatus()).toEqual(expected);
});

it("reports a host without the Claude executable as not installed", () =>
  withTempDir("anthropic-cli-auth-", async (dir) => {
    runCommand.mockImplementation(actual.runUtf8CommandWithTimeout);
    expect(
      await probeClaudeCliAuthStatus({
        command: path.join(dir, "missing-claude"),
        env: { HOME: dir, PATH: dir },
      }),
    ).toEqual({
      status: "not-installed",
    });
  }));

it("does not turn a cancelled probe into a logged-out account", async () => {
  const controller = new AbortController();
  const reason = new Error("native auth cancelled");
  runCommand.mockImplementation(async () => {
    controller.abort(reason);
    return { code: null, termination: "signal", stdout: "" };
  });
  await expect(probeClaudeCliAuthStatus({ signal: controller.signal })).rejects.toBe(reason);
});

it.skipIf(process.platform === "win32")(
  "lets a cancelled probe finish Claude's token refresh and release its lock",
  () =>
    withTempDir("anthropic-cli-auth-", async (dir) => {
      const lock = path.join(dir, ".oauth_refresh.lock");
      const claude = path.join(dir, "claude");
      // Models Claude Code: `auth status` holds the refresh lock while it refreshes the token.
      await fs.writeFile(
        claude,
        `#!${process.execPath}\nconst fs = require("node:fs");\nfs.mkdirSync(${JSON.stringify(lock)});\nsetTimeout(() => { fs.rmdirSync(${JSON.stringify(lock)}); process.stdout.write('{"loggedIn":true}'); }, 500);\n`,
        { mode: 0o755 },
      );
      runCommand.mockImplementation(actual.runUtf8CommandWithTimeout);
      const controller = new AbortController();
      const reason = new Error("discovery cancelled mid-refresh");
      const probe = probeClaudeCliAuthStatus({ command: claude, signal: controller.signal });
      await vi.waitFor(() => expect(fs.stat(lock)).resolves.toBeDefined(), { interval: 5 });
      controller.abort(reason);
      await expect(probe).rejects.toBe(reason);
      await expect(fs.stat(lock)).rejects.toMatchObject({ code: "ENOENT" });
    }),
);

it.each([
  [
    { loggedIn: true, authMethod: "claude.ai", email: "chosen@example.test", orgId: "chosen-org" },
    true,
  ],
  [{ loggedIn: true, authMethod: "claude.ai", email: "other@example.test" }, false],
  [{ loggedIn: true, authMethod: "api_key", email: "chosen@example.test" }, false],
  [{ loggedIn: true, authMethod: "oauth_token", email: "chosen@example.test" }, false],
  [
    { loggedIn: true, authMethod: "claude.ai", email: "chosen@example.test", orgId: "other-org" },
    false,
  ],
  [{ loggedIn: false }, false],
])(
  "requires the confirmed native subscription account before dispatch: %j",
  async (status, accepted) => {
    const { verifyClaudeNativeAccount } = await import("./native-account.js");
    mockStatus({ ...status, configDirectory: "/selected-claude-account" });
    const result = verifyClaudeNativeAccount(
      { directory: "/selected-claude-account", email: "chosen@example.test", orgId: "chosen-org" },
      { PATH: process.env.PATH, ANTHROPIC_API_KEY: "synthetic-api-key" },
    );
    if (accepted) {
      await expect(result).resolves.toBeUndefined();
    } else {
      await expect(result).rejects.toThrow("No API key or other account was used");
    }
    expect(runCommand.mock.calls[0]?.[1]?.baseEnv).toMatchObject({
      CLAUDE_CONFIG_DIR: "/selected-claude-account",
    });
    expect(runCommand.mock.calls[0]?.[1]?.baseEnv).not.toHaveProperty("ANTHROPIC_API_KEY");
  },
);
