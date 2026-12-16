import { pathToFileURL } from "node:url";
import type { AgentToolResult } from "openclaw/plugin-sdk/agent-core";
import {
  installCodexToolResultMiddleware,
  resetOpenClawOwnedToolHooks,
} from "openclaw/plugin-sdk/agent-runtime-test-contracts";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import type { RemoteWorkspaceFileReader } from "openclaw/plugin-sdk/file-access-runtime";
import { createOpenClawTestState, type OpenClawTestState } from "openclaw/plugin-sdk/test-state";
import { Type } from "typebox";
import { afterEach, beforeEach } from "vitest";
import { createCodexDynamicToolBridge } from "./dynamic-tools.js";
import { createNativeCommandItem } from "./event-projector-command.test-support.js";
import {
  createConfiguredProjection,
  createProjection,
} from "./event-projector-projection.test-support.js";
import {
  describe,
  registerCodexEventProjectorTestLifecycle,
  buildEmptyToolTelemetry,
  expect,
  it,
  vi,
  tinyPngBase64,
  fs,
  path,
  createParams,
  requireRecord,
  forCurrentTurn,
} from "./event-projector.test-harness.js";

registerCodexEventProjectorTestLifecycle();

const SECOND_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR4nGNgYAAAAAMAASsJTYQAAAAASUVORK5CYII=";

type Events = Awaited<ReturnType<typeof createProjection>>["events"];
const codexImages = "/home/dev-user/.codex/generated_images/session-1";
function nativeImage(id: string, result?: string, savedPath?: string) {
  return {
    type: "imageGeneration" as const,
    id,
    status: "completed" as const,
    ...(result === undefined ? {} : { result }),
    ...(savedPath ? { savedPath } : {}),
  };
}
const codexImage = (id: string) => nativeImage(id, tinyPngBase64, `${codexImages}/${id}.png`);
const readImages = (urls: string[] = []) =>
  Promise.all(
    urls.map(async (url) => ({ url, base64: (await fs.readFile(url)).toString("base64") })),
  );
function rawImage(id: string, result = tinyPngBase64) {
  return { type: "image_generation_call", id, status: "completed", result };
}
const assistantEvent = (id: string, text: string, raw = false) =>
  forCurrentTurn(raw ? "rawResponseItem/completed" : "item/completed", {
    item: raw
      ? { type: "message", id, role: "assistant", content: [{ type: "output_text", text }] }
      : { type: "agentMessage", id, text },
  });
function expectUndeliverableImage(events: Events) {
  const result = events.result();
  expect(result.toolMediaUrls).toBeUndefined();
  expect(result.hostOwnedToolMediaUrls).toBeUndefined();
  expect(result.replayMetadata).toStrictEqual({ hadPotentialSideEffects: true, replaySafe: false });
}
async function expectImage(events: Events) {
  const result = events.result();
  expect(result.toolMediaUrls).toHaveLength(1);
  expect(result.hostOwnedToolMediaUrls).toEqual(result.toolMediaUrls);
  const mediaUrl = result.toolMediaUrls?.[0] ?? "";
  await expect(fs.readFile(mediaUrl)).resolves.toEqual(Buffer.from(tinyPngBase64, "base64"));
  return mediaUrl;
}
function createMessageBridge(
  send: (args: Record<string, unknown>) => Promise<AgentToolResult<unknown>>,
  hookContext?: Parameters<typeof createCodexDynamicToolBridge>[0]["hookContext"],
) {
  const execute = vi.fn(send);
  const bridge = createCodexDynamicToolBridge({
    tools: [
      {
        name: "message",
        label: "Message",
        description: "Send a synthetic attachment",
        parameters: Type.Object({}, { additionalProperties: true }),
        execute: async (_callId, args) => execute(requireRecord(args, "message arguments")),
      },
    ],
    signal: new AbortController().signal,
    hookContext,
  });
  return { bridge, execute };
}
function sendMedia(
  bridge: ReturnType<typeof createCodexDynamicToolBridge>,
  mediaUrl: string,
  target?: string,
  final = true,
) {
  return bridge.handleToolCall({
    threadId: "thread-1",
    turnId: "turn-1",
    callId: "send-media",
    namespace: null,
    tool: "message",
    arguments: {
      action: "send",
      mediaUrl,
      ...(target
        ? { provider: "telegram", to: target }
        : { message: "Original source reply arguments", final }),
    },
  });
}
function receipt(partialDelivery = false) {
  return { status: "settled", partialDelivery, createdThreadIds: [] };
}
function messageResult(details: unknown): AgentToolResult<unknown> {
  return { content: [{ type: "text", text: "Sent." }], details };
}
const internalReply = (mediaUrl: unknown) => ({
  deliveryStatus: "sent",
  sourceReplySink: "internal-ui",
  sourceReply: { text: "Attached.", mediaUrls: [mediaUrl] },
});

async function createRemoteMediaDelivery(
  send: (args: Record<string, unknown>) => Promise<AgentToolResult<unknown>>,
) {
  const params = await createParams();
  const remoteWorkspaceRoot = "/remote/codex-workspace";
  const sources = {
    first: `${remoteWorkspaceRoot}/generated/first.png`,
    second: `${remoteWorkspaceRoot}/generated/second.png`,
  };
  const { events } = await createProjection(params, { remoteWorkspaceRoot });
  for (const [id, savedPath, result] of [
    ["generated-first", sources.first, tinyPngBase64],
    ["generated-second", sources.second, SECOND_PNG_BASE64],
  ] as const) {
    await events.completed({ type: "imageView", id, path: savedPath });
    await events.raw({
      type: "function_call_output",
      id,
      call_id: id,
      output: [{ type: "input_image", image_url: `data:image/png;base64,${result}` }],
    });
  }
  expect(events.result().replayMetadata?.hadPotentialSideEffects).toBe(false);
  const { bridge, execute } = createMessageBridge(send, {
    workspaceDir: params.workspaceDir,
    remoteWorkspaceRoot,
  });
  bridge.setRemoteWorkspaceFileReader?.(async ({ path: source }) => {
    if (source !== sources.first) {
      throw new Error(`Unexpected synthetic media source: ${source}`);
    }
    return Buffer.from(tinyPngBase64, "base64");
  });
  return { events, bridge, execute, sources };
}

let openClawState: OpenClawTestState;
beforeEach(async () => {
  openClawState = await createOpenClawTestState({
    layout: "state-only",
    prefix: "openclaw-codex-media-state-",
  });
});
afterEach(async () => {
  resetOpenClawOwnedToolHooks();
  await openClawState.cleanup();
});

describe("CodexAppServerEventProjector media projection", () => {
  it("fences direct tool-result callbacks after blocked media when projection closes", async () => {
    const media = createDeferred<Buffer>();
    const readRemoteWorkspaceFile = vi.fn<RemoteWorkspaceFileReader>(() => media.promise);
    const onToolResult = vi.fn();
    const { projector, events } = await createConfiguredProjection(
      { verboseLevel: "full", onToolResult },
      { remoteWorkspaceRoot: "/remote/workspace", readRemoteWorkspaceFile },
    );
    const pending = events.complete([
      nativeImage("blocked-image", "", "/remote/workspace/image.png"),
      createNativeCommandItem({
        id: "command-after-image",
        aggregatedOutput: "late-output",
      }),
    ]);
    try {
      await vi.waitFor(() => expect(readRemoteWorkspaceFile).toHaveBeenCalledOnce());
      const signal = readRemoteWorkspaceFile.mock.calls[0]?.[0].signal;
      expect(signal?.aborted === true).toBe(false);
      expect(onToolResult).not.toHaveBeenCalled();
      await projector.closeProjection();
      expect(signal?.aborted).toBe(true);
      media.resolve(Buffer.from(tinyPngBase64, "base64"));
      await pending;
      expect(onToolResult).not.toHaveBeenCalled();
    } finally {
      media.resolve(Buffer.from(tinyPngBase64, "base64"));
      await pending;
    }
  });

  it.each(["unavailable", "failed"])(
    "preserves image side effects without leaking remote paths when transfer is %s",
    async (transfer) => {
      const readRemoteWorkspaceFile = vi.fn(async () => {
        throw new Error("remote generated image is unavailable");
      });
      const { events } = await createProjection(undefined, {
        remoteWorkspaceRoot: "/remote/codex-workspace",
        ...(transfer === "failed" ? { readRemoteWorkspaceFile } : {}),
      });

      await events.completed(
        nativeImage(
          "remote-image",
          undefined,
          "/remote/codex-home/generated_images/session-1/image.png",
        ),
      );

      expect(readRemoteWorkspaceFile).toHaveBeenCalledTimes(transfer === "failed" ? 1 : 0);
      expectUndeliverableImage(events);
    },
  );

  it("does not let delayed raw completion consume a newer assistant echo", async () => {
    const { projector, events } = await createProjection();
    await projector.handleNotification(assistantEvent("answer-a", "rewritten A"));
    const rawAnswerA = projector.handleNotification(assistantEvent("answer-a", "original A", true));
    await projector.handleNotification(assistantEvent("answer-b", "rewritten B"));
    await rawAnswerA;
    await projector.handleNotification(assistantEvent("answer-b", "original B", true));
    await events.complete();

    const result = events.result();
    expect(result.assistantTexts).toEqual(["rewritten B"]);
    expect(result.lastAssistant?.content).toEqual([{ type: "text", text: "rewritten B" }]);
  });

  it("rejects oversized typed Codex images instead of using a remote saved path", async () => {
    const { events } = await createConfiguredProjection({
      config: { agents: { defaults: { mediaMaxMb: 0.000001 } } },
    });

    await events.completed(codexImage("ig_typed_capped"));

    expectUndeliverableImage(events);
  });

  it.each([true, false])(
    "materializes overlapping image events with valid raw bytes: %s",
    async (validRaw) => {
      const { events } = await createProjection();
      const raw = rawImage("ig_concurrent", validRaw ? tinyPngBase64 : "not valid base64!");
      await Promise.all(
        validRaw
          ? [events.completed(codexImage("ig_concurrent")), events.raw(raw)]
          : [events.raw(raw), events.completed(nativeImage("ig_concurrent", tinyPngBase64))],
      );
      if (validRaw) {
        await events.completed(nativeImage("ig_concurrent", tinyPngBase64));
      }
      const mediaUrl = await expectImage(events);
      await expect(fs.readdir(path.dirname(mediaUrl))).resolves.toHaveLength(1);
    },
  );

  it("drops inspected screenshots from silent replies but keeps generated images", async () => {
    const { projector, events } = await createProjection();
    await events.raw({
      type: "custom_tool_call_output",
      call_id: "inspect-reference",
      output: [{ type: "input_image", image_url: `data:image/png;base64,${SECOND_PNG_BASE64}` }],
    });
    await events.completed(codexImage("generated-final"));
    await projector.handleNotification(assistantEvent("final", "NO_REPLY"));
    await events.complete();
    const generated = [await expectImage(events)];
    const afterFinal = events.result({
      ...buildEmptyToolTelemetry(),
      finalSourceReplyDelivered: true,
    });
    expect(afterFinal.toolMediaUrls).toEqual(generated);
    expect(afterFinal.hostOwnedToolMediaUrls).toEqual(generated);
  });

  it("preserves screenshot media and route-specific identity after sending first to chat-source", async () => {
    const { events, bridge, execute, sources } = await createRemoteMediaDelivery(async () =>
      messageResult({
        messageDelivery: { ...receipt(), primaryPlatformMessageId: "sent-media-1" },
      }),
    );
    const sent = await sendMedia(bridge, sources.first, "chat-source");
    expect(sent.success).toBe(true);
    const stagedPath = execute.mock.calls[0]?.[0].mediaUrl;
    expect(stagedPath).toEqual(
      expect.stringContaining(`${path.sep}media${path.sep}outbound${path.sep}`),
    );
    await events.complete();
    const result = events.result(bridge.telemetry);

    expect(result.hostOwnedToolMediaUrls).toBeUndefined();
    const screenshots = await readImages(result.toolMediaUrls);
    const first = screenshots.find((image) => image.base64 === tinyPngBase64);
    const second = screenshots.find((image) => image.base64 === SECOND_PNG_BASE64);
    expect(screenshots.map(({ base64 }) => base64).toSorted()).toEqual(
      [tinyPngBase64, SECOND_PNG_BASE64].toSorted(),
    );
    expect(result.messagingToolSentTargets).toEqual([
      expect.objectContaining({
        provider: "telegram",
        to: "chat-source",
        mediaUrls: expect.arrayContaining([stagedPath, first?.url]),
      }),
    ]);
    expect(result.messagingToolSentMediaUrls).toEqual(
      result.messagingToolSentTargets?.[0]?.mediaUrls,
    );
    expect(result.messagingToolSentMediaUrls).not.toContain(second?.url);
  });

  it.each([
    { presentation: "file-url", final: false, remaining: [SECOND_PNG_BASE64] },
    { presentation: "error", final: false, remaining: [tinyPngBase64, SECOND_PNG_BASE64] },
    { presentation: "file-url", final: true, remaining: [] },
    { presentation: "error", final: true, remaining: [] },
  ])(
    "preserves the processed internal UI attachment: $presentation, final=$final",
    async ({ presentation, final, remaining }) => {
      installCodexToolResultMiddleware((event) => {
        if (presentation === "error") {
          return { ...event.result, details: { status: "error" } };
        }
        if (typeof event.args.mediaUrl !== "string") {
          throw new Error("Expected the staged attachment path");
        }
        return {
          ...event.result,
          details: internalReply(pathToFileURL(event.args.mediaUrl).href),
        };
      });
      const { events, bridge, execute, sources } = await createRemoteMediaDelivery(async (args) =>
        messageResult({
          status: "ok",
          ...internalReply(args.mediaUrl),
          messageDelivery: { ...receipt(), sourceReplyDelivered: true },
        }),
      );
      const sent = await sendMedia(bridge, sources.first, undefined, final);
      expect(sent.success).toBe(presentation !== "error");
      const stagedPath = execute.mock.calls[0]?.[0].mediaUrl;
      if (typeof stagedPath !== "string") {
        throw new Error("Expected the executed attachment path");
      }
      await events.complete();
      const result = events.result(bridge.telemetry);
      const mediaUrls = [pathToFileURL(stagedPath).href];
      expect(result.messagingToolSourceReplyPayloads).toEqual(
        presentation === "error" ? [] : [{ text: "Attached.", sourceReplyFinal: final, mediaUrls }],
      );
      expect(result.messagingToolSentTargets).toEqual([]);
      expect(result.messagingToolSentMediaUrls).toEqual([]);
      expect(result.messagingToolSentTexts).toEqual([]);
      expect(result.hostOwnedToolMediaUrls).toBeUndefined();
      const remainingImages = (await readImages(result.toolMediaUrls)).map((image) => image.base64);
      expect(remainingImages.toSorted()).toEqual(remaining.toSorted());
    },
  );

  it("keeps correct local image delivery evidence for a partial saved-path send", async () => {
    const params = await createParams();
    const { events } = await createProjection(params);
    const savedPath = path.join(params.workspaceDir, "generated-local.png");
    await fs.writeFile(savedPath, Buffer.from(tinyPngBase64, "base64"));
    await events.completed(nativeImage("generated-local", undefined, savedPath));
    const { bridge } = createMessageBridge(async () =>
      messageResult({ messageDelivery: receipt(true) }),
    );
    await sendMedia(bridge, savedPath, "chat-source");
    await events.complete();
    const result = events.result(bridge.telemetry);

    expect(result).toMatchObject({
      didSendViaMessagingTool: true,
      messagingToolSentTargets: [{ provider: "telegram", to: "chat-source" }],
      messagingToolSentMediaUrls: [],
      toolMediaUrls: [savedPath],
    });
    expect(result.hostOwnedToolMediaUrls).toEqual(result.toolMediaUrls);
    expect(result.messagingToolSentTargets?.flatMap((target) => target.mediaUrls ?? [])).toEqual(
      [],
    );
  });

  it.each([
    {
      label: "flat openclaw_direct__view_image",
      name: "exec",
      input: 'const r = await tools.openclaw_direct__view_image({ path: "/workspace/crop.png" });',
    },
    {
      label: "namespaced openclaw_direct.view_image with exec_command prep",
      name: "exec",
      input:
        'await tools.exec_command({ cmd: "python3 crop.py" }); await tools.openclaw_direct.view_image({ path: "/workspace/crop.png" });',
    },
    {
      label: "direct custom view_image tool call",
      name: "openclaw_direct__view_image",
      input: '{"path":"/workspace/crop.png"}',
    },
  ])(
    "never promotes $label input_image frames into user-facing reply attachments",
    async ({ name, input }) => {
      const { projector, events } = await createProjection();
      await events.raw({
        type: "custom_tool_call",
        call_id: "view-crop-1",
        name,
        input,
      });
      await events.raw({
        type: "custom_tool_call_output",
        call_id: "view-crop-1",
        output: [{ type: "input_image", image_url: `data:image/png;base64,${SECOND_PNG_BASE64}` }],
      });
      await projector.handleNotification(assistantEvent("final", "Measured the sheet."));
      await events.complete();
      const result = events.result();
      expect(result.toolMediaUrls).toBeUndefined();
      expect(result.inspectedImageUrls).toBeUndefined();
      expect(result.hostOwnedToolMediaUrls).toBeUndefined();
    },
  );

  it.each([
    {
      label: "browser screenshot",
      input: 'await tools.openclaw_direct__browser({ action: "screenshot" });',
    },
    {
      label: "mixed view_image and browser screenshot",
      input:
        'await tools.openclaw_direct__view_image({ path: "/workspace/ref.png" }); await tools.openclaw_direct__browser({ action: "screenshot" });',
    },
    {
      label: "comment mentioning view_image alongside screenshot",
      input: '// openclaw_direct__view_image\nawait tools.computer({ action: "screenshot" });',
    },
  ])("keeps non-view_image Code Mode exec output images for $label", async ({ input }) => {
    const { projector, events } = await createProjection();
    await events.raw({
      type: "custom_tool_call",
      call_id: "browser-shot-1",
      name: "exec",
      input,
    });
    await events.raw({
      type: "custom_tool_call_output",
      call_id: "browser-shot-1",
      output: [{ type: "input_image", image_url: `data:image/png;base64,${SECOND_PNG_BASE64}` }],
    });
    await projector.handleNotification(assistantEvent("final", "Here is the screenshot."));
    await events.complete();
    const result = events.result();
    expect(result.toolMediaUrls).toHaveLength(1);
    expect(result.inspectedImageUrls).toEqual(result.toolMediaUrls);
    const images = await readImages(result.toolMediaUrls);
    expect(images.map((image) => image.base64)).toEqual([SECOND_PNG_BASE64]);
  });

  it("suppresses Code Mode view_image while keeping a generated image", async () => {
    const { projector, events } = await createProjection();
    await events.raw({
      type: "custom_tool_call",
      call_id: "view-ref-1",
      name: "exec",
      input: 'await tools.openclaw_direct__view_image({ path: "/workspace/ref.png" });',
    });
    await events.raw({
      type: "custom_tool_call_output",
      call_id: "view-ref-1",
      output: [{ type: "input_image", image_url: `data:image/png;base64,${SECOND_PNG_BASE64}` }],
    });
    await events.completed(codexImage("generated-real-1"));
    await projector.handleNotification(assistantEvent("final", "Generated the updated figure."));
    await events.complete();
    const mediaUrl = await expectImage(events);
    expect(events.result().inspectedImageUrls).toBeUndefined();
    expect(events.result().toolMediaUrls).toEqual([mediaUrl]);
  });
});
