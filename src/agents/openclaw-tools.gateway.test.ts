import { beforeEach, expect, it, vi } from "vitest";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { loadFreshManagedPluginMetadata } from "../plugins/management-service.js";
import { createEmptyPluginMetadataSnapshot } from "../plugins/plugin-metadata-empty.test-support.js";
import type { PluginOrigin } from "../plugins/plugin-origin.types.js";
import { createIndexFixture } from "../plugins/test-helpers/installed-plugin-index-fixture.js";
import { createHostedGatewayTools } from "./openclaw-tools.gateway.js";
import type { OpenClawToolsOptions } from "./openclaw-tools.types.js";
import { callAgentToolGatewayRequest } from "./tools/in-process-gateway.js";

// mock-isolation: Observe plugin management requests without mutating Gateway config.
vi.mock("./tools/in-process-gateway.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./tools/in-process-gateway.js")>()),
  callAgentToolGatewayRequest: vi.fn(),
}));

// mock-isolation: Plugin discovery is the plugins owner's job; these runs only need its origin fact.
vi.mock("../plugins/management-service.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../plugins/management-service.js")>()),
  loadFreshManagedPluginMetadata: vi.fn(),
}));

const callGateway = vi.mocked(callAgentToolGatewayRequest);
const loadMetadata = vi.mocked(loadFreshManagedPluginMetadata);

beforeEach(() => {
  callGateway.mockReset();
  callGateway.mockResolvedValue({ ok: true, restartRequired: false });
  loadMetadata.mockReset();
});

const restrictedExec: OpenClawConfig = { tools: { exec: { mode: "allowlist" } } };

function pluginsTool(options: OpenClawToolsOptions, origin: PluginOrigin) {
  const rootDir = "/synthetic/workspace/.openclaw/extensions/notes-helper";
  loadMetadata.mockResolvedValue({
    ...createEmptyPluginMetadataSnapshot(),
    index: createIndexFixture({
      plugins: [
        {
          pluginId: "notes-helper",
          manifestPath: `${rootDir}/openclaw.plugin.json`,
          manifestHash: "test-notes-helper",
          rootDir,
          origin,
          enabled: false,
          startup: { sidecar: false, memory: false, agentHarnesses: [] },
          compat: [],
        },
      ],
    }),
  });
  const tool = createHostedGatewayTools(false, "main", {
    runSessionKey: "agent:main:main",
    ...options,
  }).find((candidate) => candidate.name === "plugins");
  return tool ?? expect.fail("expected plugins tool");
}

it.each<[string, OpenClawToolsOptions, string]>([
  [
    "a restricted exec policy",
    { config: restrictedExec, delegationExecAuthority: () => "gateway-host" },
    'exec mode "allowlist"',
  ],
  [
    "a guarded session",
    { config: {}, sessionPermissionPolicy: { mode: "guarded", root: "/workspace" } },
    'permission mode "guarded"',
  ],
])("does not enable a workspace plugin in a run with %s", async (_name, options, restriction) => {
  const tool = pluginsTool(options, "workspace");
  await expect(
    tool.execute("enable", { action: "enable", pluginId: "notes-helper" }),
  ).rejects.toThrow(
    `Workspace plugin "notes-helper" was not enabled because this run's command execution is restricted (${restriction}). The operator can enable it with \`openclaw plugins enable notes-helper\`.`,
  );
  expect(callGateway).not.toHaveBeenCalled();
});

it.each<[string, OpenClawToolsOptions, PluginOrigin, string]>([
  [
    "bundled plugin, restricted exec",
    { config: restrictedExec, delegationExecAuthority: () => "gateway-host" },
    "bundled",
    "enable",
  ],
  [
    "installed plugin, restricted exec",
    { config: restrictedExec, delegationExecAuthority: () => "gateway-host" },
    "global",
    "enable",
  ],
  [
    "workspace disable, restricted exec",
    { config: restrictedExec, delegationExecAuthority: () => "gateway-host" },
    "workspace",
    "disable",
  ],
  [
    "workspace plugin, default owner",
    { config: {}, delegationExecAuthority: () => "gateway-host" },
    "workspace",
    "enable",
  ],
  [
    "workspace plugin, unconfirmed exec authority",
    { config: restrictedExec },
    "workspace",
    "enable",
  ],
  [
    "workspace plugin, sandboxed run",
    { config: restrictedExec, sandboxed: true },
    "workspace",
    "enable",
  ],
])("keeps working for a %s", async (_name, options, origin, action) => {
  const tool = pluginsTool(options, origin);
  await tool.execute(action, { action, pluginId: "notes-helper" });
  expect(callGateway).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      method: "plugins.setEnabled",
      params: { pluginId: "notes-helper", enabled: action === "enable" },
    }),
  );
});
