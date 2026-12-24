import path from "node:path";
import { Command } from "commander";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { GATEWAY_CLIENT_CAPS } from "../../packages/gateway-protocol/src/client-info.js";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { CallGatewayOptions } from "../gateway/call.js";
import { defaultRuntime, ExitError } from "../runtime.js";
import { restoreMocksAndEnvs } from "../test-utils/mock-cleanup.js";
import { registerModelsCli } from "./models-cli.js";
import { createCliTtyMock } from "./test-runtime-capture.js";

const mocks = vi.hoisted(() => ({
  domain: vi.fn(async () => undefined),
  getRuntimeConfig: vi.fn(() => ({})),
  readConfig: vi.fn(async (): Promise<{ valid: boolean; runtimeConfig: OpenClawConfig }> => ({
    valid: true,
    runtimeConfig: { agents: { entries: { main: {} } } },
  })),
  gateway: vi.fn(async (opts: CallGatewayOptions): Promise<unknown> =>
    opts.method === "models.authStatus"
      ? { ts: 1, providers: [], agentScopedApiKeyPaste: true }
      : { provider: "openai", profileId: "openai:manual" },
  ),
  readKey: vi.fn(async (opts?: { provider?: string; agent?: string; profileId?: string }) => ({
    provider: opts?.provider ?? "openai",
    apiKey: "synthetic-api-key",
    ...(opts?.profileId ? { profileId: opts.profileId } : {}),
    agentId: opts?.agent,
  })),
  readLogin: vi.fn(async (_opts: { agent?: string }, sessionId: string) => ({
    sessionId,
    authChoice: "fixture/device",
    agentId: _opts.agent,
  })),
  wizard: vi.fn(async () => {}),
}));

// mock-isolation: A delegated command must not initialize mutation-capable config.
vi.mock("../config/config.js", () => ({
  getRuntimeConfig: mocks.getRuntimeConfig,
  readConfigFileSnapshot: mocks.readConfig,
  loadConfig: mocks.getRuntimeConfig,
  captureRuntimeConfigAsyncReader: () => async () => mocks.getRuntimeConfig(),
}));
// mock-isolation: Supply inert key input without reading the test runner's terminal.
vi.mock("../commands/models/auth-gateway.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../commands/models/auth-gateway.js")>()),
  readGatewayApiKeyParams: mocks.readKey,
}));
// mock-isolation: Routing tests must not prompt for or execute provider authentication.
vi.mock("../commands/models/auth-login-gateway.js", () => ({
  readGatewayLoginParams: mocks.readLogin,
  runGatewayLoginWizard: mocks.wizard,
}));
// mock-isolation: Observe owner routing without connecting to a real Gateway.
vi.mock("../gateway/call.js", () => ({
  callGateway: mocks.gateway,
  isGatewayClientRequestError: () => false,
}));
vi.mock("../infra/gateway-state-owner.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../infra/gateway-state-owner.js")>()),
  captureGatewayStateOwner: () => undefined,
}));
vi.mock("../infra/gateway-lock.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../infra/gateway-lock.js")>()),
  readActiveGatewayLockIdentity: async () => ({
    pid: process.pid + 1,
    ownerId: "synthetic-gateway-owner",
    port: 18789,
  }),
}));
// mock-isolation: Refusal must precede provider prompts, config loads, and store access.
vi.mock("../commands/models/auth.js", () => ({
  modelsAuthAddCommand: mocks.domain,
  modelsAuthLoginCommand: mocks.domain,
  modelsAuthPasteApiKeyCommand: mocks.domain,
  modelsAuthPasteTokenCommand: mocks.domain,
  modelsAuthSetupTokenCommand: mocks.domain,
}));
// mock-isolation: Refusal must precede provider prompts, config loads, and store access.
vi.mock("../commands/models/auth-list.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../commands/models/auth-list.js")>()),
  modelsAuthListCommand: mocks.domain,
}));
// mock-isolation: Refusal must precede provider prompts, config loads, and store access.
vi.mock("../commands/models/auth-activate.js", () => ({ modelsAuthActivateCommand: mocks.domain }));
// mock-isolation: Refusal must precede provider prompts, config loads, and store access.
vi.mock("../commands/models/auth-logout.js", () => ({ modelsAuthLogoutCommand: mocks.domain }));
// mock-isolation: Refusal must precede provider prompts, config loads, and store access.
vi.mock("../commands/models/auth-order.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../commands/models/auth-order.js")>()),
  modelsAuthOrderGetCommand: mocks.domain,
  modelsAuthOrderUpdateCommand: mocks.domain,
}));

const roots = useAutoCleanupTempDirTracker(afterEach);
beforeEach(() => {
  vi.clearAllMocks();
  const root = roots.make("models-auth-owner-");
  vi.stubEnv("OPENCLAW_STATE_DIR", root);
  vi.stubEnv("OPENCLAW_CONFIG_PATH", path.join(root, "openclaw.json"));
});
afterEach(restoreMocksAndEnvs);

async function runAuth(args: string | string[]) {
  const program = new Command().enablePositionalOptions();
  registerModelsCli(program);
  await program.parseAsync(["models", ...(typeof args === "string" ? args.split(" ") : args)], {
    from: "user",
  });
}

function expectNoLocalAdmission() {
  expect(mocks.domain).not.toHaveBeenCalled();
  expect(mocks.getRuntimeConfig).not.toHaveBeenCalled();
}

it.each([
  "add",
  "activate synthetic:manual",
  "logout synthetic:manual --yes",
  "setup-token --provider synthetic",
  "paste-token --provider synthetic",
  "order set --provider synthetic synthetic:manual",
  "order clear --provider synthetic",
])(
  "refuses models auth %s before config or credential admission when the Gateway owns state",
  async (args) => {
    await expect(runAuth(`auth ${args}`)).rejects.toMatchObject({
      code: "OWNER_UNAVAILABLE",
      message: expect.stringContaining("stop the Gateway"),
    });
    expect(mocks.gateway).not.toHaveBeenCalled();
    expectNoLocalAdmission();
  },
);

it.each([
  ["list", { profiles: [] }],
  ["order get", { order: null }],
] as const)("honors models --json for Gateway-owned auth %s", async (action, expected) => {
  mocks.gateway.mockResolvedValueOnce({ ts: Date.now(), providers: [] });
  const write = vi.spyOn(defaultRuntime, "writeJson").mockImplementation(() => {});

  await runAuth(`--json auth ${action} --provider openrouter`);

  expect(write.mock.calls[0]?.[0]).toEqual({ agentId: null, provider: "openrouter", ...expected });
  expectNoLocalAdmission();
});

it("delegates models auth list to the live owner via models.authStatus without local admission", async () => {
  const blockedUntil = Date.parse("2026-12-10T12:00:00.000Z");
  const cooldownUntil = Date.parse("2026-12-10T11:30:00.000Z");
  const disabledUntil = Date.parse("2026-12-10T13:00:00.000Z");
  mocks.gateway.mockResolvedValueOnce({
    ts: Date.now(),
    providers: [
      {
        provider: "openrouter",
        authProvider: "openrouter",
        displayName: "OpenRouter",
        status: "static",
        profiles: [
          {
            profileId: "openrouter:default",
            type: "api_key",
            status: "static",
            source: "saved",
            cooldownUntil,
            cooldownReason: "rate_limit",
            cooldownClassification: "rate_limit",
            disabledUntil,
            disabledReason: "auth_permanent",
            blockedUntil,
            blockedReason: "subscription_plan",
            blockedSource: "provider_error",
            blockedScope: "model",
            blockedModel: "openrouter/test-model",
            recoveryHint: "Re-authenticate or replace the API key.",
          },
        ],
        apiKey: { source: "env", envVar: "OPENROUTER_API_KEY", shadowedByProfiles: true },
      },
    ],
  });
  const log = vi.spyOn(defaultRuntime, "log").mockImplementation(() => {});

  await runAuth("auth list --provider openrouter");

  expect(mocks.gateway.mock.calls[0]?.[0]).toMatchObject({
    method: "models.authStatus",
    params: {},
    localPortOverride: 18789,
    requireLocalBackendSharedAuth: true,
    allowLocalBackendAuthNone: true,
  });
  const output = log.mock.calls.flat().join("\n");
  expect(output).toContain("openrouter:default");
  expect(output).toContain(
    "blocked:subscription_plan via provider_error for model openrouter/test-model until 2026-12-10T12:00:00.000Z",
  );
  expect(output).toContain("cooldown:rate_limit until 2026-12-10T11:30:00.000Z");
  expect(output).toContain("disabled:auth_permanent until 2026-12-10T13:00:00.000Z");
  expect(output).toContain("Re-authenticate or replace the API key.");
  expect(output).toContain("OPENROUTER_API_KEY");
  expect(output).toContain("shadowed");
  expectNoLocalAdmission();
});

it("does not report env shadowing when models.authStatus omits shadowedByProfiles", async () => {
  mocks.gateway.mockResolvedValueOnce({
    ts: Date.now(),
    providers: [
      {
        provider: "openrouter",
        authProvider: "openrouter",
        status: "static",
        profiles: [
          {
            profileId: "openrouter:default",
            type: "api_key",
            status: "static",
            source: "saved",
          },
        ],
        apiKey: { source: "env", envVar: "OPENROUTER_API_KEY" },
      },
    ],
  });
  const log = vi.spyOn(defaultRuntime, "log").mockImplementation(() => {});

  await runAuth("auth list --provider openrouter");

  const output = log.mock.calls.flat().join("\n");
  expect(output).toContain("openrouter:default");
  expect(output).not.toContain("shadowed");
  expectNoLocalAdmission();
});

it("delegates models auth order get to the live owner via models.authStatus without local admission", async () => {
  mocks.gateway.mockResolvedValueOnce({
    ts: Date.now(),
    providers: [
      {
        provider: "openrouter",
        authProvider: "openrouter",
        displayName: "OpenRouter",
        status: "static",
        profiles: [
          { profileId: "openrouter:alpha", type: "api_key", status: "static", source: "saved" },
          { profileId: "openrouter:zeta", type: "oauth", status: "ok", source: "saved" },
        ],
        effectiveProfileOrder: ["openrouter:zeta", "openrouter:alpha"],
      },
    ],
  });
  const log = vi.spyOn(defaultRuntime, "log").mockImplementation(() => {});

  await runAuth("auth order get --provider openrouter");

  expect(mocks.gateway.mock.calls[0]?.[0]).toMatchObject({
    method: "models.authStatus",
    params: {},
    localPortOverride: 18789,
    requireLocalBackendSharedAuth: true,
  });
  expect(log.mock.calls.flat().join("\n")).toContain(
    "Auth profile order override: none (effective order: openrouter:zeta, openrouter:alpha)",
  );
  expectNoLocalAdmission();
});

it("delegates paste-api-key --profile-id to the live owner with profile-id capability", async () => {
  mocks.gateway.mockResolvedValueOnce({
    provider: "openrouter",
    profileId: "openrouter:default",
  });
  const log = vi.spyOn(defaultRuntime, "log").mockImplementation(() => {});

  await runAuth("auth paste-api-key --provider openrouter --profile-id openrouter:default");

  expect(mocks.gateway.mock.calls[0]?.[0]).toMatchObject({
    method: "models.authSetApiKey",
    params: {
      provider: "openrouter",
      apiKey: "synthetic-api-key",
      profileId: "openrouter:default",
      expectedOwnerId: "synthetic-gateway-owner",
    },
    requiredCapabilities: [
      "local-state-owner-routing-v1",
      "models-auth-set-api-key-owner-v1",
      "models-auth-set-api-key-profile-id-v1",
    ],
  });
  expect(log.mock.calls).toEqual([["Auth profile: openrouter:default (openrouter/api_key)"]]);
  expectNoLocalAdmission();
});

it("delegates paste-api-key to the live owner without local credential admission", async () => {
  await runAuth("auth paste-api-key --provider openai");
  expect(mocks.gateway.mock.calls[1]?.[0]).toMatchObject({
    method: "models.authSetApiKey",
    params: {
      provider: "openai",
      apiKey: "synthetic-api-key",
      expectedOwnerId: "synthetic-gateway-owner",
    },
    localPortOverride: 18789,
    ignoreEnvUrlOverride: true,
    requireLocalBackendSharedAuth: true,
    allowLocalBackendAuthNone: true,
    scopes: ["operator.admin"],
    requiredCapabilities: ["local-state-owner-routing-v1", "models-auth-set-api-key-owner-v1"],
    assertDispatchCurrent: expect.any(Function),
  });
  expectNoLocalAdmission();
});

it.each(["allowed", "refused", "unavailable"] as const)(
  "uses the live owner’s %s decision before key input without reading saved config",
  async (kind) => {
    const refusal =
      "This agent needs a private OpenAI key.\n\nopenclaw models list --agent work --provider openai";
    vi.stubEnv("OPENCLAW_PROFILE", "default");
    vi.stubEnv("OPENCLAW_CONTAINER_HINT", undefined);
    mocks.gateway.mockResolvedValueOnce({
      ts: 1,
      agentScopedApiKeyPaste: true,
      providers: [
        {
          provider: "openai",
          profiles: [],
          ...(kind === "refused" ? { apiKeyPasteRefusal: refusal } : {}),
        },
      ],
      ...(kind === "unavailable"
        ? { unavailable: { message: "Authentication status unavailable" } }
        : {}),
    });
    const error = vi.spyOn(defaultRuntime, "error").mockImplementation(() => {});
    vi.spyOn(defaultRuntime, "exit").mockImplementation((code) => {
      throw new ExitError(code);
    });
    const run = runAuth("auth paste-api-key --provider openai --agent work");
    if (kind === "allowed") {
      await run;
      expect(mocks.readKey).toHaveBeenCalledOnce();
      expect(mocks.gateway.mock.calls[1]?.[0]).toMatchObject({
        method: "models.authSetApiKey",
        params: { agentId: "work", expectedOwnerId: "synthetic-gateway-owner" },
      });
    } else {
      await expect(run).rejects.toMatchObject({ code: 1 });
      expect(mocks.readKey).not.toHaveBeenCalled();
      expect(mocks.gateway).toHaveBeenCalledTimes(1);
      expect(error.mock.calls.flat().join("\n")).toContain(
        kind === "refused"
          ? "openclaw --profile default models list --agent work --provider openai"
          : "Authentication status unavailable",
      );
    }
    expect(mocks.readConfig).not.toHaveBeenCalled();
    expect(mocks.gateway.mock.calls[0]?.[0]).toMatchObject({
      method: "models.authStatus",
      params: { agentId: "work" },
      localPortOverride: 18789,
      ignoreEnvUrlOverride: true,
      requireLocalBackendSharedAuth: true,
      assertDispatchCurrent: expect.any(Function),
    });
    expectNoLocalAdmission();
  },
);

it("refuses an implicit private paste before input when the owner cannot confirm support", async () => {
  mocks.gateway.mockResolvedValueOnce({
    ts: 1,
    providers: [{ provider: "openai", profiles: [] }],
    sharedApiKeyProviders: ["openai"],
  });
  vi.spyOn(defaultRuntime, "error").mockImplementation(() => {});
  vi.spyOn(defaultRuntime, "exit").mockImplementation((code) => {
    throw new ExitError(code);
  });

  await expect(runAuth("auth paste-api-key --provider openai --agent work")).rejects.toMatchObject({
    code: 1,
  });

  expect(mocks.readKey).not.toHaveBeenCalled();
  expect(mocks.gateway.mock.calls.map(([options]) => options.method)).toEqual([
    "models.authStatus",
  ]);
});

it("prints a copyable live recovery command without terminal controls", async () => {
  const command =
    "openclaw config set 'agents.entries.work.model.primary' 'openai/gpt-4o-mini@openai:manual'";
  mocks.gateway.mockResolvedValueOnce({ ts: 1, providers: [], agentScopedApiKeyPaste: true });
  mocks.gateway.mockResolvedValueOnce({
    provider: "openai",
    profileId: "openai:manual",
    warning: `\u001b[31mAPI key saved.\u001b[0m\n\n${command}\n\nGateway refresh is pending.`,
  });
  const errors = vi.spyOn(defaultRuntime, "error").mockImplementation(() => {});
  vi.spyOn(defaultRuntime, "log").mockImplementation(() => {});

  await runAuth("auth paste-api-key --provider openai --agent work");

  const output = errors.mock.calls.flat().join("\n");
  expect(output.split("\n")).toContain(command);
  expect(output).not.toContain("\u001b");
});

it("prints the live owner's billing-route notices once beside its profile line", async () => {
  const notice =
    "Billing route changed for agents.entries.main.model.primary (agent main): openai/gpt via subscription/OAuth profile openai:account -> openai/gpt via metered API-key profile openai:manual.";
  mocks.gateway.mockResolvedValueOnce({ ts: 1, providers: [], agentScopedApiKeyPaste: true });
  mocks.gateway.mockResolvedValueOnce({
    provider: "openai",
    profileId: "openai:manual",
    billingRouteWarnings: [notice],
  });
  const error = vi.spyOn(defaultRuntime, "error").mockImplementation(() => {});
  const log = vi.spyOn(defaultRuntime, "log").mockImplementation(() => {});

  await runAuth("auth paste-api-key --provider openai");

  expect(error.mock.calls).toEqual([[notice]]);
  expect(log.mock.calls).toEqual([["Auth profile: openai:manual (openai/api_key)"]]);
});

it.each([
  [["login", "--provider", "fixture", "--method", "device"], "writer"],
  [["login-github-copilot"], "writer"],
  [["login", "--provider", "openai", "--method", "api-key"], undefined],
] as const)("delegates %j without loading local credential state", async (args, agent) => {
  await runAuth([...(agent ? ["--agent", agent] : []), "auth", ...args]);
  expect(mocks.gateway.mock.calls[0]?.[0]).toMatchObject({
    method: "models.authLogin",
    params: {
      sessionId: expect.any(String),
      authChoice: "fixture/device",
      agentId: agent,
      expectedOwnerId: "synthetic-gateway-owner",
    },
    requiredCapabilities: ["local-state-owner-routing-v1", "models-auth-login-owner-v1"],
    scopes: ["operator.admin"],
    onResponse: expect.any(Function),
    onSignalAbort: expect.any(Function),
  });
  expectNoLocalAdmission();
});

it.each([
  { stdin: false, stderr: true },
  { stdin: true, stderr: false },
  { stdin: true, stderr: true },
])("offers account naming only on an interactive terminal ($stdin/$stderr)", async (terminal) => {
  const stdin = createCliTtyMock([process.stdin]);
  const stderr = createCliTtyMock([process.stderr]);
  stdin.set(terminal.stdin);
  stderr.set(terminal.stderr);
  try {
    await runAuth("auth login --provider openai --method api-key");
    expect(mocks.gateway.mock.calls[0]?.[0]?.caps).toEqual(
      terminal.stdin && terminal.stderr
        ? [GATEWAY_CLIENT_CAPS.OPTIONAL_AUTH_ACCOUNT_NAME]
        : undefined,
    );
  } finally {
    stderr.restore();
    stdin.restore();
  }
});

it.each(["--profile-id", "--force", "--set-default"])(
  "refuses unrepresentable login option %s before dispatch",
  async (option) => {
    const error = vi.spyOn(defaultRuntime, "error").mockImplementation(() => {});
    vi.spyOn(defaultRuntime, "exit").mockImplementation((code) => {
      throw new ExitError(code);
    });
    await expect(
      runAuth(["auth", "login", option, ...(option === "--profile-id" ? ["custom"] : [])]),
    ).rejects.toMatchObject({ code: 1 });
    expect(error).toHaveBeenCalledWith(expect.stringContaining("cannot be represented"));
    expect(mocks.gateway).not.toHaveBeenCalled();
    expect(mocks.domain).not.toHaveBeenCalled();
    expect(mocks.readLogin).not.toHaveBeenCalled();
  },
);

it.each([
  [true, new ExitError(0), { code: 0 }],
  [
    false,
    new Error('Gateway does not support required capability "models-auth-set-api-key-owner-v1"'),
    { code: "OWNER_REFUSED", message: expect.stringContaining("Update the Gateway") },
  ],
] as const)(
  "does not admit credentials (input cancellation=%s)",
  async (input, error, expected) => {
    (input ? mocks.readKey : mocks.gateway).mockRejectedValueOnce(error);
    await expect(runAuth("auth paste-api-key --provider openai")).rejects.toMatchObject(expected);
    if (input) {
      expect(mocks.gateway.mock.calls.map(([options]) => options.method)).toEqual([
        "models.authStatus",
      ]);
    }
    expectNoLocalAdmission();
  },
);
