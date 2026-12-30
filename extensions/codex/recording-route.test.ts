import { expect, it } from "vitest";
import { createCodexAppServerAgentHarness } from "./harness.js";
import { testCodexAppServerBindingStore } from "./src/app-server/session-binding.test-helpers.js";

it("checks the current recording transport and applies attempt overrides without rebuilding the harness", () => {
  const shared = { transport: "websocket", url: "ws://localhost:7100" };
  const owned = { transport: "stdio", command: "fixture" };
  let appServer: Record<string, unknown> = owned;
  const runtime = createCodexAppServerAgentHarness({
    bindingStore: testCodexAppServerBindingStore,
    resolvePluginConfig: () => ({ appServer }),
  });
  const requirement = runtime.routeSupport?.resolveRecordingAccount;
  expect(requirement?.()).toBeUndefined();
  appServer = { transport: "stdio", args: ["app-server", "proxy"] };
  expect(requirement?.()).toBe("chatgpt");
  appServer = shared;
  expect(requirement?.()).toBe("chatgpt");
  expect(
    requirement?.({ plugins: { entries: { codex: { config: { appServer: owned } } } } }),
  ).toBeUndefined();
  appServer = { transport: "unix", homeScope: "user" };
  expect(requirement?.()).toBeUndefined();
  expect(
    requirement?.({ plugins: { entries: { codex: { config: { appServer: shared } } } } }),
  ).toBe("chatgpt");
});
