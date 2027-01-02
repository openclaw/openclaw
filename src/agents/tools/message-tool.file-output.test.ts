import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { Type } from "typebox";
import { afterEach, assert, beforeEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import type { ChannelMessageActionContext } from "../../channels/plugins/types.public.js";
import { clearRuntimeConfigSnapshot, setRuntimeConfigSnapshot } from "../../config/config.js";
import {
  workspaceConfig,
  workspaceTestPlugin,
} from "../../infra/outbound/message-action-runner.test-support.js";
import { resetPluginRuntimeStateForTest } from "../../plugins/runtime.js";
import type { AgentToolResult } from "../runtime/index.js";
import { createSandboxInputStager } from "../sandbox/input-stager.js";
import { bindSandboxInputStager } from "../sandbox/input-staging.js";
import { removeSpillFiles, resolveOwnSpillFile } from "../sessions/tools/private-temp-file.js";
import { createHostSandboxFsBridge } from "../test-helpers/host-sandbox-fs-bridge.js";
import { jsonResult } from "./common.js";
import { createMessageTool } from "./message-tool-execution.js";
import {
  registerMessageChannel,
  stubMessageSecrets,
} from "./message-tool-execution.test-support.js";
import type { MessageToolOptions } from "./message-tool-execution.types.js";

const owner = { agentId: "main", sessionId: randomUUID() };
const page = {
  ok: true,
  channelId: "C123",
  threadId: "1733688000.000001",
  messages: [
    {
      ts: "1733688000.000002",
      thread_ts: "1733688000.000001",
      text: 'line one\n🦞 "quoted" '.repeat(6000),
      user: "U123",
    },
  ],
  hasMore: true,
  userProfiles: { U123: { display_name: "Synthetic author" } },
};
const handleAction = vi.fn(
  async (_context: ChannelMessageActionContext): Promise<AgentToolResult<unknown>> =>
    jsonResult(page),
);
const tempDirs = useAutoCleanupTempDirTracker(afterEach);

function tool(options: Partial<MessageToolOptions> = {}) {
  return createMessageTool({
    config: workspaceConfig,
    conversationReadOrigin: "direct-operator",
    ...owner,
    ...options,
  });
}
function capturePath(result: { details?: unknown }) {
  assert(isRecord(result.details));
  assert(typeof result.details.path === "string");
  return result.details.path;
}
const read = {
  action: "read",
  channel: "workspace",
  target: "channel:C123",
  readAs: "bot",
  output: "file",
};

beforeEach(() => {
  stubMessageSecrets();
  setRuntimeConfigSnapshot(workspaceConfig);
  handleAction.mockReset().mockImplementation(async () => jsonResult(page));
  registerMessageChannel({
    ...workspaceTestPlugin,
    actions: {
      describeMessageTool: () => ({
        actions: ["read", "channel-list", "send"],
        schema: [
          {
            actions: ["read", "channel-list"],
            properties: { readAs: Type.Optional(Type.String()) },
          },
        ],
      }),
      handleAction,
    },
  });
});
afterEach(async () => {
  await removeSpillFiles(owner);
  resetPluginRuntimeStateForTest();
  clearRuntimeConfigSnapshot();
  vi.restoreAllMocks();
});

it("captures the complete native thread result without model transcription", async () => {
  const result = await tool().execute("capture", {
    ...read,
    threadId: page.threadId,
    after: "1733688000.000000",
  });
  expect(result.details).toEqual({
    path: expect.any(String),
    bytes: Buffer.byteLength(JSON.stringify(page)),
  });
  const path = capturePath(result);
  expect(await resolveOwnSpillFile(owner, path)).toBe(path);
  expect(
    await resolveOwnSpillFile({ ...owner, sessionId: "another-session" }, path),
  ).toBeUndefined();
  expect(await fs.readFile(path, "utf8")).toBe(JSON.stringify(page));
  if (process.platform !== "win32") {
    expect((await fs.stat(path)).mode & 0o777).toBe(0o600);
  }
  expect(handleAction).toHaveBeenCalledWith(
    expect.objectContaining({
      params: expect.objectContaining({
        readAs: "bot",
        threadId: page.threadId,
        after: "1733688000.000000",
      }),
    }),
  );
  expect(handleAction.mock.calls[0]?.[0].params).not.toHaveProperty("output");
  expect(JSON.stringify(result)).not.toContain("Synthetic author");
});

it("captures empty channel pages without losing the continuation token", async () => {
  const listing = { ok: true, channels: [], nextPageToken: "page-2", teamId: "T123" };
  handleAction.mockResolvedValueOnce(jsonResult(listing));
  const result = await tool().execute("listing", {
    action: "channel-list",
    channel: "workspace",
    readAs: "user",
    output: "file",
  });
  expect(await fs.readFile(capturePath(result), "utf8")).toBe(JSON.stringify(listing));
  expect(handleAction).toHaveBeenCalledWith(
    expect.objectContaining({ params: expect.objectContaining({ readAs: "user" }) }),
  );
});

it("keeps the default inline result unchanged", async () => {
  const result = await tool().execute("inline", { ...read, output: undefined });
  expect(result.details).toEqual(page);
});

it.each([{ ok: false, error: "read denied" }, { error: "transport failure" }])(
  "does not turn a failed read into a successful capture: %j",
  async (failure) => {
    handleAction.mockResolvedValueOnce(jsonResult(failure));
    const result = await tool().execute("failed", read);
    expect(result.details).toEqual(failure);
  },
);

it("does not capture a dry run", async () => {
  const result = await tool().execute("dry", { ...read, dryRun: true });
  expect(result.details).not.toHaveProperty("path");
  expect(handleAction).not.toHaveBeenCalled();
});

it.each([
  { ...read, action: "send", message: "must not be sent" },
  { ...read, output: "other" },
])("rejects invalid file output before channel dispatch", async (params) => {
  await expect(tool().execute("invalid", params)).rejects.toThrow(/output/);
  expect(handleAction).not.toHaveBeenCalled();
});

it("requires a session owner instead of creating an unowned host capture", async () => {
  await expect(tool({ sessionId: undefined }).execute("unowned", read)).rejects.toThrow(/session/);
  expect(handleAction).not.toHaveBeenCalled();
});

it("uses the sandbox's input staging rather than a host-only path", async () => {
  const root = tempDirs.make("message-capture-sandbox-");
  const bridge = createHostSandboxFsBridge(root);
  const stage = vi.fn(createSandboxInputStager({ root, bridge, assertCurrent: () => {} }));
  bindSandboxInputStager(bridge, stage);
  const sandboxTool = tool({ sandboxRoot: root, sandboxFsBridge: bridge });
  const result = await sandboxTool.execute("sandbox", read);
  const captured = await bridge.readFile({ filePath: capturePath(result) });
  expect(captured.toString("utf8")).toBe(JSON.stringify(page));
  expect(stage).toHaveBeenCalledWith(expect.objectContaining({ content: JSON.stringify(page) }));
  stage.mockRejectedValueOnce(new Error("capture disk full"));
  await expect(sandboxTool.execute("disk-full", read)).rejects.toThrow("capture disk full");
});
