import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { prepareResolvedToolCall } from "../../../packages/agent-core/src/agent-loop-tool-execution.js";
import { GatewayClientRequestError } from "../../../packages/gateway-client/src/request-error.js";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../../config/runtime-snapshot.js";
import * as bundled from "../../plugins/bundled-sources.js";
import * as catalog from "../../plugins/management-catalog.js";
import { installableEntry } from "../../plugins/official-external-plugin-catalog.test-support.js";
import * as refreshes from "../plugin-runtime-refresh.js";
import { callAgentToolGatewayRequest } from "./in-process-gateway.js";
import { createPluginsTool } from "./plugins-tool.js";

vi.mock("./in-process-gateway.js", () => ({ callAgentToolGatewayRequest: vi.fn() }));

const callGateway = vi.mocked(callAgentToolGatewayRequest);
const runtime = { operationId: "reload-1", generation: 2, pluginIds: ["local-tool"] };
const reloadArgs = { action: "reload", pluginId: "local-tool" };
type Result = Awaited<ReturnType<ReturnType<typeof createPluginsTool>["execute"]>>;
const json = (value: unknown) => JSON.stringify(value);
const execute = (args: Record<string, unknown>) => createPluginsTool().execute("call", args);
const reload = () => execute(reloadArgs);
function fail(
  details: Record<string, unknown>,
  code = "UNAVAILABLE",
  message = "Activation failed",
) {
  callGateway.mockRejectedValueOnce(new GatewayClientRequestError({ code, message, details }));
}
function expectBounded(result: Result, details: Record<string, unknown>) {
  expect(Buffer.byteLength(json(result.details), "utf8")).toBeLessThanOrEqual(3_840);
  expect(result).toMatchObject({
    details,
    content: [{ type: "text", text: json(result.details) }],
  });
}
function expectFailure(result: Result, details: Record<string, unknown>) {
  expect(result).toMatchObject({ isError: true });
  expectBounded(result, details);
}

let refresh: ReturnType<typeof refreshes.createAgentPluginRuntimeRefresh>;
function withConsumer(run: (tool: ReturnType<typeof createPluginsTool>) => Promise<void>) {
  return refresh.run(() => {
    refreshes.captureAgentPluginRuntimeRefresh().bindConsumer(() => true);
    return run(createPluginsTool());
  });
}
beforeEach(() => {
  callGateway.mockReset();
  refresh = refreshes.createAgentPluginRuntimeRefresh();
});
afterEach(() => refresh.close());

it("requires a query for a plugin search even when an official ID is present", async () => {
  const read = vi.spyOn(catalog, "loadOfficialCatalog").mockResolvedValue({ entries: [] });
  try {
    const tool = createPluginsTool();
    const args = { action: "search", pluginId: "openclaw-weixin" };
    const prepared = prepareResolvedToolCall(tool, {
      type: "toolCall",
      id: "search",
      name: "plugins",
      arguments: args,
    });
    expect(prepared.kind).toBe("prepared");
    if (prepared.kind === "prepared") {
      await expect(tool.execute("search", prepared.args)).rejects.toThrow("query required");
    }
    await expect(execute(args)).rejects.toThrow("query required");
    expect(read).not.toHaveBeenCalled();
    expect(callGateway).not.toHaveBeenCalled();
  } finally {
    read.mockRestore();
  }
});

it.each(["npm", undefined])("does not substitute a registry for saved source %s", (source) => {
  const prepared = prepareResolvedToolCall(createPluginsTool(), {
    type: "toolCall",
    id: "saved",
    name: "plugins",
    arguments: { action: "install", source, packageName: "@scope/name" },
  });
  expect(prepared).toMatchObject({ kind: "immediate", isError: true });
  if (prepared.kind === "immediate") {
    const message = json(prepared.result.content);
    expect(message).not.toMatch(/clawhub|openclaw plugins install|message\(/iu);
    expect(message).toContain("original source");
  }
  expect(callGateway).not.toHaveBeenCalled();
});

it.each([
  [
    { source: "clawhub", packageName: "@tiny-fish/openclaw-plugin", version: "0.2.0" },
    "clawhub:@tiny-fish/openclaw-plugin@0.2.0",
    false,
  ],
  [
    { source: "clawhub", packageName: "@tiny-fish/openclaw-plugin" },
    "@tiny-fish/openclaw-plugin",
    true,
  ],
])(
  "hands legacy install requests to the user without calling the Gateway: %j",
  async (request, ref, expectCard) => {
    const args = { action: "install", ...request };
    vi.stubEnv("OPENCLAW_CLAWHUB_URL", "https://private-registry.example/team");
    try {
      const prepared = prepareResolvedToolCall(createPluginsTool(), {
        type: "toolCall",
        id: "saved",
        name: "plugins",
        arguments: args,
      });
      const command = `openclaw plugins install ${ref.startsWith("clawhub:") ? ref : `clawhub:${ref}`}`;
      expect(prepared).toMatchObject({
        kind: "immediate",
        isError: true,
        result: {
          content: [
            {
              type: "text",
              text: expect.stringContaining(`Ask the user to review and install ${ref}`),
            },
          ],
        },
      });
      if (prepared.kind === "immediate") {
        const message = JSON.stringify(prepared.result.content);
        expect(message).toContain("same ClawHub registry as the Gateway");
        expect(message).toContain(command);
        expect(message).toContain("Ask the operator");
        expect(message.includes("message(action=")).toBe(expectCard);
        expect(message).not.toContain("Never run the install yourself");
        expect(message.indexOf("same ClawHub registry")).toBeLessThan(message.indexOf(command));
        expect(message).not.toContain("private-registry.example");
      }
      await expect(execute(args)).rejects.toThrow(`Ask the user to review and install ${ref}`);
    } finally {
      vi.unstubAllEnvs();
    }
    expect(callGateway).not.toHaveBeenCalled();
  },
);

it("offers manual ClawHub review without requiring a message tool", async () => {
  const args = { action: "install", source: "clawhub", packageName: "@tiny-fish/openclaw-plugin" };
  const failed = execute(args);
  await expect(failed).rejects.toThrow("Plugins page");
  await expect(failed).rejects.toThrow(
    "openclaw plugins install clawhub:@tiny-fish/openclaw-plugin",
  );
  expect(callGateway).not.toHaveBeenCalled();
});

it("uses the Gateway's bundled source decision instead of offering a catalog release", async () => {
  const read = vi.spyOn(catalog, "loadOfficialCatalog").mockResolvedValue({ entries: [] });
  const source = vi
    .spyOn(bundled, "findBundledPluginSource")
    .mockReturnValue({ pluginId: "discord", localPath: `${process.cwd()}/extensions/discord` });
  vi.stubEnv("OPENCLAW_DEV_SOURCE_ROOT", process.cwd());
  try {
    const failed = execute({ action: "install", source: "official", pluginId: "discord" });
    await expect(failed).rejects.toThrow("bundled plugin discord");
    await expect(failed).rejects.not.toThrow("@openclaw/discord");
    expect(callGateway).not.toHaveBeenCalled();
  } finally {
    source.mockRestore();
    read.mockRestore();
    vi.unstubAllEnvs();
  }
});

it.each([
  ["diffs", "npm", "@openclaw/diffs"],
  ["openclaw-weixin", "npm", "@tencent-weixin/openclaw-weixin@2.4.8"],
  ["hosted-only", "clawhub", "clawhub:@maker/hosted@1.2.3"],
])("resolves saved official ID %s without an install", async (pluginId, source, spec) => {
  const read = vi.spyOn(catalog, "loadOfficialCatalog").mockResolvedValue({
    entries: [
      { ...installableEntry("hosted-only", { package: "@maker/hosted" }), name: "@maker/hosted" },
    ],
  });
  try {
    const tool = createPluginsTool();
    const args = { action: "install", source: "official", pluginId };
    const prepared = prepareResolvedToolCall(tool, {
      type: "toolCall",
      id: "saved",
      name: "plugins",
      arguments: args,
    });
    expect(prepared.kind).toBe("prepared");
    if (prepared.kind === "prepared") {
      const failed = tool.execute("saved", prepared.args);
      await expect(failed).rejects.toThrow(`Ask the user to review and install ${spec}`);
      await expect(failed).rejects.toThrow(`official catalog ID ${pluginId} (${source})`);
      await expect(failed).rejects.not.toThrow("message(action=");
      if (pluginId === "openclaw-weixin") {
        await expect(failed).rejects.toThrow("integrity");
      }
    }
    expect(callGateway).not.toHaveBeenCalled();
  } finally {
    read.mockRestore();
  }
});

it.each([
  ["openclaw-weixin", undefined, "openclaw plugins install openclaw-weixin"],
  ["hosted-only", "@maker/hosted", "fresh review"],
  ["openclaw-weixin", "@maker/different", "fresh review"],
] as const)(
  "keeps headless official handoffs bound to the selected catalog source (%s, %s)",
  async (pluginId, hosted, expected) => {
    const read = vi.spyOn(catalog, "loadOfficialCatalog").mockResolvedValue({
      entries: hosted ? [installableEntry(pluginId, { package: hosted })] : [],
    });
    setRuntimeConfigSnapshot({ gateway: { controlUi: { enabled: false } } });
    try {
      const failed = execute({ action: "install", source: "official", pluginId });
      await expect(failed).rejects.toThrow(expected);
      await expect(failed).rejects.not.toThrow("Plugins page");
      if (hosted) {
        await expect(failed).rejects.not.toThrow("openclaw plugins install");
      } else {
        await expect(failed).rejects.toThrow(`no file or directory named ${pluginId}`);
        await expect(failed).rejects.toThrow("local paths take precedence");
      }
      expect(callGateway).not.toHaveBeenCalled();
    } finally {
      clearRuntimeConfigSnapshot();
      read.mockRestore();
    }
  },
);

it("requires new review rather than dropping the saved identity or integrity checks", async () => {
  await expect(
    execute({
      action: "install",
      source: "clawhub",
      packageName: "@tiny-fish/openclaw-plugin",
      version: "0.2.0",
      expectedIntegrity: "sha512-fixture",
      expectedPluginId: "tinyfish",
    }),
  ).rejects.toThrow(/requires fresh review.*identity.*integrity/);
  expect(callGateway).not.toHaveBeenCalled();
});

it("keeps earlier-publication facts when a later failure exceeds the budget", async () => {
  fail({
    runtime: { ...runtime, committed: true, warnings: ["🦞".repeat(2_000)] },
    runtimeAttempt: { ...runtime, generation: 3, committed: false, phase: "prepare" },
  });
  const result = await reload();
  expectFailure(result, {
    runtime: { generation: 2, committed: true },
    warnings: ["🦞".repeat(80)],
    runtimeAttempt: { generation: 3, committed: false, phase: "prepare" },
    next: expect.stringContaining("Do not repeat a completed mutation"),
  });
});

it.each([
  {
    args: { action: "enable", pluginId: "local-tool" },
    method: "plugins.setEnabled",
    params: { pluginId: "local-tool", enabled: true },
  },
  {
    args: { action: "uninstall", pluginId: "local-tool" },
    method: "plugins.uninstall",
    params: { pluginId: "local-tool" },
  },
])(
  "routes $args.action through the authorized management owner",
  async ({ args, method, params }) => {
    callGateway.mockResolvedValue({ runtime, restartRequired: false });
    const signal = new AbortController().signal;
    await withConsumer(async (tool) => {
      const result = await tool.execute("management", args, signal);
      expect(callGateway).toHaveBeenCalledExactlyOnceWith({
        method,
        params,
        signal,
        timeoutMs: null,
      });
      expect(result).toMatchObject({
        details: { runtime, restartRequired: false },
        terminate: true,
      });
      await expect(tool.execute("stale", args, signal)).rejects.toThrow("Plugin runtime changed");
      expect(callGateway).toHaveBeenCalledOnce();
    });
  },
);

it("retains capability review details without scheduling refresh after rejection", async () => {
  const details = { capabilityConsent: { reviewToken: "review-1", pluginId: "local-tool" } };
  fail(details, "INVALID_REQUEST", "Review the declared capability change");
  callGateway.mockResolvedValueOnce({ runtime, restartRequired: false });
  await withConsumer(async (tool) => {
    const owner = refreshes.captureAgentPluginRuntimeRefresh();
    const result = await tool.execute("review", reloadArgs);
    expectFailure(result, {
      code: "INVALID_REQUEST",
      error: "Review the declared capability change",
      details,
    });
    expect(result.terminate).toBeUndefined();
    expect(owner.isPending()).toBe(false);
    await tool.execute("approved", {
      ...reloadArgs,
      reviewToken: "review-1",
    });
    expect(callGateway.mock.calls.at(-1)?.[0].params).toEqual({
      plugins: [{ pluginId: "local-tool" }],
      acknowledgeCapabilities: { reviewToken: "review-1" },
    });
    expect(owner.isPending()).toBe(true);
  });
});

it("keeps old callback closures fenced after another generation is admitted", async () => {
  callGateway.mockResolvedValue({ runtime });
  const oldTool = refresh.run(() => createPluginsTool());
  refresh.close();
  await withConsumer(async (nextTool) => {
    await expect(oldTool.execute("stale", reloadArgs)).rejects.toThrow("Plugin runtime changed");
    expect(callGateway).not.toHaveBeenCalled();
    await expect(nextTool.execute("current", reloadArgs)).resolves.toMatchObject({
      terminate: true,
    });
  });
});

it.each([
  {
    action: "inspect",
    payload: {
      ok: true,
      declared: { tools: Array.from({ length: 1_200 }, () => "x") },
      reviewToken: "complete-review-only",
    },
  },
  {
    action: "search",
    payload: { results: [{ package: { name: "large", summary: "🦞".repeat(2_000) } }] },
  },
])(
  "bounds the complete $action result without exposing a partial review",
  async ({ action, payload }) => {
    callGateway.mockResolvedValue(payload);
    const result = await execute({ action, pluginId: "local-tool", query: "large" });
    expectBounded(result, { ok: true, detailsOmitted: "response_budget_exceeded" });
    expect(JSON.stringify(result)).not.toContain("complete-review-only");
    expect(result.terminate).toBeUndefined();
  },
);

it("keeps selected-entry guidance when a compact result requires a restart", async () => {
  callGateway.mockResolvedValue({
    ok: true,
    runtime: {
      ...runtime,
      selectedEntries: { "local-tool": "/plugins/local-tool/dist/index.js" },
    },
    restartRequired: true,
    warnings: ["x".repeat(4_000)],
  });
  const result = await reload();
  expectBounded(result, {
    restartRequired: true,
    runtime: { generation: runtime.generation },
    next: expect.stringContaining(
      "Selected entry: /plugins/local-tool/dist/index.js. Rebuild compiled output after source edits.",
    ),
  });
  expect(result.details).toMatchObject({ next: expect.stringMatching(/restart the Gateway/i) });
  expect(JSON.stringify(result)).not.toContain("Start a new conversation");
});

it.each([false, true])(
  "retains oversized committed errors with continuation consumer=%s",
  async (supported) => {
    fail({
      runtime: { ...runtime, committed: true, phase: "activate" },
      restartRequired: false,
      warnings: ["🦞".repeat(2_000), "界".repeat(2_000), "Additional cleanup warning"],
      capabilityConsent: { reviewToken: "complete-review-only" },
    });
    await refresh.run(async () => {
      const owner = refreshes.captureAgentPluginRuntimeRefresh();
      if (supported) {
        owner.bindConsumer(() => true);
      }
      const tool = createPluginsTool();
      const result = await tool.execute("large-mutation", reloadArgs);
      expectFailure(result, {
        ok: false,
        runtime: { generation: runtime.generation, committed: true, phase: "activate" },
        restartRequired: false,
        warnings: ["🦞".repeat(80), "界".repeat(160)],
        omittedWarningCount: 1,
        detailsOmitted: "response_budget_exceeded",
      });
      expect(JSON.stringify(result)).not.toContain("complete-review-only");
      expect(result.terminate).toBe(supported ? true : undefined);
      expect(owner.isPending()).toBe(supported);
      expect(owner.isRequested()).toBe(supported);
      if (!supported) {
        expect(result.details).toMatchObject({ next: expect.stringContaining("new conversation") });
        expect(JSON.stringify(result.details)).toContain("do not repeat");
      }
    });
  },
);

it.each(["@expediagroup/expedia-openclaw", "openclaw-travel-themes"])(
  "finds exact package %s without guessing its plugin id",
  async (packageName) => {
    callGateway.mockResolvedValue({
      plugins: [{ id: "travel-themes", packageName, state: "enabled" }],
      mutationAllowed: true,
    });
    const result = await createPluginsTool().execute("package", {
      action: "list",
      query: packageName,
    });
    expect(result.details).toMatchObject({
      plugins: [{ id: "travel-themes", packageName, state: "enabled" }],
      matching: 1,
    });
  },
);

it.each(["plugin-24", "café"])("bounds inventory and narrows it with %s", async (query) => {
  const plugins = Array.from({ length: 25 }, (_, index) => ({
    id: `plugin-${index}`,
    version: "1.0.0",
    state: "enabled",
    name: index === 24 ? "Cafe\u0301 tools" : undefined,
  }));
  callGateway.mockResolvedValue({ plugins, mutationAllowed: true });
  const tool = createPluginsTool();
  const all = await tool.execute("inventory", { action: "list" });
  expect(all.details).toMatchObject({ matching: 25, omitted: 5, mutationAllowed: true });
  expect((all.details as { plugins: unknown[] }).plugins).toHaveLength(20);
  const narrowed = await tool.execute("filter", { action: "list", query });
  const selected = { id: "plugin-24", state: "enabled", version: "1.0.0" };
  expect(narrowed.details).toMatchObject({ plugins: [selected], matching: 1, omitted: 0 });
});

it("preserves generation and bounded per-plugin runtime within list budget", async () => {
  const plugins = Array.from({ length: 20 }, (_, index) => ({
    id: `plugin-${index}-${"x".repeat(40)}`,
    version: "1.0.0",
    state: "enabled",
    runtime: {
      state: "error",
      generation: 42,
      error: "e".repeat(400),
    },
  }));
  callGateway.mockResolvedValue({
    generation: 42,
    mutationAllowed: true,
    plugins,
  });
  const tool = createPluginsTool();
  const res = await tool.execute("list-budget", { action: "list" });
  const details = res.details as {
    generation: number;
    plugins: Array<{ id: string; runtime?: { state?: string; error?: string } }>;
    matching: number;
    omitted: number;
  };
  expect(details.generation).toBe(42);
  expect(details.matching).toBe(20);
  expect(details.plugins.length).toBeGreaterThan(0);
  expect(details.plugins.length).toBeLessThan(20);
  expect(details.omitted).toBe(20 - details.plugins.length);
  expect(details.plugins[0]?.runtime?.state).toBe("error");
  expect(details.plugins[0]?.runtime?.error?.length).toBeLessThanOrEqual(160);
});
