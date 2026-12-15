import { beforeEach, expect, it, vi } from "vitest";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import * as execApprovals from "../infra/exec-approvals-store.js";
import {
  buildEmbeddedSandboxInfo,
  resolveEmbeddedExecPermission,
  resolveEmbeddedSandboxInfoExecPolicy,
} from "./embedded-agent-runner/sandbox-info.js";
import { createSandboxTestContext } from "./sandbox/test-fixtures.js";
import type { SandboxContext } from "./sandbox/types.js";

const sandbox = (overrides: Partial<SandboxContext> = {}) =>
  createSandboxTestContext({
    overrides: {
      workspaceDir: "/tmp/openclaw-sandbox",
      workspaceAccess: "none",
      browserAllowHostControl: true,
      browser: {
        bridgeUrl: "http://localhost:9222",
        noVncUrl: "http://localhost:6080",
        containerName: "openclaw-sbx-browser-test",
      },
      ...overrides,
    },
  });
const elevation = { enabled: true, allowed: true, defaultLevel: "full" } as const;
const blocked = {
  allowed: true,
  defaultLevel: "full",
  fullAccessAvailable: false,
  fullAccessBlockedReason: "host-policy",
};
const promptInfo = {
  enabled: true,
  workspaceDir: "/tmp/openclaw-sandbox",
  containerWorkspaceDir: "/workspace",
  workspaceAccess: "none",
  agentWorkspaceMount: undefined,
  browserBridgeUrl: "http://localhost:9222",
  hostBrowserAllowed: true,
  networkDisabled: true,
};
const fullPolicy = { mode: "full", security: "full", ask: "off" } as const;
const elevatedInfo = (
  execPolicy: Parameters<typeof buildEmbeddedSandboxInfo>[2],
  hostPolicy: Parameters<typeof buildEmbeddedSandboxInfo>[3],
) => buildEmbeddedSandboxInfo(sandbox(), elevation, execPolicy, hostPolicy)?.elevated;

beforeEach(() => {
  vi.restoreAllMocks();
  vi.spyOn(execApprovals, "loadExecApprovalsReadOnlyAsync").mockResolvedValue({
    version: 1,
    agents: {},
  });
});

it("omits missing sandbox information", () => {
  expect(buildEmbeddedSandboxInfo()).toBeUndefined();
});
it("maps sandbox context into prompt information", () => {
  expect(buildEmbeddedSandboxInfo(sandbox())).toEqual(promptInfo);
});
it("claims no network state for a networked sandbox", () => {
  const networked = sandbox();
  networked.docker = { ...networked.docker, network: "bridge" };
  expect(buildEmbeddedSandboxInfo(networked)?.networkDisabled).toBeUndefined();
});
const execPermission = (
  config: OpenClawConfig,
  extra: Partial<Parameters<typeof resolveEmbeddedExecPermission>[0]> = {},
) =>
  resolveEmbeddedExecPermission(
    { config, agentId: "main", sandboxAvailable: false, model: {}, ...extra },
    {},
  );
const exec = (settings: NonNullable<OpenClawConfig["tools"]>["exec"]) => ({
  tools: { exec: settings },
});
it.each(["full", "auto", "ask", "allowlist", "deny"] as const)(
  "states the %s gateway exec mode",
  async (mode) => {
    expect(await execPermission(exec({ host: "gateway", mode }))).toBe(mode);
  },
);
it.each([
  [{ security: "allowlist", ask: "on-miss" }, "ask"],
  [{ security: "full", ask: "always" }, undefined],
] as const)("states the mode host approval floors %o leave", async (defaults, expected) => {
  vi.mocked(execApprovals.loadExecApprovalsReadOnlyAsync).mockResolvedValue({
    version: 1,
    defaults,
    agents: {},
  });
  expect(await execPermission(exec({ host: "gateway", mode: "full" }))).toBe(expected);
});
it("applies model ceilings before host approval floors", async () => {
  vi.mocked(execApprovals.loadExecApprovalsReadOnlyAsync).mockResolvedValue({
    version: 1,
    defaults: { security: "full", ask: "always" },
    agents: {},
  });
  const config = {
    tools: { exec: { host: "gateway" }, byProvider: { openai: { exec: { mode: "ask" } } } },
  } satisfies OpenClawConfig;
  const model = { provider: "openai", id: "gpt-test" };
  expect(await execPermission(config, { permissionMode: "full", model: {} })).toBe("full");
  expect(await execPermission(config, { permissionMode: "full", model })).toBeUndefined();
});
it("makes no claim when strict inline eval can still prompt", async () => {
  expect(
    await execPermission(exec({ host: "gateway", mode: "full", strictInlineEval: true })),
  ).toBeUndefined();
});
it.each([
  ["implicit defaults", {}, {}, "sandbox"],
  ["read-only sessions", {}, { permissionMode: "read-only" }, "deny"],
  ["explicit denial", { mode: "deny" }, {}, "deny"],
  ["approval prompts", { mode: "ask" }, {}, undefined],
] as const)("states sandboxed exec for %s", async (_name, settings, extra, expected) => {
  expect(await execPermission(exec(settings), { sandboxAvailable: true, ...extra })).toBe(expected);
});
it("makes no exec claim without a reachable host", async () => {
  expect(await execPermission(exec({ host: "node", mode: "full" }))).toBeUndefined();
  expect(await execPermission(exec({ host: "sandbox" }))).toBeUndefined();
});
it.each([true, false])("blocks full access with required sandbox=%s", (required) => {
  const runtime = { fullAccessAvailable: required, fullAccessBlockedReason: "runtime" } as const;
  const expected = required
    ? { ...blocked, allowed: false, defaultLevel: "off" }
    : { ...blocked, fullAccessBlockedReason: "runtime" };
  expect(
    buildEmbeddedSandboxInfo(sandbox(required ? { required: true } : {}), {
      ...elevation,
      ...runtime,
    })?.elevated,
  ).toEqual(expected);
});
it("uses the effective configured exec policy", async () => {
  const policy = await resolveEmbeddedSandboxInfoExecPolicy(
    {
      config: { tools: { exec: { mode: "auto" } } },
      agentId: "main",
      sandboxAvailable: true,
    },
    {},
  );
  expect(buildEmbeddedSandboxInfo(sandbox(), elevation, policy)?.elevated).toEqual(blocked);
});
it("advertises full access only when host approval floors allow it", () => {
  expect(elevatedInfo(fullPolicy, { security: "allowlist", ask: "off" })).toEqual(blocked);
  expect(elevatedInfo(fullPolicy, { security: "full", ask: "always" })).toEqual(blocked);
  expect(
    elevatedInfo({ ...fullPolicy, ask: "on-miss" }, { security: "full", ask: "on-miss" }),
  ).toEqual({
    allowed: true,
    defaultLevel: "full",
    fullAccessAvailable: true,
  });
});
