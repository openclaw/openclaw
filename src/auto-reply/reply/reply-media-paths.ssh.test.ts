import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { deliverAgentCommandResult } from "../../agents/command/delivery.js";
import type { SandboxFsBridge } from "../../agents/sandbox/fs-bridge.types.js";
import { createSandboxTestContext } from "../../agents/sandbox/test-fixtures.js";
import type { SandboxContext } from "../../agents/sandbox/types.js";
import { saveMediaBuffer } from "../../media/store.js";
import { setActivePluginRegistry } from "../../plugins/runtime.js";
import { drainGlobalSingletonLifecycleState } from "../../shared/global-singleton.js";
import { createOutboundTestPlugin, createTestRegistry } from "../../test-utils/channel-plugins.js";
import {
  createOpenClawTestState,
  type OpenClawTestState,
} from "../../test-utils/openclaw-test-state.js";
import { getReplyPayloadMetadata } from "../reply-payload.js";
import { buildReplyPayloads } from "./agent-runner-payloads.js";
import { createReplyMediaPathNormalizer } from "./reply-media-paths.js";

const deliverMock = vi.hoisted(() => vi.fn(async () => []));
// mock-isolation: Record the outbound payloads without a live channel.
vi.mock("../../infra/outbound/deliver.js", () => ({
  deliverOutboundPayloads: deliverMock,
  deliverOutboundPayloadsInternal: deliverMock,
}));

const sandboxMocks = vi.hoisted(() => ({
  ensureSandboxWorkspaceForSession: vi.fn(),
  resolveSandboxContext: vi.fn<() => Promise<SandboxContext | null>>(),
}));
// mock-isolation: Prevent real SSH provisioning; media loading and read policy stay real.
vi.mock("../../agents/sandbox/context.js", () => sandboxMocks);

function unexpected(method: string): never {
  throw new Error(`unexpected ${method}`);
}

let state: OpenClawTestState;
let sandbox: SandboxContext;
const bytes = Buffer.from("# Remote draft\nOnly the SSH workspace owns these bytes.\n");
const mp3 = Buffer.from([0xff, 0xfb, 0x90, 0x00]);
const readFile = vi.fn<SandboxFsBridge["readFile"]>();
const dispose = vi.fn();

beforeEach(async () => {
  state = await createOpenClawTestState({ layout: "state-only" });
  readFile.mockReset().mockResolvedValue(bytes);
  dispose.mockReset();
  const workspaceDir = state.statePath("workspace");
  await fs.mkdir(path.join(workspaceDir, "notes"), { recursive: true });
  await fs.writeFile(path.join(workspaceDir, "notes/draft.md"), "stale host draft");
  sandbox = createSandboxTestContext({
    overrides: {
      backendId: "ssh",
      workspaceDir,
      containerWorkdir: "/remote/workspace",
      tools: {},
      fsBridge: {
        readFile,
        resolvePath: () => unexpected("resolvePath"),
        writeFile: async () => unexpected("writeFile"),
        mkdirp: async () => unexpected("mkdirp"),
        remove: async () => unexpected("remove"),
        rename: async () => unexpected("rename"),
        stat: async () => null,
      },
      [Symbol.dispose]: dispose,
    },
  });
  Object.values(sandboxMocks).forEach((mock) => mock.mockReset().mockResolvedValue(sandbox));
});

afterEach(async () => {
  await drainGlobalSingletonLifecycleState();
  await state.cleanup();
});

function normalizer(options: Partial<Parameters<typeof createReplyMediaPathNormalizer>[0]> = {}) {
  const { workspaceAccess } = sandbox;
  const policy = { mode: "all", backend: "ssh", workspaceAccess } as const;
  return createReplyMediaPathNormalizer({
    cfg: { agents: { defaults: { sandbox: policy } } },
    sessionKey: sandbox.sessionKey,
    agentId: "main",
    workspaceDir: sandbox.workspaceDir,
    ...options,
  });
}

it("hydrates channel media from the bridge instead of the host mirror", async () => {
  const result = await normalizer({ messageProvider: "slack" })({ mediaUrls: ["notes/draft.md"] });
  expect(await fs.readFile(result.mediaUrl!)).toEqual(bytes);
  expect(result.attachments?.[0]).toMatchObject({ name: "draft.md", mimeType: "text/markdown" });
  expect(getReplyPayloadMetadata(result)?.assistantMediaFailures).toBeUndefined();
  expect(dispose).toHaveBeenCalledOnce();
});

it("reuses a remote file's saved copy within one reply only", async () => {
  const reply = normalizer({ reuseCopies: true });
  const early = await reply({ mediaUrls: ["notes/draft.md"] });
  const final = await reply({ mediaUrls: ["/remote/workspace/notes/draft.md"] });
  expect(final.mediaUrl).toBe(early.mediaUrl);

  const nextReply = await normalizer({ reuseCopies: true })({ mediaUrls: ["notes/draft.md"] });
  expect(nextReply.mediaUrl).not.toBe(early.mediaUrl);
});

it("keeps separate copies outside chat replies", async () => {
  const prepare = normalizer();
  const first = await prepare({ mediaUrls: ["notes/draft.md"] });
  const second = await prepare({ mediaUrls: ["notes/draft.md"] });
  expect(second.mediaUrl).not.toBe(first.mediaUrl);
});

it("sends the new contents when a remote file is rewritten within one reply", async () => {
  const reply = normalizer({ reuseCopies: true });
  const draft = await reply({ mediaUrls: ["notes/draft.md"] });
  const revised = Buffer.from("# Revised\n");
  readFile.mockResolvedValue(revised);
  const final = await reply({ mediaUrls: ["notes/draft.md"] });
  expect(final.mediaUrl).not.toBe(draft.mediaUrl);
  expect(await fs.readFile(final.mediaUrl!)).toEqual(revised);
  expect(await fs.readFile(draft.mediaUrl!)).toEqual(bytes);
});

it("delivers a file in the final reply that was rewritten after the message tool sent it", async () => {
  const draft = "notes/draft.md";
  const revised = Buffer.from("# Revised\n");
  readFile.mockResolvedValue(revised);
  const { replyPayloads } = await buildReplyPayloads({
    payloads: [{ text: "Remaining text", mediaUrls: [draft] }],
    blockStreamingEnabled: false,
    blockReplyPipeline: null,
    replyToMode: "off",
    messageProvider: "fixture",
    originatingTo: "chat-1",
    messagingToolSentTargets: [
      { tool: "message", provider: "fixture", to: "chat-1", mediaUrls: [draft] },
    ],
    messagingToolSentMediaUrls: [draft],
    normalizeMediaPaths: normalizer({ reuseCopies: true }),
  });
  expect(replyPayloads).toMatchObject([
    { text: "Remaining text", mediaUrls: [expect.any(String)] },
  ]);
  expect(await fs.readFile(replyPayloads[0]!.mediaUrls![0]!)).toEqual(revised);
});

it("reports a rewritten remote file it cannot read instead of sending the old copy", async () => {
  const reply = normalizer();
  await reply({ mediaUrls: ["notes/draft.md"] });
  readFile.mockRejectedValue(new Error("connection lost"));
  const final = await reply({ text: "Revised.", mediaUrls: ["notes/draft.md"] });
  expect(final.mediaUrls).toBeUndefined();
  expect(final.text).toContain("Revised.");
  expect(final.text).toContain("draft.md");
  expect(getReplyPayloadMetadata(final)?.assistantMediaFailures).toHaveLength(1);
});

it("maps remote absolute paths and blocks paths outside the workspace", async () => {
  const result = await normalizer()({
    mediaUrls: ["/remote/workspace/notes/draft.md", "../outside.md", "/etc/passwd"],
  });
  expect(await fs.readFile(result.mediaUrl!)).toEqual(bytes);
  expect(result.mediaUrls).toHaveLength(1);
  expect(getReplyPayloadMetadata(result)?.assistantMediaFailures).toHaveLength(2);
  expect(readFile).toHaveBeenCalledOnce();
});

it.each([
  ["denied workspace", "notes/draft.md", "none", {}],
  ["unsupported HTML", "report.html", "rw", { code: "unsupported-format" }],
] as const)("rejects %s before reads", async (_name, file, access, failure) => {
  sandbox.workspaceAccess = access;
  const result = await normalizer()({ mediaUrls: [file] });
  expect(result.mediaUrls).toBeUndefined();
  expect(getReplyPayloadMetadata(result)?.assistantMediaFailures).toMatchObject([failure]);
  expect(dispose).toHaveBeenCalledOnce();
  expect(readFile).not.toHaveBeenCalled();
});

it("keeps reply text, managed media and HTTP attachments when SSH preparation fails", async () => {
  const managed = await saveMediaBuffer(mp3, "audio/mpeg", "tool-speech-synthesis");
  sandboxMocks.resolveSandboxContext.mockRejectedValue(new Error("SSH unavailable"));
  sandboxMocks.ensureSandboxWorkspaceForSession.mockRejectedValue(new Error("SSH unavailable"));
  const result = await normalizer()({
    text: "Draft attached",
    mediaUrls: ["notes/draft.md", managed.path, "https://example.com/image.png"],
  });
  expect(result.text).toContain("Draft attached");
  expect(result.mediaUrls).toEqual([managed.path, "https://example.com/image.png"]);
  expect(getReplyPayloadMetadata(result)?.assistantMediaFailures).toHaveLength(1);
  expect(readFile).not.toHaveBeenCalled();
});

it("delivers a rewritten file from agent --deliver after the message tool sent its draft", async () => {
  const { workspaceAccess, workspaceDir } = sandbox;
  const revised = Buffer.from("# Revised\n");
  readFile.mockResolvedValue(revised);
  setActivePluginRegistry(
    createTestRegistry([
      {
        pluginId: "slack",
        source: "test",
        plugin: createOutboundTestPlugin({
          id: "slack",
          outbound: {
            deliveryMode: "direct",
            sendText: async () => ({ channel: "slack", messageId: "text" }),
          },
        }),
      },
    ]),
  );
  const sentPath = "/remote/workspace/notes/draft.md";
  const delivered = await deliverAgentCommandResult({
    cfg: {
      agents: {
        defaults: { sandbox: { mode: "all", backend: "ssh", workspaceAccess } },
        entries: { main: { workspace: workspaceDir } },
      },
    },
    deps: {},
    runtime: { log: vi.fn(), error: vi.fn(), exit: vi.fn() },
    opts: { message: "go", deliver: true, replyChannel: "slack", replyTo: "channel:C123" },
    outboundSession: { key: sandbox.sessionKey, agentId: "main" },
    sessionEntry: undefined,
    payloads: [{ text: "Here is the report.", mediaUrls: ["notes/draft.md"] }],
    result: {
      meta: { durationMs: 1 },
      messagingToolSentMediaUrls: [sentPath],
      messagingToolSentTargets: [
        { tool: "message", provider: "slack", to: "channel:C123", mediaUrls: [sentPath] },
      ],
    },
  });
  const media = delivered.payloads.flatMap((payload) => payload.mediaUrls ?? []);
  expect(media).toHaveLength(1);
  expect(await fs.readFile(media[0]!)).toEqual(revised);
});
