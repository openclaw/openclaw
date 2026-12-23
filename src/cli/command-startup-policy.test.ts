import { afterEach, expect, it, vi } from "vitest";
import { resolveCliStartupPolicy } from "./command-startup-policy.js";

function resolvePolicy(
  command: string,
  params: Partial<Parameters<typeof resolveCliStartupPolicy>[0]> = {},
) {
  return resolveCliStartupPolicy({
    commandPath: command.split(" "),
    jsonOutputMode: false,
    ...params,
  });
}
afterEach(() => vi.unstubAllEnvs());

it("leaves reset config and state preparation to onboarding", () => {
  expect(resolvePolicy("onboard").skipConfigGuard).toBe(false);
  for (const command of ["onboard", "setup"]) {
    for (const params of [
      { argv: ["node", "openclaw", command, "--reset"] },
      { options: { reset: true } },
    ]) {
      expect(resolvePolicy(command, params)).toMatchObject({
        skipConfigGuard: true,
        validateConfigOnly: true,
        loadPlugins: false,
      });
    }
  }
});

it("leaves config and state alone for an onboarding status query", () => {
  for (const params of [
    { argv: ["node", "openclaw", "onboard", "--status", "--json"] },
    { options: { status: true } },
  ]) {
    expect(resolvePolicy("onboard", params)).toMatchObject({
      skipConfigGuard: true,
      loadPlugins: false,
    });
  }
});

it("defers gateway installs with a runtime expectation", () => {
  expect(resolvePolicy("gateway install").skipConfigGuard).toBe(false);
  expect(
    resolvePolicy("gateway install", {
      options: { expectedRuntimePin: "{}" },
      jsonOutputMode: true,
    }).skipConfigGuard,
  ).toBe(true);
});

it("maps the static skip policy to config admission", () => {
  expect(resolvePolicy("config file").skipConfigGuard).toBe(true);
});
it("uses process env banner suppression when startup env is omitted", () => {
  vi.stubEnv("OPENCLAW_HIDE_BANNER", "1");
  expect(resolvePolicy("status").hideBanner).toBe(true);
  expect(resolvePolicy("status", { env: {} }).hideBanner).toBe(false);
});

it.each(["node worker", "approvals native", "exec-approvals native"])(
  "validates config without startup maintenance and reserves stdout for %s",
  (command) => {
    expect(resolvePolicy(command)).toMatchObject({
      hideBanner: true,
      loadPlugins: false,
      suppressDoctorStdout: true,
      validateConfigOnly: true,
      skipConfigGuard: false,
    });
  },
);

it.each(["node run", "approvals get", "approvals set"])(
  "keeps normal startup for %s",
  (command) => {
    expect(resolvePolicy(command).validateConfigOnly).toBeUndefined();
  },
);

it.each([
  ["mcp serve", true],
  ["acp", true],
  ["mcp list", false],
  ["acp client", false],
  ["status", false],
] as const)("reserves stdout only for protocol command %s: %s", (command, suppressed) => {
  expect(resolvePolicy(command).suppressDoctorStdout).toBe(suppressed);
});

it("keeps the bare sessions listing on stdout while --json still reserves it", () => {
  expect(resolvePolicy("sessions").suppressDoctorStdout).toBe(false);
  expect(resolvePolicy("sessions", { jsonOutputMode: true }).suppressDoctorStdout).toBe(true);
});

it("uses validate-only config guard for gateway-mode tui and full config guard for local modes", () => {
  expect(resolvePolicy("tui", { argv: ["node", "openclaw", "tui"] })).toMatchObject({
    validateConfigOnly: true,
    skipConfigGuard: false,
  });
  expect(
    resolvePolicy("tui", { argv: ["node", "openclaw", "tui", "--local"] }).validateConfigOnly,
  ).toBeUndefined();
  expect(resolvePolicy("chat", { argv: ["node", "openclaw", "chat"] }).validateConfigOnly).toBe(
    undefined,
  );
  expect(
    resolvePolicy("terminal", { argv: ["node", "openclaw", "terminal"] }).validateConfigOnly,
  ).toBeUndefined();
});
