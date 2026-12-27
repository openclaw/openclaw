import { expect, it, vi } from "vitest";
import { buildCodexSideForkThreadConfig } from "./side-question-fork-config.js";

const endpoint = "https://inference.example.test/v1";
it.each([
  { name: "no endpoint opt-in", native: true, only: false, endpoints: undefined },
  { name: "native tools disabled", native: false, only: false, endpoints: [endpoint] },
  { name: "code mode required", native: true, only: true, endpoints: [endpoint] },
])("keeps side-fork policy without probing when $name", async ({ native, only, endpoints }) => {
  const request = vi.fn(async () => {
    throw new Error("Unexpected endpoint probe");
  });
  const config = await buildCodexSideForkThreadConfig({
    webSearchThreadConfig: { web_search: "disabled" },
    nativeToolSurfaceEnabled: native,
    parentHasDeferredTools: false,
    appServer: { codeModeOnly: only },
    directToolEndpoints: endpoints,
    modelProvider: "local",
    cwd: "/workspace",
    request,
    nativeHookRelayConfig: undefined,
    pluginAppsConfigPatch: undefined,
  });

  expect(config).toMatchObject({
    "features.code_mode": native,
    "features.code_mode_only": only,
    "features.shell_tool": native,
    web_search: "disabled",
  });
  expect(request).not.toHaveBeenCalled();
});
