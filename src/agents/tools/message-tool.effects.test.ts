import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import {
  CHANNEL_MESSAGE_ACTION_NAMES,
  type ChannelMessageActionName,
  resolveChannelMessageActionFacts,
} from "../../channels/plugins/message-action-names.js";
import { clearRuntimeConfigSnapshot, setRuntimeConfigSnapshot } from "../../config/config.js";
import { deliverOutboundPayloadsInternal } from "../../infra/outbound/deliver.js";
import { messageActionProgress } from "../../infra/outbound/message-action-progress.js";
import {
  workspaceConfig,
  workspaceTestPlugin,
} from "../../infra/outbound/message-action-runner.test-support.js";
import {
  initializeGlobalHookRunner,
  resetGlobalHookRunner,
} from "../../plugins/hook-runner-global.js";
import { createMockPluginRegistry } from "../../plugins/hooks.test-fixtures.js";
import { resetPluginRuntimeStateForTest } from "../../plugins/runtime.js";
import { removeSpillFiles } from "../sessions/tools/private-temp-file.js";
import { readToolEffectReceipt } from "../tool-effect-receipt.js";
import { isReplaySafeToolCall } from "../tool-mutation.js";
import { jsonResult } from "./common.js";
import { createMessageTool } from "./message-tool-execution.js";
import {
  registerMessageChannel,
  stubMessageSecrets,
} from "./message-tool-execution.test-support.js";
import { MessageToolSchema } from "./message-tool-schema.js";

const effects = vi.hoisted(() => [] as { name: string; marked: boolean }[]);
const viaGateway = vi.hoisted(() => ({ current: false }));
function happened(name: string) {
  effects.push({ name, marked: messageActionProgress.getStore()?.acting === true });
}
vi.mock("../../infra/outbound/deliver-queue-admission.js", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../../infra/outbound/deliver-queue-admission.js")>();
  const enqueue: typeof actual.stageAndEnqueueOutboundDelivery = async (params, ...rest) => {
    if (params.payloads.length > 0) {
      happened("queue");
    }
    return await actual.stageAndEnqueueOutboundDelivery(params, ...rest);
  };
  return { ...actual, stageAndEnqueueOutboundDelivery: enqueue };
});
vi.mock("../../media/store.read-scope.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../media/store.read-scope.js")>();
  const write: typeof actual.writeReadScopeMediaBuffer = async (params) => {
    happened("staged file");
    await actual.writeReadScopeMediaBuffer(params);
  };
  return { ...actual, writeReadScopeMediaBuffer: write };
});
vi.mock("../../gateway/internal-source-reply-persistence.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../gateway/internal-source-reply-persistence.js")>()),
  persistInternalSourceReply: async () => happened("transcript"),
}));

vi.mock("./message-tool-gateway.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./message-tool-gateway.js")>()),
  createMessageToolGateway: () =>
    viaGateway.current
      ? { request: async () => await outward("gateway", { ok: true, messageId: "message-1" }) }
      : undefined,
}));

const kinds: Record<ChannelMessageActionName, "read" | "write"> = {
  send: "write",
  broadcast: "write",
  poll: "write",
  "poll-vote": "write",
  react: "write",
  reactions: "read",
  read: "read",
  edit: "write",
  unsend: "write",
  reply: "write",
  sendWithEffect: "write",
  renameGroup: "write",
  setGroupIcon: "write",
  addParticipant: "write",
  removeParticipant: "write",
  leaveGroup: "write",
  sendAttachment: "write",
  delete: "write",
  pin: "write",
  unpin: "write",
  "list-pins": "read",
  permissions: "read",
  "thread-create": "write",
  "thread-list": "read",
  "thread-reply": "write",
  search: "read",
  sticker: "write",
  "sticker-search": "read",
  "member-info": "read",
  "role-info": "read",
  "emoji-list": "read",
  "emoji-upload": "write",
  "sticker-upload": "write",
  "role-add": "write",
  "role-remove": "write",
  "channel-info": "read",
  "channel-list": "read",
  "channel-create": "write",
  "conversation-open": "write",
  "channel-edit": "write",
  "channel-delete": "write",
  "channel-move": "write",
  "category-create": "write",
  "category-edit": "write",
  "category-delete": "write",
  "topic-create": "write",
  "topic-edit": "write",
  "voice-status": "read",
  "event-list": "read",
  "event-create": "write",
  timeout: "write",
  kick: "write",
  ban: "write",
  "set-profile": "write",
  "set-presence": "write",
  "download-file": "write",
  "upload-file": "write",
};
const routes = ["plugin", "core", "gateway", "gateway delivery", "webchat"] as const;
type Route = (typeof routes)[number];
const owner = { agentId: "main", sessionId: randomUUID() };
const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const config = { ...workspaceConfig, agents: { defaults: { mediaMaxMb: 1 } } };
const sent = { channel: "workspace", messageId: "message-1" };
let failure: Error | undefined;
async function outward<T>(name: string, result: T): Promise<T> {
  happened(name);
  if (failure) {
    throw failure;
  }
  return result;
}

function setup(route: Route) {
  viaGateway.current = route.startsWith("gateway");
  const viaCore = route === "core" || route === "gateway delivery";
  registerMessageChannel({
    ...workspaceTestPlugin,
    outbound: {
      deliveryMode: route === "gateway delivery" ? "gateway" : "direct",
      sendText: async () => await outward("adapter", sent),
      sendMedia: async () => await outward("adapter", sent),
      sendPoll: async () => await outward("adapter", sent),
    },
    actions: {
      describeMessageTool: () => ({ actions: [...CHANNEL_MESSAGE_ACTION_NAMES] }),
      supportsAction: ({ action }) => !viaCore || (action !== "send" && action !== "poll"),
      resolveExecutionMode: () => (route === "gateway" ? "gateway" : "local"),
      handleAction: async () =>
        await outward("plugin", jsonResult({ ok: true, messageId: "message-1" })),
    },
  });
}

beforeEach(() => {
  vi.stubEnv("OPENCLAW_STATE_DIR", tempDirs.make("openclaw-message-effects-"));
  stubMessageSecrets();
  setRuntimeConfigSnapshot(config);
});
afterEach(async () => {
  await removeSpillFiles(owner);
  resetGlobalHookRunner();
  resetPluginRuntimeStateForTest();
  clearRuntimeConfigSnapshot();
  failure = undefined;
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

async function run(
  action: ChannelMessageActionName,
  options: Record<string, unknown> = {},
  route: Route = "plugin",
) {
  setup(route);
  effects.length = 0;
  const webchat = route === "webchat";
  const args: Record<string, unknown> = {
    action,
    message: "hello",
    messageId: "1733688000.000001",
    ...(webchat ? {} : { channel: "workspace" }),
    ...(action === "poll" ? { pollQuestion: "Ready?", pollOption: ["Yes", "No"] } : {}),
    ...(action === "broadcast" ? { targets: ["channel:C123"] } : {}),
    ...(webchat || resolveChannelMessageActionFacts(action)?.targetMode === "none"
      ? {}
      : { target: "channel:C123" }),
    ...options,
  };
  const outcome = await createMessageTool({
    config,
    conversationReadOrigin: "direct-operator",
    ...owner,
    ...(webchat
      ? {
          agentSessionKey: "agent:main:main",
          currentChannelProvider: "webchat",
          sourceReplyDeliveryMode: "message_tool_only" as const,
        }
      : {}),
  })
    .execute(action, args)
    .then(
      (value) => ({ value, failed: false }),
      (value: unknown) => ({ value, failed: true }),
    );
  const safe = isReplaySafeToolCall("message", args);
  const counts = !readToolEffectReceipt(outcome.value) && !safe;
  const names = effects.map(({ name }) => name);
  expect(
    effects.filter(({ marked }) => !marked),
    `${JSON.stringify(args)} acted before the tool said so`,
  ).toEqual([]);
  expect(counts, `${JSON.stringify(args)} did ${names.join(", ") || "nothing"}`).toBe(
    names.length > 0 && !safe,
  );
  const error = outcome.failed ? String(outcome.value) : undefined;
  return { failed: outcome.failed, error, counts, effects: names };
}

it.each(CHANNEL_MESSAGE_ACTION_NAMES)("reports the effect of %s", async (action) => {
  const writes = kinds[action] === "write";
  const acted = { counts: writes, effects: ["plugin"] };

  await expect(run(action)).resolves.toMatchObject({ failed: false, ...acted });
  await expect(run(action, { dryRun: true })).resolves.toMatchObject({ effects: [] });
  const writesFile = action === "read" || action === "channel-list";
  await expect(run(action, { output: "file" })).resolves.toMatchObject(
    writesFile
      ? { failed: false, counts: true, effects: ["plugin"] }
      : { failed: true, counts: false, effects: [] },
  );
  failure = new Error("connection lost");
  await expect(run(action)).resolves.toMatchObject(acted);
  failure = undefined;

  for (const invalid of [
    { channel: "missing" },
    { accountId: "missing" },
    { presentation: "{" },
    { media: "data:image/png;base64,AAAA" },
  ]) {
    await expect(run(action, invalid), JSON.stringify(invalid)).resolves.toMatchObject({
      counts: false,
      effects: [],
    });
  }
  if (resolveChannelMessageActionFacts(action)?.targetMode !== "none") {
    await run(action, { target: "" });
  }
});

const tooLarge = Buffer.alloc(2 * 1024 * 1024).toString("base64");
const nothingToSend = { message: "" };
it.each<[string, ChannelMessageActionName, Record<string, unknown>, readonly Route[]]>([
  ["empty", "send", nothingToSend, routes],
  ["empty", "broadcast", nothingToSend, ["plugin", "core"]],
  ["without targets", "broadcast", { targets: [] }, ["plugin", "core"]],
  ["with poll fields", "send", { pollQuestion: "Ready?" }, ["plugin", "core", "gateway"]],
  ["with broken base64", "send", { buffer: "%%%" }, ["plugin", "core"]],
  ["with a large buffer", "send", { buffer: tooLarge }, ["plugin", "core", "webchat"]],
  ["with a missing file", "upload-file", { media: "/missing/file.png" }, ["plugin", "gateway"]],
  ["with a missing file", "reply", { media: "/missing/file.png" }, ["plugin", "gateway"]],
  ["without a question", "poll", { pollQuestion: "" }, ["core", "gateway delivery"]],
  ["with one option", "poll", { pollOption: ["Yes"] }, ["core", "gateway delivery"]],
  ["with a broken duration", "poll", { pollDurationHours: -1 }, ["core", "gateway delivery"]],
])("keeps the retry of a call %s: %s", async (_case, action, invalid, onRoutes) => {
  for (const route of onRoutes) {
    await expect(run(action, invalid, route), route).resolves.toMatchObject({
      counts: false,
      effects: [],
    });
  }
});

it.each(["refuses", "fails"])("keeps the retry when a hook %s", async (outcome) => {
  initializeGlobalHookRunner(
    createMockPluginRegistry([
      {
        hookName: "message_sending",
        handler: () => {
          if (outcome === "fails") {
            throw new Error("hook failed");
          }
          return { cancel: true };
        },
      },
    ]),
  );
  await expect(run("send", {}, "core")).resolves.toMatchObject(
    outcome === "refuses" ? { counts: false, effects: [] } : {},
  );
});

it("says that it is acting before every kind of effect", async () => {
  await expect(run("send", {}, "core")).resolves.toMatchObject({ effects: ["queue", "adapter"] });
  await expect(run("poll", {}, "core")).resolves.toMatchObject({ effects: ["adapter"] });
  await expect(run("broadcast", {}, "core")).resolves.toMatchObject({
    effects: ["queue", "adapter"],
  });
  for (const route of ["gateway", "gateway delivery"] as const) {
    for (const action of ["send", "poll"] as const) {
      await expect(run(action, {}, route)).resolves.toMatchObject({ effects: ["gateway"] });
    }
  }
  await expect(run("send", {}, "webchat")).resolves.toMatchObject({ effects: ["transcript"] });
  await expect(run("send", { buffer: "aGVsbG8=" }, "core")).resolves.toMatchObject({
    effects: ["staged file", "queue", "adapter"],
  });
  failure = new Error("connection lost");
  await expect(run("send", {}, "core")).resolves.toMatchObject({ failed: true, counts: true });
});

it("says that it is acting before an adapter call that skips the queue", async () => {
  setup("core");
  effects.length = 0;
  const payloads = [{ text: "hello" }];
  await messageActionProgress.run({ acting: false }, () =>
    deliverOutboundPayloadsInternal({
      cfg: config,
      channel: "workspace",
      to: "C123",
      payloads,
      skipQueue: true,
    }),
  );
  expect(effects).toEqual([{ name: "adapter", marked: true }]);
});

it.each(routes)("matches what happened for any bad option on the %s route", async (route) => {
  const schema = MessageToolSchema.properties;
  for (const name of Object.keys(schema).filter((key) => key !== "action")) {
    for (const value of ["", {}]) {
      await run(route === "plugin" ? "reply" : "send", { [name]: value }, route);
    }
  }
});
