import assert from "node:assert/strict";
import type {
  OpenClawPluginApi,
  OpenClawPluginToolContext,
} from "openclaw/plugin-sdk/plugin-entry";
import { createPluginStateKeyedStoreForTests } from "openclaw/plugin-sdk/plugin-state-test-runtime";
import { createTestPluginApi } from "openclaw/plugin-sdk/plugin-test-api";
import { createPluginRuntimeMock } from "openclaw/plugin-sdk/plugin-test-runtime";
import { expect, vi } from "vitest";
import { registerBrowserPlugin } from "./plugin-registration.js";
import { getHostToolOperation } from "./tool-operations-api.js";

export function createRegisteredBrowserTool(
  context: OpenClawPluginToolContext,
  decisions?: OpenClawPluginApi["runtime"]["decisions"],
) {
  const registerTool = vi.fn<OpenClawPluginApi["registerTool"]>();
  const runtime = createPluginRuntimeMock({
    decisions,
    state: { openKeyedStore: (options) => createPluginStateKeyedStoreForTests("browser", options) },
  });
  registerBrowserPlugin(createTestPluginApi({ id: "browser", registerTool, runtime }));
  expect(registerTool.mock.calls[0]).toEqual([
    { hostOperation: "packaged" },
    { name: "browser", workspaceAccess: false },
  ]);
  const tool = getHostToolOperation("browser", runtime)?.create(context);
  assert(tool, "expected the registered browser operation");
  return tool;
}
