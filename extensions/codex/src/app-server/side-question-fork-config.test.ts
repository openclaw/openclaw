import { expect, it } from "vitest";
import { createModelFixture } from "./model-fixture.test-support.js";
import type { CodexAppServerScopedRequest } from "./request.js";
import { buildCodexSideForkThreadConfig } from "./side-question-fork-config.js";

it.each([
  { name: "a listed model", listed: true },
  { name: "a model the catalog does not list (#203038)", listed: false },
])("sets side-fork code mode for $name", async ({ listed }) => {
  const responses: Record<string, unknown> = {
    "account/read": { account: null, requiresOpenaiAuth: false },
    "model/list": {
      data: [createModelFixture("gpt-5.5"), ...(listed ? [createModelFixture("glm-5.3")] : [])],
      nextCursor: null,
    },
  };
  const request = (async ({ method }) => responses[method]) as CodexAppServerScopedRequest;

  const config = await buildCodexSideForkThreadConfig({
    webSearchThreadConfig: {},
    nativeToolSurfaceEnabled: true,
    parentHasDeferredTools: false,
    appServer: { codeModeOnly: false },
    model: "glm-5.3",
    request,
    nativeHookRelayConfig: undefined,
    pluginAppsConfigPatch: undefined,
  });

  expect(config["features.code_mode"]).toEqual(listed ? true : { enabled: false });
  expect(config["features.shell_tool"]).toBe(true);
});
