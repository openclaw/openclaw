import fs from "node:fs/promises";
import path from "node:path";
import { createWindowsCmdShimFixture, withTempDir } from "openclaw/plugin-sdk/test-env";
import { withRestoredMocks } from "openclaw/plugin-sdk/test-node-mocks";
import * as windowsSpawn from "openclaw/plugin-sdk/windows-spawn";
import { beforeEach, expect, it, vi } from "vitest";

const runCommand = vi.hoisted(() => vi.fn());
const startOwnedProcess = vi.hoisted(() =>
  vi.fn<typeof import("openclaw/plugin-sdk/process-runtime").createOwnedStdioProcess>(),
);

// mock-isolation: auth status fixtures must not execute the host's Claude CLI.
vi.mock("openclaw/plugin-sdk/process-runtime", async (importOriginal) => ({
  ...(await importOriginal<typeof import("openclaw/plugin-sdk/process-runtime")>()),
  runUtf8CommandWithTimeout: runCommand,
  createOwnedStdioProcess: startOwnedProcess,
}));

const { probeClaudeCliAuthStatus } = await import("./cli-auth-api.js");
const actual = await vi.importActual<typeof import("openclaw/plugin-sdk/process-runtime")>(
  "openclaw/plugin-sdk/process-runtime",
);

beforeEach(() => {
  runCommand.mockReset();
  startOwnedProcess.mockReset();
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
      await expect(result).rejects.toThrow("not sent through an API key or another account");
      await expect(result).rejects.toMatchObject({
        name: "ProviderAuthFailure",
        reason: "refresh_rejected",
        recovery: "restart",
      });
    }
    expect(runCommand.mock.calls[0]?.[1]?.baseEnv).toMatchObject({
      CLAUDE_CONFIG_DIR: "/selected-claude-account",
    });
    expect(runCommand.mock.calls[0]?.[1]?.baseEnv).not.toHaveProperty("ANTHROPIC_API_KEY");
  },
);

it.skipIf(process.platform === "win32").each([
  { defaultDirectory: true, accepted: true, different: false, matching: false },
  { defaultDirectory: false, accepted: true, different: false, matching: false },
  { defaultDirectory: false, accepted: false, different: false, matching: false },
  { defaultDirectory: false, accepted: true, different: true, matching: false },
  { defaultDirectory: true, accepted: true, different: false, matching: true },
  { defaultDirectory: false, accepted: true, different: false, matching: true },
  { defaultDirectory: false, accepted: false, different: false, matching: true },
  { defaultDirectory: false, accepted: true, different: true, matching: true },
])(
  "restores only the consented native login: %j",
  async ({ defaultDirectory, accepted, different, matching }) => {
    await withTempDir("claude-reauth-", async (home) => {
      const directory = path.join(home, defaultDirectory ? ".claude" : "saved-account");
      await fs.mkdir(directory, { recursive: true });
      await fs.writeFile(path.join(directory, "native-history"), "existing native session");
      const loginPath = path.join(directory, "fixture-login.json");
      const previousLogin = matching
        ? JSON.stringify({ loggedIn: true, renewed: false })
        : undefined;
      if (previousLogin) {
        await fs.writeFile(loginPath, previousLogin);
      }
      const bin = path.join(home, "bin");
      await fs.mkdir(bin);
      await fs.writeFile(
        path.join(bin, "claude"),
        `#!${process.execPath}
const fs = require("node:fs"), path = require("node:path"), readline = require("node:readline");
const dir = process.env.CLAUDE_CONFIG_DIR || path.join(process.env.HOME, ".claude");
const file = path.join(dir, "fixture-login.json"), args = process.argv.slice(2);
const login = () => fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : { loggedIn: false };
if (process.env.ANTHROPIC_API_KEY) throw new Error("API key forwarded to native login");
if (args[0] === "auth" && args[1] === "status") { console.log(JSON.stringify({ authMethod: "claude.ai", email: "chosen@example.test", orgId: "chosen-org", configDirectory: dir, ...login() })); process.exit(0); }
if (args.includes("--help")) { console.log("auth login --claudeai"); process.exit(0); }
if (args[0] === "auth" && args[1] === "login") {
  process.stdin.once("data", code => { fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(file, JSON.stringify({ loggedIn: true, renewed: true, ...(code.toString().trim() === "different" ? { email: "other@example.test", orgId: "other-org" } : {}) })); process.exit(0); });
  console.log("https://claude.ai/oauth/authorize?state=fixture&code_challenge=fixture");
} else {
  readline.createInterface({ input: process.stdin }).on("line", line => { const msg = JSON.parse(line); if (!login().loggedIn) throw new Error("Wrong native login used for models"); console.log(JSON.stringify({ type: "control_response", response: { subtype: "success", request_id: msg.request_id, response: { commands: [], models: [{ value: "default", resolvedModel: "claude-sonnet-4-5", displayName: "Fixture model" }] } } })); });
}
`,
        { mode: 0o700 },
      );
      const { createQueuedWizardPrompter, createRuntimeEnv } =
        await import("openclaw/plugin-sdk/plugin-test-runtime");
      const { CLAUDE_CLI_NATIVE_AUTH_MARKER } = await import("./cli-constants.js");
      const { runClaudeSubscriptionAuth } = await import("./subscription-auth.js");
      const { verifyClaudeNativeAccount } = await import("./native-account.js");
      const prompts = createQueuedWizardPrompter({
        selectValues: [
          "claude-cli:saved",
          different ? "different" : "sign-in",
          "use",
          "claude-sonnet-4-5",
        ],
        confirmValues: [accepted],
        textValues: [different ? "different" : "approved"],
      });
      const profile = {
        profileId: "claude-cli:saved",
        credential: {
          type: "api_key" as const,
          provider: "claude-cli",
          key: CLAUDE_CLI_NATIVE_AUTH_MARKER,
          email: "chosen@example.test",
          metadata: {
            nativeRuntime: "claude-cli",
            modelFallback: "stop",
            claudeConfigDirectory: directory,
            claudeOrgId: "chosen-org",
            ...(defaultDirectory ? { claudeConfigSelector: "default" } : {}),
          },
        },
      };
      const config = { agents: { defaults: { model: "anthropic/existing-api" } } };
      const original = structuredClone({ profile, config });
      const env = {
        HOME: home,
        PATH: bin + path.delimiter + path.dirname(process.execPath),
        ANTHROPIC_API_KEY: "synthetic-api-key",
      };
      const executable = path.join(bin, "claude");
      const resolveProgram = windowsSpawn.resolveWindowsSpawnProgram;
      const program = vi
        .spyOn(windowsSpawn, "resolveWindowsSpawnProgram")
        .mockImplementation((params) => {
          if (params.command !== "claude" && params.command !== executable) {
            throw new Error("Refusing a non-fixture Claude executable");
          }
          return resolveProgram({ ...params, command: executable });
        });
      runCommand.mockImplementation((argv, options) => {
        if (argv[0] !== executable) {
          throw new Error("Refusing a non-fixture status command");
        }
        return actual.runUtf8CommandWithTimeout(argv, options);
      });
      startOwnedProcess.mockImplementation((options) => {
        if (options.argv[0] !== executable) {
          throw new Error("Refusing a non-fixture owned process");
        }
        return actual.createOwnedStdioProcess(options);
      });
      try {
        const openUrl = vi.fn(async () => {});
        const result = runClaudeSubscriptionAuth({
          config,
          existingProfiles: [profile],
          env,
          agentDir: path.join(home, "agent"),
          workspaceDir: home,
          runtime: createRuntimeEnv(),
          prompter: prompts.prompter,
          isRemote: true,
          openUrl,
          oauth: {
            createVpsAwareHandlers: () => {
              throw new Error("unexpected OAuth client");
            },
          },
        });
        if (!accepted && !different) {
          await expect(result).rejects.toThrow("declined");
          expect(openUrl).not.toHaveBeenCalled();
        } else {
          const connected = await result;
          expect(connected.profiles[0]!.profileId === profile.profileId).toBe(!different);
          const credential = connected.profiles[0]!.credential;
          if (credential.type !== "api_key") {
            throw new Error("Expected a native account reference");
          }
          expect(credential.metadata?.claudeConfigDirectory === directory).toBe(!different);
          if (different) {
            expect(credential.email).toBe("other@example.test");
          } else {
            await expect(
              verifyClaudeNativeAccount(
                {
                  directory,
                  email: profile.credential.email,
                  orgId: "chosen-org",
                  defaultDirectory,
                },
                env,
              ),
            ).resolves.toBeUndefined();
            expect(connected.connection?.detail).toContain("saved native login was restored");
          }
        }
        if (matching) {
          expect(prompts.select.mock.calls[1]?.[0]).toMatchObject({
            initialValue: "use",
            options: expect.arrayContaining([
              expect.objectContaining({ value: "sign-in", label: "Sign in again to this account" }),
            ]),
          });
        }
        if (!accepted || different) {
          if (previousLogin) {
            expect(await fs.readFile(loginPath, "utf8")).toBe(previousLogin);
          } else {
            await expect(fs.access(loginPath)).rejects.toThrow();
          }
        } else {
          expect(JSON.parse(await fs.readFile(loginPath, "utf8"))).toMatchObject({
            loggedIn: true,
            renewed: true,
          });
        }
        expect(prompts.confirm).toHaveBeenCalledTimes(different ? 0 : 1);
        if (!different) {
          expect(prompts.confirm).toHaveBeenCalledWith(
            expect.objectContaining({
              initialValue: false,
              message: expect.stringContaining("shared by existing chats"),
            }),
          );
        }
        expect(await fs.readFile(path.join(directory, "native-history"), "utf8")).toBe(
          "existing native session",
        );
        expect({ profile, config }).toEqual(original);
      } finally {
        program.mockRestore();
      }
    });
  },
);

it.skipIf(process.platform === "win32")(
  "recovers an unfinished native sign-in only after confirming its account",
  () =>
    withTempDir("claude-unfinished-", async (home) => {
      const id = "b7b8f08c-9847-4dec-8334-bc0975812234";
      const agentDir = path.join(home, "agent");
      const directory = path.join(agentDir, "claude-accounts", id);
      const bin = path.join(home, "bin");
      await fs.mkdir(directory, { recursive: true });
      await fs.mkdir(bin);
      await fs.writeFile(path.join(bin, "claude"), "#!/bin/sh\nexit 1\n", { mode: 0o700 });
      const nativeLogin = "native-owned login bytes";
      await fs.writeFile(path.join(directory, "fixture-login"), nativeLogin);
      runCommand.mockImplementation(async (argv, options) => {
        expect(argv.slice(1)).toEqual(["auth", "status", "--json"]);
        const selected = options?.baseEnv?.CLAUDE_CONFIG_DIR;
        return {
          code: 0,
          termination: "exit",
          stdout: JSON.stringify(
            selected === directory
              ? {
                  loggedIn: true,
                  authMethod: "claude.ai",
                  email: "unfinished@example.test",
                  orgId: "unfinished-org",
                  configDirectory: directory,
                }
              : { loggedIn: false },
          ),
        };
      });
      startOwnedProcess.mockRejectedValue(new Error("Fixture model menu unavailable"));
      const { createQueuedWizardPrompter, createRuntimeEnv } =
        await import("openclaw/plugin-sdk/plugin-test-runtime");
      const { runClaudeSubscriptionAuth } = await import("./subscription-auth.js");
      const prompts = createQueuedWizardPrompter({ selectValues: [`unfinished:${id}`, "use"] });
      const openUrl = vi.fn(async () => {});
      const config = { agents: { defaults: { model: "anthropic/existing-api" } } };
      const result = await runClaudeSubscriptionAuth({
        config,
        existingProfiles: [],
        env: { HOME: home, PATH: bin },
        agentDir,
        workspaceDir: home,
        runtime: createRuntimeEnv(),
        prompter: prompts.prompter,
        isRemote: true,
        openUrl,
        oauth: {
          createVpsAwareHandlers: () => {
            throw new Error("unexpected OAuth");
          },
        },
      });
      expect(prompts.select).toHaveBeenCalledTimes(2);
      expect(prompts.select.mock.calls[0]?.[0]).toMatchObject({
        options: expect.arrayContaining([
          expect.objectContaining({
            value: `unfinished:${id}`,
            label: "Interrupted Claude sign-in",
            hint: expect.stringContaining("Started "),
          }),
        ]),
      });
      expect(prompts.select.mock.calls[1]?.[0]).toMatchObject({
        message: expect.stringContaining("Confirm the account"),
      });
      expect(prompts.confirm).not.toHaveBeenCalled();
      expect(openUrl).not.toHaveBeenCalled();
      expect(result.profiles[0]?.credential).toMatchObject({
        type: "api_key",
        email: "unfinished@example.test",
        metadata: { claudeConfigDirectory: directory, claudeOrgId: "unfinished-org" },
      });
      expect(config).toEqual({ agents: { defaults: { model: "anthropic/existing-api" } } });
      expect(await fs.readFile(path.join(directory, "fixture-login"), "utf8")).toBe(nativeLogin);
    }),
);

it("starts a different account independently of the ambient login", () =>
  withTempDir("claude-new-account-", async (home) => {
    const agentDir = path.join(home, "agent");
    await fs.mkdir(path.join(agentDir, "claude-accounts", "b7b8f08c-9847-4dec-8334-bc0975812234"), {
      recursive: true,
    });
    mockStatus({
      loggedIn: true,
      authMethod: "claude.ai",
      email: "previous@example.test",
      orgId: "previous-org",
      configDirectory: path.join(home, ".claude"),
    });
    const { createTestWizardPrompter, createRuntimeEnv } =
      await import("openclaw/plugin-sdk/plugin-test-runtime");
    const { runClaudeSubscriptionAuth } = await import("./subscription-auth.js");
    const stoppedAtNewSignIn = new Error("new sign-in choice inspected");
    let selections = 0;
    await expect(
      runClaudeSubscriptionAuth({
        config: {},
        env: { HOME: home, PATH: home },
        agentDir,
        workspaceDir: home,
        runtime: createRuntimeEnv(),
        isRemote: true,
        openUrl: async () => {
          throw new Error("unexpected authorization");
        },
        oauth: {
          createVpsAwareHandlers: () => {
            throw new Error("unexpected OAuth");
          },
        },
        prompter: {
          ...createTestWizardPrompter(),
          select: async (options) => {
            selections++;
            if (selections === 1) {
              const option = options.options.find((entry) => entry.value === "new");
              if (!option) {
                throw new Error("Missing new-account choice");
              }
              return option.value;
            }
            expect(options.options).toEqual([{ value: "sign-in", label: "Continue to Claude" }]);
            throw stoppedAtNewSignIn;
          },
        },
      }),
    ).rejects.toBe(stoppedAtNewSignIn);
    expect(selections).toBe(2);
    expect(startOwnedProcess).not.toHaveBeenCalled();
  }));
