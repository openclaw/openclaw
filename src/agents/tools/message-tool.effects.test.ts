import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  CHANNEL_MESSAGE_ACTION_NAMES,
  type ChannelMessageActionName,
  resolveChannelMessageActionFacts,
} from "../../channels/plugins/message-action-names.js";
import type { ChannelMessageActionContext } from "../../channels/plugins/types.public.js";
import { clearRuntimeConfigSnapshot, setRuntimeConfigSnapshot } from "../../config/config.js";
import {
  workspaceConfig,
  workspaceTestPlugin,
} from "../../infra/outbound/message-action-runner.test-support.js";
import { resetPluginRuntimeStateForTest } from "../../plugins/runtime.js";
import type { AgentToolResult } from "../runtime/index.js";
import { removeSpillFiles } from "../sessions/tools/private-temp-file.js";
import { readToolEffectReceipt } from "../tool-effect-receipt.js";
import { isReplaySafeToolCall } from "../tool-mutation.js";
import { jsonResult } from "./common.js";
import { createMessageTool } from "./message-tool-execution.js";
import {
  registerMessageChannel,
  stubMessageSecrets,
} from "./message-tool-execution.test-support.js";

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
const writesFile = new Set<ChannelMessageActionName>(["read", "channel-list"]);
const owner = { agentId: "main", sessionId: randomUUID() };
const handleAction = vi.fn<
  (context: ChannelMessageActionContext) => Promise<AgentToolResult<unknown>>
>(async () => jsonResult({ ok: true, messageId: "message-1" }));

beforeEach(() => {
  stubMessageSecrets();
  setRuntimeConfigSnapshot(workspaceConfig);
  registerMessageChannel({
    ...workspaceTestPlugin,
    actions: {
      describeMessageTool: () => ({ actions: [...CHANNEL_MESSAGE_ACTION_NAMES] }),
      supportsAction: () => true,
      handleAction,
    },
  });
});
afterEach(async () => {
  await removeSpillFiles(owner);
  resetPluginRuntimeStateForTest();
  clearRuntimeConfigSnapshot();
  handleAction.mockClear();
  vi.restoreAllMocks();
});

async function run(action: ChannelMessageActionName, options: Record<string, unknown>) {
  const args = {
    action,
    channel: "workspace",
    message: "hello",
    messageId: "1733688000.000001",
    pollQuestion: "Ready?",
    pollOption: ["Yes", "No"],
    ...(action === "broadcast" ? { targets: ["channel:C123"] } : {}),
    ...(resolveChannelMessageActionFacts(action)?.targetMode === "none"
      ? {}
      : { target: "channel:C123" }),
    ...options,
  };
  if (action !== "poll") {
    Reflect.deleteProperty(args, "pollQuestion");
    Reflect.deleteProperty(args, "pollOption");
  }
  const outcome = await createMessageTool({
    config: workspaceConfig,
    conversationReadOrigin: "direct-operator",
    ...owner,
  })
    .execute(action, args)
    .then(
      (value) => ({ value, failed: false }),
      (value: unknown) => ({ value, failed: true }),
    );
  return {
    ...outcome,
    counts: !readToolEffectReceipt(outcome.value) && !isReplaySafeToolCall("message", args),
  };
}

it.each(CHANNEL_MESSAGE_ACTION_NAMES)(
  "reports the effect of %s for every option",
  async (action) => {
    const writes = kinds[action] === "write";

    await expect(run(action, {})).resolves.toMatchObject({ failed: false, counts: writes });
    expect(handleAction).toHaveBeenCalledOnce();

    handleAction.mockClear();
    await expect(run(action, { dryRun: true })).resolves.toMatchObject({ counts: false });
    await expect(run(action, { output: "file" })).resolves.toMatchObject(
      writesFile.has(action) ? { failed: false, counts: true } : { failed: true, counts: false },
    );
    expect(handleAction).toHaveBeenCalledTimes(writesFile.has(action) ? 1 : 0);

    handleAction.mockClear();
    await expect(run(action, { channel: "missing" })).resolves.toMatchObject({ counts: false });
    expect(handleAction).not.toHaveBeenCalled();

    handleAction.mockRejectedValueOnce(new Error("connection lost"));
    await expect(run(action, {})).resolves.toMatchObject({ counts: writes });
    expect(handleAction).toHaveBeenCalledOnce();
  },
);
