import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import type { OpenClawPluginApi } from "openclaw/plugin-sdk/plugin-entry";
import { createTestPluginApi } from "openclaw/plugin-sdk/plugin-test-api";
import { useAutoCleanupTempDirTracker } from "openclaw/plugin-sdk/test-env";
import { afterEach, expect, it, vi } from "vitest";
import plugin from "./index.js";
import type { OnePasswordBroker } from "./src/broker.js";
import { MemoryKeyedStore } from "./src/memory-store.test-support.js";
import { createTrustedNodeFixture } from "./src/trusted-node.test-support.js";

const dirs = useAutoCleanupTempDirTracker((cleanup) => afterEach(cleanup));

function register(
  current: () => OpenClawConfig = () => ({}),
  pluginConfig?: Record<string, unknown>,
  stateDir?: string,
) {
  const hooks = {
    registerCli: vi.fn(),
    registerTool: vi.fn<OpenClawPluginApi["registerTool"]>(),
    on: vi.fn(),
  };
  const openKeyedStore = vi.fn(() => new MemoryKeyedStore());
  const openKeyedStoreV2 = vi.fn(() => new MemoryKeyedStore());
  plugin.register(
    createTestPluginApi({
      id: "onepassword",
      pluginConfig,
      runtime: {
        config: { current },
        state: {
          openKeyedStore,
          openKeyedStoreV2,
          resolveStateDir: () => stateDir ?? "/tmp/openclaw-onepassword-test",
        },
      } as never,
      ...hooks,
    }),
  );
  return { ...hooks, openKeyedStore, openKeyedStoreV2 };
}

it("opens bounded stores and registers only the CLI when unconfigured", () => {
  const { registerCli, registerTool, openKeyedStore, openKeyedStoreV2 } = register();
  expect(openKeyedStoreV2).toHaveBeenCalledWith({
    namespace: "grants",
    maxEntries: 1_024,
    overflowPolicy: "evict-oldest",
  });
  expect(openKeyedStore.mock.calls).toEqual([
    [{ namespace: "audit", maxEntries: 40_000, overflowPolicy: "evict-oldest" }],
    [{ namespace: "pending", maxEntries: 512, overflowPolicy: "evict-oldest" }],
  ]);
  expect(registerCli).toHaveBeenCalledTimes(1);
  expect(registerTool).not.toHaveBeenCalled();
});

it("evaluates enablement and before-tool policy from live plugin config", async () => {
  const pluginConfig = (policy: "auto" | "deny") => ({
    vault: "Automation",
    items: { deploy: { item: "Deploy token", field: "credential", policy } },
  });
  const entry = { enabled: true, config: pluginConfig("auto") };
  const current = () => ({ plugins: { entries: { onepassword: entry } } });
  const { on } = register(current, pluginConfig("auto"));
  const beforeToolCall = on.mock.calls.find(([name]) => name === "before_tool_call")?.[1] as
    | OnePasswordBroker["beforeToolCall"]
    | undefined;
  assert(beforeToolCall, "missing before_tool_call hook");
  const context = { toolName: "onepassword", toolCallId: "live-policy", agentId: "agent-a" };
  const evaluate = () =>
    beforeToolCall(
      { ...context, params: { action: "get", slug: "deploy", reason: "test live config" } },
      context,
    );

  entry.enabled = false;
  await expect(evaluate()).resolves.toMatchObject({ block: true });

  entry.enabled = true;
  entry.config = pluginConfig("deny");
  await expect(evaluate()).resolves.toMatchObject({ block: true });
});

it.runIf(process.platform !== "win32")(
  "stops an active secret read when its caller aborts",
  async () => {
    const root = dirs.make("onepassword-cancel-");
    const started = path.join(root, "started");
    const completed = path.join(root, "completed");
    const opBin = path.join(root, "op");
    const interpreter = createTrustedNodeFixture(root);
    await fs.writeFile(
      opBin,
      `#!${interpreter}
const fs = require("node:fs");
fs.writeFileSync(${JSON.stringify(started)}, String(process.pid));
setTimeout(() => {
  fs.writeFileSync(${JSON.stringify(completed)}, "done");
  process.stdout.write(JSON.stringify({ label: "credential", value: "synthetic-secret" }));
}, 5000);
`,
      { mode: 0o700 },
    );
    const credentials = path.join(root, "credentials", "onepassword");
    await fs.mkdir(credentials, { recursive: true });
    await fs.writeFile(path.join(credentials, "service-account-token"), "synthetic-token", {
      mode: 0o600,
    });
    const pluginConfig = {
      vault: "Synthetic vault",
      opBin,
      items: { fixture: { item: "Fixture", policy: "auto" } },
    };
    const current = () => ({ plugins: { entries: { onepassword: { config: pluginConfig } } } });
    const { registerTool, on } = register(current, pluginConfig, root);
    const factory = registerTool.mock.calls[0]?.[0];
    assert(typeof factory === "function", "missing tool factory");
    const invocation = { agentId: "agent-a", sessionKey: "session-a", sessionId: "conversation-a" };
    const tool = factory(invocation);
    assert(tool && !Array.isArray(tool), "expected one tool");
    const beforeToolCall = on.mock.calls.find(([name]) => name === "before_tool_call")?.[1] as
      | OnePasswordBroker["beforeToolCall"]
      | undefined;
    assert(beforeToolCall, "missing policy hook");
    const params = { action: "get", slug: "fixture", reason: "test cancellation" };
    const context = { toolName: "onepassword", toolCallId: "cancel-read", ...invocation };
    const authorization = await beforeToolCall({ ...context, params }, context);
    const controller = new AbortController();
    const pending = tool.execute(
      context.toolCallId,
      { ...params, ...authorization?.params },
      controller.signal,
    );
    try {
      await vi.waitFor(async () => expect(await fs.readFile(started, "utf8")).toMatch(/^\d+$/));
      const pid = Number(await fs.readFile(started, "utf8"));
      controller.abort(new Error("caller cancelled"));
      expect((await pending).details).toMatchObject({ ok: false });
      expect(() => process.kill(pid, 0)).toThrow();
      await expect(fs.stat(completed)).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      controller.abort();
      await pending;
    }
  },
  10_000,
);
