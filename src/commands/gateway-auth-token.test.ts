import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { withEnvAsync } from "../test-utils/env.js";
import { createNonExitingRuntimeEnv } from "../test-utils/plugin-runtime-env.js";
import { gatewayAuthTokenCommand } from "./gateway-auth-token.js";

const mocks = vi.hoisted(() => ({
  readConfigFileSnapshot: vi.fn(),
  resolveCommandSecretRefsViaGateway: vi.fn(),
  isTerminalInteractive: vi.fn(() => true),
}));

vi.mock("../config/config.js", () => ({
  readConfigFileSnapshot: mocks.readConfigFileSnapshot,
}));

vi.mock("../cli/command-secret-gateway.js", () => ({
  resolveCommandSecretRefsViaGateway: mocks.resolveCommandSecretRefsViaGateway,
}));

vi.mock("../cli/terminal-interactivity.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../cli/terminal-interactivity.js")>()),
  isTerminalInteractive: mocks.isTerminalInteractive,
}));

afterEach(() => vi.unstubAllEnvs());

const runtime = vi.mocked(createNonExitingRuntimeEnv());

const tokenRef = { source: "env", provider: "default", id: "GATEWAY_TOKEN" } as const;
const tokenConfig = { gateway: { auth: { mode: "token", token: tokenRef } } } as const;
function setConfig(sourceConfig: OpenClawConfig) {
  mocks.readConfigFileSnapshot.mockResolvedValue({ valid: true, sourceConfig, config: {} });
}
function setResolvedConfig(resolvedConfig: OpenClawConfig) {
  mocks.resolveCommandSecretRefsViaGateway.mockResolvedValue({
    resolvedConfig,
    diagnostics: [],
    targetStatesByPath: { "gateway.auth.token": "resolved_gateway" },
    hadUnresolvedTargets: false,
  });
}
async function expectRefusal(message: string, env: NodeJS.ProcessEnv = {}) {
  Object.entries(env).forEach(([name, value]) => vi.stubEnv(name, value));
  await expect(gatewayAuthTokenCommand(runtime)).rejects.toThrow(message);
  expect(mocks.resolveCommandSecretRefsViaGateway).not.toHaveBeenCalled();
  expect(runtime.writeStdout).not.toHaveBeenCalled();
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv("OPENCLAW_PROFILE", undefined);
  vi.stubEnv("OPENCLAW_CONTAINER_HINT", undefined);
  vi.stubEnv("OPENCLAW_GATEWAY_TOKEN", undefined);
  vi.stubEnv("OPENCLAW_GATEWAY_PASSWORD", undefined);
  setConfig(tokenConfig);
  setResolvedConfig({ gateway: { auth: { mode: "token", token: "resolved-value" } } });
});

it("prints only the resolved token for an interactive operator", async () => {
  vi.stubEnv("OPENCLAW_GATEWAY_TOKEN", "environment-value");

  await gatewayAuthTokenCommand(runtime);

  expect(mocks.resolveCommandSecretRefsViaGateway).toHaveBeenCalledWith({
    config: tokenConfig,
    commandName: "gateway auth-token",
    targetIds: new Set(["gateway.auth.token"]),
    mode: "enforce_resolved",
    allowedPaths: new Set(["gateway.auth.token"]),
  });
  expect(runtime.writeStdout).toHaveBeenCalledWith("resolved-value\n");
  expect(runtime.log).not.toHaveBeenCalled();
  expect(runtime.error).not.toHaveBeenCalled();
});

it("diagnoses a redaction marker returned by an older Gateway instead of revealing it", async () => {
  setResolvedConfig({ gateway: { auth: { mode: "token", token: "__OPENCLAW_REDACTED__" } } });
  await expect(gatewayAuthTokenCommand(runtime)).rejects.toThrow("openclaw doctor --fix");
  expect(runtime.writeStdout).not.toHaveBeenCalled();
});

it("reports a config read failure instead of calling the config invalid", async () => {
  mocks.readConfigFileSnapshot.mockResolvedValue({
    valid: false,
    path: "/tmp/openclaw.json",
    readError: new Error("EACCES"),
    issues: [{ path: "", message: "read failed: EACCES", errorCode: "CONFIG_READ_FAILED" }],
  });

  await expectRefusal("Config could not be read at /tmp/openclaw.json");
});

it("refuses non-interactive output before reading config or secrets", async () => {
  mocks.isTerminalInteractive.mockReturnValueOnce(false);
  await expect(gatewayAuthTokenCommand(runtime)).rejects.toThrow("outside an interactive terminal");

  expect(mocks.readConfigFileSnapshot).not.toHaveBeenCalled();
  expect(mocks.resolveCommandSecretRefsViaGateway).not.toHaveBeenCalled();
  expect(runtime.writeStdout).not.toHaveBeenCalled();
});

it("keeps the profile in the interactive terminal hint", async () => {
  mocks.isTerminalInteractive.mockReturnValueOnce(false);
  await withEnvAsync({ OPENCLAW_PROFILE: "work" }, () =>
    expectRefusal("openclaw --profile work gateway auth-token --show"),
  );
});

it("keeps the profile in the invalid config hint", async () => {
  mocks.readConfigFileSnapshot.mockResolvedValueOnce({ valid: false, issues: [] });
  await withEnvAsync({ OPENCLAW_PROFILE: "work" }, () =>
    expectRefusal("openclaw --profile work doctor --fix"),
  );
});

it.each([
  ["--profile work", { OPENCLAW_PROFILE: "work" }],
  ["--profile default", { OPENCLAW_PROFILE: "default" }],
  ["--profile dev", { OPENCLAW_PROFILE: "dev" }],
  ["--container demo", { OPENCLAW_CONTAINER_HINT: "demo" }],
])("keeps %s in the token generation hint", async (flags, env) => {
  setConfig({});
  setResolvedConfig({});
  await withEnvAsync(env, async () => {
    await expect(gatewayAuthTokenCommand(runtime)).rejects.toThrow(
      `openclaw ${flags} doctor --generate-gateway-token`,
    );
  });
});

it("fails actionably when no configured token is available", async () => {
  setConfig({ gateway: { auth: { mode: "token" } } });
  setResolvedConfig({ gateway: { auth: { mode: "token" } } });

  await expect(gatewayAuthTokenCommand(runtime)).rejects.toThrow(
    "openclaw doctor --generate-gateway-token",
  );

  expect(runtime.writeStdout).not.toHaveBeenCalled();
});

it("does not fall back to ambient env when the configured SecretRef is unresolved", async () => {
  mocks.resolveCommandSecretRefsViaGateway.mockRejectedValue(
    new Error("gateway.auth.token SecretRef is unresolved"),
  );

  vi.stubEnv("OPENCLAW_GATEWAY_TOKEN", "ambient-fallback");
  await expect(gatewayAuthTokenCommand(runtime)).rejects.toThrow(
    "gateway.auth.token SecretRef is unresolved",
  );

  expect(runtime.writeStdout).not.toHaveBeenCalled();
});

it("refuses an inactive token when auth mode is trusted-proxy", async () => {
  setConfig({
    gateway: {
      auth: { mode: "trusted-proxy", token: "stale-token", password: "active-password" },
    },
  });
  await expectRefusal("Gateway auth mode is trusted-proxy");
});

it("requires an explicit mode when token and password are both configured", async () => {
  setConfig({ gateway: { auth: { token: "candidate-token", password: "candidate-password" } } });
  await expectRefusal("gateway.auth.mode");
});

it("does not reveal a configured token when an environment password selects password auth", async () => {
  setConfig({ gateway: { auth: { token: "inactive-token" } } });
  await expectRefusal("Gateway auth mode is password", {
    OPENCLAW_GATEWAY_PASSWORD: "active-password",
  });
});

it("refuses to recover credentials from a remote-client config", async () => {
  setConfig({ gateway: { mode: "remote", auth: { mode: "token", token: "stale-local-token" } } });
  await expectRefusal("must run on the Gateway host");
});
