import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { readStringOrNumberParam, readToolStringParam } from "../agents/tools/common.js";
import { resolveCliThreadAction } from "../channels/plugins/thread-actions.js";
import type { ChannelPlugin } from "../channels/plugins/types.public.js";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../config/runtime-snapshot.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { AgentToolsConfig } from "../config/types.tools.js";
import { registerSlackTextPlugin } from "../infra/outbound/message-action-runner.test-support.js";
import { resetPluginRuntimeStateForTest, setActivePluginRegistry } from "../plugins/runtime.js";
import type { TemplateInstallSchemaVersionRow } from "../templates/provenance-runtime-read.kernel.js";
import { createChannelTestPluginBase, createTestRegistry } from "../test-utils/channel-plugins.js";
import { messageCommand } from "./message.js";
import { createThrowingTestRuntime } from "./test-runtime-config-helpers.js";

const readProvenance = vi.hoisted(() => vi.fn<() => Promise<TemplateInstallSchemaVersionRow[]>>());
// mock-isolation: Supply only persisted consent rows; config, policy, and message dispatch are real.
vi.mock("../state/openclaw-state-worker-store.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../state/openclaw-state-worker-store.js")>()),
  runOpenClawStateWorkerOperation: readProvenance,
}));
const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const runtime = createThrowingTestRuntime();
const opts = {
  action: "send",
  channel: "slack",
  target: "C123",
  message: "report ready",
  dryRun: true,
  json: true,
};

beforeEach(() => {
  vi.stubEnv("OPENCLAW_STATE_DIR", tempDirs.make("message-consent-"));
  readProvenance.mockReset().mockResolvedValue([]);
  resetPluginRuntimeStateForTest();
  registerSlackTextPlugin(["default"], undefined, "direct", {
    normalizeTarget: (raw) => raw,
    targetResolver: { looksLikeId: () => true, hint: "channel ID" },
  });
});
afterEach(() => {
  clearRuntimeConfigSnapshot();
  resetPluginRuntimeStateForTest();
  vi.unstubAllEnvs();
});

function pinConfig(tools: AgentToolsConfig) {
  const cfg: OpenClawConfig = {
    agents: {
      defaults: { systemAgent: { agentId: "main" } },
      entries: {
        main: { workspace: path.join(process.env.OPENCLAW_STATE_DIR!, "workspace"), tools },
      },
    },
  };
  setRuntimeConfigSnapshot(cfg);
}

it.each([{ profile: "full" as const }, { allow: ["message"], deny: ["read"] }])(
  "sends text with a pinned ordinary agent policy %j and cold consent state",
  async (tools) => {
    pinConfig(tools);
    const result = await messageCommand(opts, {}, runtime);
    expect(result).toMatchObject({ kind: "send", channel: "slack", dryRun: true });
  },
);

it("keeps unverifiable Template consent fail-closed", async () => {
  pinConfig({ profile: "full", allow: ["read", "message"] });
  readProvenance.mockRejectedValue(new Error("unreadable consent database"));
  await expect(messageCommand(opts, {}, runtime)).rejects.toThrow(
    "Cannot verify the installed tool authority",
  );
});

function registerPreviewChannel(
  adapter: Pick<
    NonNullable<ChannelPlugin["actions"]>,
    "messageActionTargetAliases" | "resolveCliActionRequest"
  > = {},
) {
  const dispatch = vi.fn().mockRejectedValue(new Error("Unexpected preview delivery"));
  const plugin = {
    ...createChannelTestPluginBase({
      id: "slack",
      config: { isConfigured: () => true },
    }),
    outbound: { deliveryMode: "direct", sendText: dispatch },
    actions: {
      describeMessageTool: () => ({ actions: ["send", "thread-reply", "reply"] }),
      messageActionTargetAliases: adapter.messageActionTargetAliases,
      resolveCliActionRequest: adapter.resolveCliActionRequest,
      handleAction: dispatch,
    },
    messaging: { targetResolver: { looksLikeId: () => true, hint: "channel ID" } },
  } satisfies ChannelPlugin;
  setActivePluginRegistry(createTestRegistry([{ pluginId: plugin.id, plugin, source: "test" }]));
  return dispatch;
}

it.each([
  {
    action: "send",
    args: { threadId: "001.002", replyTo: "005" },
    expected: { threadId: "001.002" },
  },
  {
    action: "thread-reply",
    args: { threadId: "topic:007" },
    expected: { threadId: "topic:007" },
  },
  {
    action: "reply",
    args: { messageId: "007", cliThreadRootMessageId: "007" },
    expected: { rootMessageId: "007" },
  },
  {
    action: "send",
    args: { threadId: null, replyTo: "005" },
    expected: {},
  },
])(
  "previews the checked thread destination for $action with $args",
  async ({ action, args, expected }) => {
    pinConfig({ profile: "full" });
    const dispatch = registerPreviewChannel();
    const output = createThrowingTestRuntime();
    await messageCommand({ ...opts, cliThreadAction: "thread-reply", action, ...args }, {}, output);
    const report = JSON.parse(String(vi.mocked(output.log).mock.calls[0]?.[0]));
    expect(report.threadPreview).toStrictEqual({ target: opts.target, ...expected });
    expect(report.dryRun).toBe(true);
    expect(report).not.toHaveProperty("messageId");
    expect(report.payload).not.toHaveProperty("threadPreview");
    expect(dispatch).not.toHaveBeenCalled();
  },
);

it.each(["messageId", "message_id"] as const)(
  "previews a hook-selected %s root unless that field is a resource",
  async (field) => {
    pinConfig({ profile: "full" });
    const dispatch = registerPreviewChannel();
    for (const resource of [field, undefined]) {
      const ids = { [field]: "007" };
      const plugin = {
        actions: {
          describeMessageTool: () => ({ actions: [] }),
          messageActionTargetAliases: resource
            ? { "thread-reply": { aliases: [resource], deliveryTargetAliases: [] } }
            : undefined,
          resolveCliActionRequest: () => ({
            action: "thread-reply" as const,
            args: { target: opts.target, ...ids, cliThreadRootMessageId: "stale" },
          }),
        },
      };
      const live = resolveCliThreadAction(plugin, "thread-reply", { ...opts, dryRun: false });
      expect(live.args).toStrictEqual({ target: opts.target, ...ids });
      const { action, args, rootMessageId } = resolveCliThreadAction(plugin, "thread-reply", opts);
      expect(args).not.toHaveProperty("cliThreadRootMessageId");
      const output = createThrowingTestRuntime();
      await messageCommand(
        {
          ...opts,
          cliThreadAction: "thread-reply",
          action,
          ...args,
          cliThreadRootMessageId: rootMessageId,
        },
        {},
        output,
      );
      const report = JSON.parse(String(vi.mocked(output.log).mock.calls[0]?.[0]));
      expect(report.threadPreview).toStrictEqual({
        target: opts.target,
        ...(resource === field ? {} : { rootMessageId: "007" }),
      });
    }
    expect(dispatch).not.toHaveBeenCalled();
  },
);

it.each([
  ["root", "messageId"],
  ["root", "message_id"],
  ["resource", "messageId"],
  ["resource", "message_id"],
  ["resolved root", "messageId"],
  ["resolved root", "message_id"],
  ["fallback root", "messageId"],
  ["fallback root", "message_id"],
] as const)(
  "keeps a native delivery alias separate from the %s when routing by %s",
  async (role, destination) => {
    pinConfig({ profile: "full" });
    const other = destination === "messageId" ? "message_id" : "messageId";
    const resolver = ({ args }: { args: Record<string, unknown> }) =>
      readStringOrNumberParam(args, destination);
    const spec = {
      aliases: role === "resource" ? [destination, other] : [destination],
      ...(role === "resolved root"
        ? { resolveDeliveryTarget: resolver }
        : { deliveryTargetAliases: [destination] }),
      ...(role === "fallback root" ? { resolveDeliveryTarget: () => undefined } : {}),
    };
    const adapter = {
      messageActionTargetAliases: { "thread-reply": spec },
      resolveCliActionRequest: () => ({
        action: "thread-reply" as const,
        args: { target: opts.target, [destination]: opts.target, [other]: "005" },
      }),
    };
    const dispatch = registerPreviewChannel(adapter);
    const invoke = async (dryRun: boolean, target = opts.target) => {
      const { action, args, rootMessageId } = resolveCliThreadAction(
        { actions: { describeMessageTool: () => ({ actions: [] }), ...adapter } },
        "thread-reply",
        { ...opts, dryRun },
      );
      const output = createThrowingTestRuntime();
      await messageCommand(
        {
          ...opts,
          ...args,
          target,
          action,
          dryRun,
          cliThreadAction: "thread-reply",
          cliThreadRootMessageId: rootMessageId,
        },
        {},
        output,
      );
      return JSON.parse(String(vi.mocked(output.log).mock.calls[0]?.[0]));
    };
    expect((await invoke(true)).threadPreview).toStrictEqual({
      target: opts.target,
      ...(role === "resource" ? {} : { rootMessageId: "005" }),
    });
    for (const dryRun of [true, false]) {
      await expect(invoke(dryRun, "C999")).rejects.toThrow(/conflicting target and delivery alias/);
    }
    expect(dispatch).not.toHaveBeenCalled();
    dispatch.mockImplementationOnce(async ({ params }) => {
      expect(params).toMatchObject({ [destination]: opts.target, [other]: "005" });
      expect(readStringOrNumberParam(params, other)).toBe("005");
      expect(params).not.toHaveProperty("cliThreadRootMessageId");
      return { content: [], details: { ok: true } };
    });
    await invoke(false);
    expect(dispatch).toHaveBeenCalledTimes(1);
  },
);

it.each(["messageId", "message_id"] as const)(
  "rejects duplicate or invalid native thread IDs with %s first",
  (quote) => {
    const root = quote === "messageId" ? "message_id" : "messageId";
    for (const [value, rootId, spec] of [
      ["005", "007", "neither"],
      [" ", "007", "resource"],
      [5, "007", "neither"],
      [" ", "007", "unspecified"],
      [Number.NaN, "007", "unspecified"],
      [Number.NaN, "007", "both"],
      [Number.POSITIVE_INFINITY, "Infinity", "resource"],
    ] as const) {
      const plugin = {
        actions: {
          describeMessageTool: () => ({ actions: [] }),
          messageActionTargetAliases: {
            "thread-reply": {
              aliases: spec === "neither" ? [] : spec === "both" ? [quote, root] : [quote],
              deliveryTargetAliases: spec === "unspecified" ? undefined : [],
            },
          },
          resolveCliActionRequest: () => ({
            action: "thread-reply" as const,
            args: { target: opts.target, [quote]: value, [root]: rootId },
          }),
        },
      };
      for (const dryRun of [true, false]) {
        expect(() => resolveCliThreadAction(plugin, "thread-reply", { ...opts, dryRun })).toThrow(
          "Use one message ID for the thread root and replyTo for a separate quote.",
        );
      }
    }
  },
);

it.each([
  ["typed resources", "both", "005", "007", false],
  ["typed resources", "both", "007", "005", false],
  ["native resources", "both", "005", "007", false],
  ["native resources", "both", "007", "005", false],
  ["native resources", "both", 7, "007", false],
  ["native resources", "both", 7.5, "7", false],
  ["unspecified roles", "messageId", "005", " 007 ", false],
  ["unspecified roles", "message_id", " 007 ", "005", false],
  ["unspecified roles", "messageId", 5, "007", false],
  ["unspecified roles", "message_id", "007", 5, false],
  ["unspecified roles", "both", "005", "007", false],
  ["unspecified roles", "both", 0, "007", false],
  ["unspecified matching", "messageId", 7, " 7 ", true],
  ["unspecified matching", "message_id", " 7 ", 7, true],
  ["unspecified matching", "both", " 007 ", "007", false],
  ["distinct roles", "messageId", "005", " 007 ", true],
  ["distinct roles", "message_id", " 007 ", "005", true],
  ["distinct roles", "messageId", 5, "007", true],
  ["distinct roles", "message_id", "007", 5, true],
  ["distinct roles", "messageId", 7, "007", true],
  ["distinct roles", "message_id", "007", 7, true],
  ["distinct roles", "messageId", 7.5, "7", true],
  ["distinct roles", "message_id", "7", 7.5, true],
  ["numeric IDs", "neither", 7, " 7 ", true],
  ["numeric IDs", "message_id", " 7 ", 7, true],
  ["numeric IDs", "messageId", 7, "7", true],
  ["numeric IDs", "both", 7, "7", false],
  ["numeric IDs", "neither", 0, undefined, true],
  ["numeric IDs", "neither", null, 7.5, true],
  ["matching IDs", "messageId", " 007 ", "007", true],
  ["matching IDs", "message_id", " 007 ", "007", true],
  ["matching IDs", "both", " 007 ", "007", false],
  ["matching IDs", "neither", " 007 ", "007", true],
  ["unset fields", "neither", "007", undefined, true],
  ["unset fields", "neither", undefined, "007", true],
  ["unset fields", "messageId", null, "007", true],
  ["unset fields", "message_id", "007", null, true],
  ["unset fields", "messageId", "007", undefined, false],
  ["unset fields", "message_id", null, "007", false],
  ["unset fields", "neither", undefined, null, false],
] as const)(
  "checks the SDK root with %s and alias %s (%s, %s)",
  async (_case, resource, camel, snake, expectRoot) => {
    pinConfig({ profile: "full" });
    const aliases = resource === "both" ? ["messageId", "message_id"] : [resource];
    const plugin = {
      threading:
        _case === "typed resources"
          ? {
              operations: {
                reply: {
                  action: "thread-reply" as const,
                  resolveTarget: () => ({ target: opts.target }),
                },
              },
            }
          : undefined,
      actions: {
        describeMessageTool: () => ({ actions: [] }),
        messageActionTargetAliases:
          resource === "neither"
            ? undefined
            : {
                "thread-reply": {
                  aliases,
                  ...(_case.startsWith("unspecified") ? {} : { deliveryTargetAliases: [] }),
                },
              },
        resolveCliActionRequest: () => ({
          action: "thread-reply" as const,
          args: { target: opts.target, messageId: camel, message_id: snake, replyTo: "005" },
        }),
      },
    };
    const dispatch = registerPreviewChannel(plugin.actions);
    const invoke = async (dryRun: boolean) => {
      const { action, args, rootMessageId } = resolveCliThreadAction(plugin, "thread-reply", {
        ...opts,
        dryRun,
      });
      expect(Object.hasOwn(args, "messageId")).toBe(camel != null);
      expect(Object.hasOwn(args, "message_id")).toBe(snake != null);
      const output = createThrowingTestRuntime();
      await messageCommand(
        {
          ...opts,
          action,
          dryRun,
          cliThreadAction: "thread-reply",
          ...args,
          cliThreadRootMessageId: rootMessageId,
        },
        {},
        output,
      );
      return JSON.parse(String(vi.mocked(output.log).mock.calls[0]?.[0]));
    };
    const { threadPreview } = await invoke(true);
    const id = camel ?? snake;
    const expectedId = id == null ? undefined : String(id).trim();
    const root = resource === "messageId" ? snake : resource === "message_id" ? camel : id;
    expect(threadPreview).toStrictEqual({
      target: opts.target,
      ...(expectRoot ? { rootMessageId: String(root).trim() } : {}),
    });
    expect(dispatch).not.toHaveBeenCalled();
    dispatch.mockImplementationOnce(async ({ params }) => {
      expect(params.messageId).toBe(camel ?? undefined);
      expect(params.message_id).toBe(snake ?? undefined);
      expect(readStringOrNumberParam(params, "messageId")).toBe(expectedId);
      if (_case.startsWith("unspecified") || _case.endsWith("resources")) {
        expect(readStringOrNumberParam(params, "message_id")).toBe(String(snake).trim());
      }
      if (_case === "distinct roles") {
        const key = resource === "messageId" ? "message_id" : "messageId";
        expect(readStringOrNumberParam(params, key)).toBe(threadPreview.rootMessageId);
        expect(readStringOrNumberParam(params, resource)).toBe(String(params[resource]).trim());
      }
      if (typeof id !== "number") {
        expect(readToolStringParam(params, "messageId")).toBe(expectedId);
      }
      expect(readToolStringParam(params, "replyTo")).toBe("005");
      expect(params).not.toHaveProperty("cliThreadRootMessageId");
      return { content: [], details: { ok: true } };
    });
    await invoke(false);
    expect(dispatch).toHaveBeenCalledTimes(1);
  },
);

it.each([
  ["root", "messageId"],
  ["root", "message_id"],
  ["resource", "messageId"],
  ["resource", "message_id"],
] as const)("classifies a remapped %s from %s using the selected action", async (role, field) => {
  const resource = role === "resource";
  pinConfig({ profile: "full" });
  const payload = { [field]: "007", replyTo: "003", postId: "008" };
  const plugin = {
    actions: {
      describeMessageTool: () => ({ actions: [] }),
      messageActionTargetAliases: {
        "thread-reply": { aliases: resource ? [] : [field], deliveryTargetAliases: [] },
        reply: { aliases: resource ? [field] : [], deliveryTargetAliases: [] },
      },
      resolveCliActionRequest: () => ({
        action: "reply" as const,
        args: { target: opts.target, ...payload, cliThreadRootMessageId: "005" },
      }),
    },
  };
  const dispatch = registerPreviewChannel(plugin.actions);
  const invoke = async (dryRun: boolean) => {
    const request = resolveCliThreadAction(plugin, "thread-reply", { ...opts, dryRun });
    const output = createThrowingTestRuntime();
    await messageCommand(
      {
        ...opts,
        ...request.args,
        dryRun,
        action: request.action,
        cliThreadAction: "thread-reply",
        cliThreadRootMessageId: request.rootMessageId,
      },
      {},
      output,
    );
    expect(request.args).not.toHaveProperty("cliThreadRootMessageId");
    return JSON.parse(String(vi.mocked(output.log).mock.calls[0]?.[0]));
  };
  expect((await invoke(true)).threadPreview).toStrictEqual({
    target: opts.target,
    ...(resource ? {} : { rootMessageId: "007" }),
  });
  expect(dispatch).not.toHaveBeenCalled();
  dispatch.mockImplementationOnce(async ({ params }) => {
    expect(params).toMatchObject(payload);
    expect(params).not.toHaveProperty("cliThreadRootMessageId");
    return { content: [], details: { ok: true } };
  });
  await invoke(false);
  expect(dispatch).toHaveBeenCalledOnce();
});

it("keeps a quoted message resource out of the thread preview", async () => {
  pinConfig({ profile: "full" });
  const dispatch = registerPreviewChannel();
  const output = createThrowingTestRuntime();
  await messageCommand(
    { ...opts, action: "thread-reply", cliThreadAction: "thread-reply", messageId: "005" },
    {},
    output,
  );
  const report = JSON.parse(String(vi.mocked(output.log).mock.calls[0]?.[0]));
  expect(report.threadPreview).toStrictEqual({ target: opts.target });
  expect(dispatch).not.toHaveBeenCalled();
});

it("prints a terminal-safe thread address without dispatching or quoting the message", async () => {
  pinConfig({ profile: "full" });
  const dispatch = registerPreviewChannel();
  const output = createThrowingTestRuntime();
  await messageCommand(
    { ...opts, cliThreadAction: "thread-reply", json: false, threadId: "001\u202e.002" },
    {},
    output,
  );
  const line = String(vi.mocked(output.log).mock.calls[0]?.[0]);
  expect(line).toContain("C123 (thread 001.002)");
  expect(line).not.toContain(opts.message);
  expect(dispatch).not.toHaveBeenCalled();
});
