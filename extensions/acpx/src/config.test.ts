import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { resolveAcpxPluginConfig, resolveAcpxPluginRoot } from "./config.js";

const workspaceDir = path.resolve("/tmp/openclaw-acpx");
const resolve = (
  rawConfig?: unknown,
  options: Omit<Parameters<typeof resolveAcpxPluginConfig>[0], "rawConfig"> = {},
) => resolveAcpxPluginConfig({ workspaceDir, rawConfig, ...options });

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

it("resolves state independently of the session working directory", () => {
  const stateDir = path.resolve("/tmp/openclaw-state");
  vi.stubEnv("OPENCLAW_STATE_DIR", stateDir);
  const resolved = resolve();
  expect(resolved).toMatchObject({
    cwd: workspaceDir,
    stateDir: path.join(stateDir, "acpx"),
    permissionMode: "approve-reads",
    nonInteractivePermissions: "fail",
    timeoutSeconds: 120,
    probeAgent: undefined,
  });
  expect(resolved.agents).toStrictEqual({});
  expect(resolve({ stateDir: workspaceDir }, { stateDir }).stateDir).toBe(workspaceDir);
  expect(resolve({}, { stateDir: workspaceDir }).stateDir).toBe(path.join(workspaceDir, "acpx"));
});

it.each([
  ["win32", String.raw`node "say \"hello\""`, ["node", 'say "hello"']],
  ["linux", String.raw`node ./some\ file.js ""`, ["node", "./some file.js", ""]],
] as const)("preserves %s command syntax: %s", (platform, command, expected) => {
  vi.spyOn(process, "platform", "get").mockReturnValue(platform);
  const config = resolve({ agents: { fixture: { command, args: ["suffix"] } } });
  expect(config.agents.fixture).toEqual([...expected, "suffix"]);
});

it.each([
  [{ agents: { custom: { command: "node 'unfinished argument" } } }, "unterminated quote"],
  [{ probeAgent: "" }, /probeAgent must be a non-empty string/],
] as const)("rejects invalid config %j", (config, error) => {
  expect(() => resolve(config)).toThrow(error);
});

it("passes agent process env lists through and leaves them unset by default", () => {
  const resolved = resolve();
  expect(resolved.agentProcessEnvAllow).toBeUndefined();
  expect(resolved.agentProcessEnvBlock).toBeUndefined();
  expect(
    resolve({ agentProcessEnvAllow: [], agentProcessEnvBlock: ["OPENCLAW_GATEWAY_TOKEN"] }),
  ).toMatchObject({
    agentProcessEnvAllow: [],
    agentProcessEnvBlock: ["OPENCLAW_GATEWAY_TOKEN"],
  });
});

it.each([
  ["agentProcessEnvBlock", "OPENCLAW_GATEWAY_TOKEN"],
  ["agentProcessEnvBlock", [""]],
  ["agentProcessEnvBlock", ["NAME=value"]],
  ["agentProcessEnvAllow", [" PATH"]],
  ["agentProcessEnvAllow", ["NUL\u0000NAME"]],
  ["agentProcessEnvAllow", [42]],
] as const)("rejects invalid %s %j", (key, value) => {
  expect(() => resolve({ [key]: value })).toThrow(
    `${key} must be an array of environment variable names`,
  );
});

it("reserves managed bridge names without configuring a server command", () => {
  expect(resolve({ pluginToolsMcpBridge: true, openClawToolsMcpBridge: true }).mcpServers).toEqual(
    {},
  );
  expect(() =>
    resolve({
      pluginToolsMcpBridge: true,
      mcpServers: { "openclaw-plugin-tools": { command: "node" } },
    }),
  ).toThrow("mcpServers.openclaw-plugin-tools is reserved when pluginToolsMcpBridge=true");
});

it("resolves the plugin root from shared dist chunk paths", () => {
  const moduleUrl = new URL("../../../dist/extensions/acpx/service-shared.js", import.meta.url)
    .href;

  expect(resolveAcpxPluginRoot(moduleUrl)).toBe(path.resolve("extensions/acpx"));
});
