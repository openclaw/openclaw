import fs from "node:fs/promises";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as sandboxPaths from "../../agents/sandbox-paths.js";
import { jsonResult } from "../../agents/tools/common.js";
import type { ChannelPlugin } from "../../channels/plugins/types.public.js";
import type { OpenClawConfig } from "../../config/config.js";
import { setActivePluginRegistry } from "../../plugins/runtime.js";
import { createTestRegistry } from "../../test-utils/channel-plugins.js";
import {
  createActionPluginBase,
  createGatewayActionPlugin,
  messageActionRunnerMocks as mocks,
  resetMessageActionRunnerMocks,
  runMessageAction as runAction,
  setMessageActionTestPlugin as setTestPlugin,
  useActionHubPluginFixture,
  readFirstPluginCall,
  readMockCallArg,
  readRecordField,
  expectRecordFields,
  createEnabledMessageActionConfig,
} from "./message-action-runner.test-helpers.js";
import { ensureOutboundSessionEntry, resolveOutboundSessionRoute } from "./outbound-session.js";
import { normalizeReplyPayloadsForDelivery } from "./payloads.js";

const cli = { clientName: "cli", mode: "cli" } as const;

type SendInput = Omit<Parameters<typeof runAction>[0], "action" | "cfg" | "params"> & {
  cfg?: OpenClawConfig;
  params: Record<string, unknown> & { channel: string };
};
function runMessageAction({ cfg, ...input }: SendInput) {
  return runAction({
    action: "send",
    dryRun: false,
    cfg: cfg ?? createEnabledMessageActionConfig(input.params.channel),
    ...input,
  });
}
function registerGatewayChat(handleAction = vi.fn(async () => jsonResult({ ok: true }))) {
  const plugin = createGatewayActionPlugin({
    pluginId: "gatewaychat",
    label: "Gateway Chat",
    blurb: "Gateway Chat send test plugin.",
    actions: ["send"],
    messaging: { targetResolver: { looksLikeId: () => true } },
    handleAction,
  });
  setTestPlugin(plugin, "gatewaychat");
  return plugin;
}
function gatewayMessageParams() {
  const call = readMockCallArg(mocks.callGatewayLeastPrivilege, "gateway least privilege call");
  return readRecordField(
    readRecordField(call, "params", "gateway call params"),
    "params",
    "gateway message params",
  );
}
function sendTo(
  channel: string,
  target: string,
  params: Record<string, unknown>,
  options: Omit<SendInput, "params"> = {},
) {
  return runMessageAction({ gateway: cli, ...options, params: { channel, target, ...params } });
}
const gatewaySend = (params: Record<string, unknown>, options?: Omit<SendInput, "params">) =>
  sendTo("gatewaychat", "user-123", params, options);
const cardSend = (params: Record<string, unknown>, options?: Omit<SendInput, "params">) =>
  sendTo("cardchat", "channel:test-card", params, options);

describe("runMessageAction plugin dispatch", () => {
  beforeEach(() => {
    resetMessageActionRunnerMocks();
    vi.mocked(resolveOutboundSessionRoute).mockReset();
  });
  it("requests an exact route before a checked send and does not send if refused", async () => {
    registerGatewayChat();
    const checkSessionRoute = vi.fn(async () => {
      throw new Error("inexact route");
    });

    await expect(
      gatewaySend({ message: "hello" }, { agentId: "main", checkSessionRoute }),
    ).rejects.toThrow("inexact route");
    expect(resolveOutboundSessionRoute).toHaveBeenLastCalledWith(
      expect.objectContaining({ requireExactSession: true }),
    );
    expect(checkSessionRoute).toHaveBeenCalledTimes(1);
    const [route, resolvedAccount] = checkSessionRoute.mock.calls[0] as unknown[];
    expect(route).toBeNull();
    expect(resolvedAccount).toBeUndefined();
    expect(mocks.executeSendAction).not.toHaveBeenCalled();
    expect(mocks.callGatewayLeastPrivilege).not.toHaveBeenCalled();

    await gatewaySend({ message: "hello" }, { agentId: "main" });
    expect(vi.mocked(resolveOutboundSessionRoute).mock.lastCall?.[0]).not.toHaveProperty(
      "requireExactSession",
    );
  });

  describe("alias-based plugin action dispatch", () => {
    useActionHubPluginFixture();
    it("routes an inherited reply through its canonical root", async () => {
      const sessionKey = "agent:main:forum:channel:123:thread:root-42";
      const assertDirectAdapterHandoff = vi.fn();
      vi.mocked(resolveOutboundSessionRoute).mockResolvedValueOnce({
        sessionKey,
        baseSessionKey: "base",
        peer: { id: "123", kind: "channel" },
        chatType: "channel",
        from: "forum:123",
        to: "forum:123",
        threadId: "root-42",
      });
      setTestPlugin(
        createGatewayActionPlugin({
          pluginId: "forum",
          label: "Forum",
          blurb: "Thread routing test plugin.",
          actions: ["send"],
          gatewayActions: [],
          messaging: { targetResolver: { looksLikeId: () => true } },
          threading: {
            resolveAutoThreadId: ({ replyToId }) => (replyToId ? undefined : "root-42"),
            resolveReplyTransport: ({ threadId, replyToId, replyToIsExplicit }) => ({
              replyToId: replyToIsExplicit || threadId == null ? replyToId : String(threadId),
              threadId: threadId ?? null,
            }),
          },
          handleAction: vi.fn(async () => jsonResult({ ok: true })),
        }),
        "forum",
      );
      mocks.executeSendAction.mockResolvedValueOnce({ handledBy: "core", payload: { ok: true } });

      await runMessageAction({
        params: { channel: "forum", target: "forum:123", message: "Reply" },
        agentId: "main",
        assertDirectAdapterHandoff,
        toolContext: {
          currentChannelId: "forum:123",
          currentChannelProvider: "forum",
          currentMessageId: "child-777",
          currentThreadTs: "42",
          replyToMode: "all",
        },
      });

      expect(resolveOutboundSessionRoute).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          replyToId: "root-42",
          threadId: "root-42",
          assertDirectAdapterHandoff,
        }),
      );
      expect(mocks.executeSendAction).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          reply: { replyToId: "root-42", source: "implicit", mode: "all" },
          threadId: "root-42",
          ctx: expect.objectContaining({
            params: expect.objectContaining({
              replyTo: "root-42",
              threadId: "root-42",
              __sessionKey: sessionKey,
              __agentId: "main",
            }),
            transcriptRoute: expect.objectContaining({ sessionKey }),
          }),
        }),
      );
    });
    it.each([
      ["suppressed", { status: "suppressed", reason: "cancelled_by_message_sending_hook" }],
      ["failed with an attempt ID", { ok: false, error: "send failed", messageId: "attempt-id" }],
      ["dry-run", { ok: true, dryRun: true, messageId: "dry-run-id" }],
      [
        "explicit partial delivery",
        {
          ok: false,
          error: "second part failed",
          sentBeforeError: true,
          messageId: "partial-receipt",
        },
      ],
      ["successful delivery", { ok: true, messageId: "sent-1" }],
    ] as const)(
      "leaves Gateway-relayed %s route commits to the Gateway",
      async (_name, receipt) => {
        vi.mocked(resolveOutboundSessionRoute).mockResolvedValueOnce({
          sessionKey: "agent:main:gatewaychat:direct:user-123",
          baseSessionKey: "agent:main:gatewaychat:direct:user-123",
          peer: { kind: "direct", id: "user-123" },
          chatType: "direct",
          from: "gatewaychat:user-123",
          to: "user-123",
        });
        registerGatewayChat(vi.fn());
        mocks.callGatewayLeastPrivilege.mockResolvedValue(receipt);
        const result = await gatewaySend({ message: "omitted" }, { agentId: "main" });
        expect(result.payload).toEqual(receipt);
        expect(ensureOutboundSessionEntry).not.toHaveBeenCalled();
      },
    );
    it.each(["gatewaychat", "gatewaydeliver", "gatewaycanonical"])(
      "preserves data URL bytes and MIME through %s",
      async (channel) => {
        const buffer = "data:application/octet-stream;base64,SGVsbG8=";
        const message = "Caption\nMEDIA: https://example.test/a.png";
        const mediaUrl = "buffer://message-send/attachment";
        const filename = channel === "gatewaychat" ? "gateway.txt" : "delivery.txt";
        if (channel === "gatewaychat") {
          const plugin = registerGatewayChat();
          plugin.actions.describeMessageTool = () => ({
            actions: ["send"],
            mediaSourceParams: { send: ["channelData.gatewaychat.previewImageUrl"] },
          });
          mocks.callGatewayLeastPrivilege.mockResolvedValue({
            ok: true,
            messageId: "gw-send-buffer",
          });
        } else {
          const canonical = channel === "gatewaycanonical";
          setTestPlugin(
            {
              ...createActionPluginBase(
                channel,
                "Gateway Deliver",
                "Gateway delivery-mode send test plugin.",
              ),
              messaging: { targetResolver: { looksLikeId: () => true } },
              actions: canonical
                ? ({
                    describeMessageTool: () => ({ actions: ["send"] }),
                    resolveExecutionMode: ({ args }) => (args?.buffer ? "gateway" : "local"),
                  } satisfies NonNullable<ChannelPlugin["actions"]>)
                : undefined,
              outbound: {
                deliveryMode: canonical ? "direct" : "gateway",
                ...(canonical
                  ? { sendText: async () => ({ channel, messageId: "unexpected-local-send" }) }
                  : {}),
              },
            },
            channel,
          );
          if (canonical) {
            mocks.callGatewayLeastPrivilege.mockResolvedValue({
              channel,
              to: "user-123",
              via: "direct",
              mediaUrl,
              result: { channel, messageId: "gw-send-buffer" },
            });
          } else {
            mocks.executeSendAction.mockResolvedValueOnce({
              handledBy: "core",
              payload: { ok: true },
              sendResult: { channel, to: "user-123", via: "gateway", mediaUrl },
            });
          }
        }
        await sendTo(channel, "user-123", {
          message,
          buffer,
          filename,
          mimeType: "text/plain",
          channelData: { gatewaychat: { previewImageUrl: "https://example.com/preview.png" } },
        });
        const expected = {
          message,
          mediaUrl,
          mediaUrls: [mediaUrl],
          buffer,
          filename,
          contentType: "text/plain",
        };
        if (channel !== "gatewaydeliver") {
          expectRecordFields(
            gatewayMessageParams(),
            { to: "user-123", media: mediaUrl, ...expected },
            "gateway message params",
          );
          expect(mocks.executeSendAction).not.toHaveBeenCalled();
        } else {
          expectRecordFields(
            readMockCallArg(mocks.executeSendAction, "execute send call"),
            expected,
            "execute send call",
          );
        }
      },
    );

    it("stages workspace media once even when a MEDIA directive repeats the sandbox path", async () => {
      const plugin = registerGatewayChat();
      plugin.actions.describeMessageTool = () => ({
        actions: ["send"],
        mediaSourceParams: { send: ["channelData.gatewaychat.previewImageUrl"] },
      });
      mocks.callGatewayLeastPrivilege.mockResolvedValue({
        ok: true,
        messageId: "gw-sandbox-media",
      });
      const workspaceReadFile = vi.fn(async () => Buffer.from("remote chart"));
      mocks.loadWebMedia.mockImplementation(async (mediaUrl, maxBytesOrOptions) => {
        const options =
          typeof maxBytesOrOptions === "object" && maxBytesOrOptions !== null
            ? maxBytesOrOptions
            : undefined;
        const readFile = options?.readFile;
        if (!readFile) {
          throw new Error("expected gateway staging media reader");
        }
        return {
          buffer: await readFile(mediaUrl),
          contentType: "text/plain",
          fileName: "chart.txt",
          kind: "document",
        };
      });

      await gatewaySend(
        {
          message: "Caption\nMEDIA: file:///sandbox/chart.txt",
          forceDocument: true,
          path: "/sandbox/chart.txt",
          filePath: "/sandbox/chart.txt",
          fileUrl: "/sandbox/chart.txt",
          channelData: { gatewaychat: { previewImageUrl: "/sandbox/preview.txt" } },
          attachments: [
            {
              type: "file",
              path: "/sandbox/chart.txt",
              fileUrl: "/sandbox/chart.txt",
              name: "chart.txt",
              mimeType: "text/plain",
            },
          ],
        },
        {
          sandboxRoot: "/host-mirror",
          sandboxContainerWorkdir: "/sandbox",
          workspaceMediaAccess: {
            localRoots: ["/host-mirror", "/sandbox"],
            readFile: workspaceReadFile,
            workspaceDir: "/host-mirror",
          },
        },
      );

      const messageParams = gatewayMessageParams();
      expect(mocks.loadWebMedia).toHaveBeenCalledWith(
        "/host-mirror/chart.txt",
        expect.objectContaining({ optimizeImages: false }),
      );
      const stagedPath = String(messageParams.media);
      expect(stagedPath).not.toBe("/sandbox/chart.txt");
      expect(messageParams.mediaUrl).toBe(stagedPath);
      expect(messageParams.mediaUrls).toEqual([stagedPath]);
      expect(
        normalizeReplyPayloadsForDelivery([
          { text: String(messageParams.message), mediaUrl: stagedPath },
        ]),
      ).toMatchObject([{ text: "Caption", mediaUrls: [stagedPath] }]);
      expect(messageParams.message).toBe("Caption");
      expect(messageParams.attachments).toEqual([
        {
          type: "file",
          path: stagedPath,
          name: "chart.txt",
          mimeType: "text/plain",
        },
      ]);
      expect(messageParams).not.toHaveProperty("path");
      expect(messageParams).not.toHaveProperty("filePath");
      expect(messageParams).not.toHaveProperty("fileUrl");
      await expect(fs.readFile(stagedPath, "utf8")).resolves.toBe("remote chart");
      const preview = readRecordField(
        readRecordField(messageParams, "channelData", "gateway channel data"),
        "gatewaychat",
        "gateway preview data",
      );
      await expect(fs.readFile(String(preview.previewImageUrl), "utf8")).resolves.toBe(
        "remote chart",
      );
      expect(workspaceReadFile).toHaveBeenCalledWith("/host-mirror/preview.txt");
      expect(workspaceReadFile).toHaveBeenCalledWith("/host-mirror/chart.txt");
      expect(workspaceReadFile).toHaveBeenCalledTimes(2);
    });

    it.each([
      ["scalar", "MEDIA: ./chart.txt", { media: "./chart.txt" }],
      ["sandbox-relative", "MEDIA: ./chart.txt", { media: "/sandbox/chart.txt" }],
      ["sandbox-bare", "MEDIA: chart.txt", { media: "/sandbox/chart.txt" }],
      ["single-item array", 'MEDIA: ["/sandbox/chart.txt"]', { media: "/sandbox/chart.txt" }],
      ["attachment", "**MEDIA: ./chart.txt**", { attachments: [{ path: "./chart.txt" }] }],
      ["media list", "__MEDIA: ./chart.txt__", { mediaUrls: ["./chart.txt"] }],
      ["code span", "`MEDIA: /sandbox/chart.txt`", { media: "/sandbox/chart.txt" }],
    ] as const)(
      "removes the exact %s directive before Gateway staging",
      async (_label, marker, source) => {
        registerGatewayChat();
        mocks.callGatewayLeastPrivilege.mockResolvedValue({ ok: true, messageId: "gw-chart" });
        await gatewaySend(
          { message: `Caption\n${marker}`, ...source },
          { sandboxRoot: "/host-mirror", sandboxContainerWorkdir: "/sandbox" },
        );
        expect(gatewayMessageParams()).toMatchObject({
          message: "Caption",
          mediaUrls: ["/host-mirror/chart.txt"],
        });
      },
    );

    it("matches the full workspace-relative subdirectory path", async () => {
      registerGatewayChat();
      mocks.callGatewayLeastPrivilege.mockResolvedValue({ ok: true, messageId: "gw-subdir" });
      await gatewaySend(
        { message: "Caption\nMEDIA: reports/chart.txt", media: "/sandbox/reports/chart.txt" },
        { sandboxRoot: "/host-mirror", sandboxContainerWorkdir: "/sandbox" },
      );
      expect(gatewayMessageParams()).toMatchObject({
        message: "Caption",
        mediaUrls: ["/host-mirror/reports/chart.txt"],
      });
    });

    const pair = ["chart.txt", "report.pdf"] as const;
    it.each([
      ['MEDIA: ["/sandbox/chart.txt", "/sandbox/report.pdf"]', pair],
      ['MEDIA: [" /sandbox/chart.txt", "/sandbox/report.pdf"]', pair],
      ['MEDIA: ["/sandbox/chart.txt", "/sandbox/report.pdf "]', pair],
      ['MEDIA: " chart.txt " " report.pdf "', pair],
      ["MEDIA: ' chart.txt', 'report.pdf '", pair],
      ['MEDIA: " chart.txt" `report.pdf `', pair],
      ["MEDIA: /sandbox/chart.txt /sandbox/report.pdf", pair],
      ["MEDIA: /sandbox/chart.txt, /sandbox/report.pdf", pair],
      ["MEDIA: file:///sandbox/chart.txt ./report.pdf", pair],
      ["MEDIA: docs/chart.txt docs/report.pdf", ["docs/chart.txt", "docs/report.pdf"]],
      ["MEDIA: ./~/report.pdf", ["~/report.pdf"]],
      ["MEDIA: /sandbox/~/report.pdf", ["~/report.pdf"]],
      ["MEDIA: /host-mirror/~/report.pdf", ["~/report.pdf"]],
      ["MEDIA: @report.pdf", ["@report.pdf"]],
      ["MEDIA: ./@report.pdf", ["@report.pdf"]],
      ["MEDIA: @@report.pdf", ["@@report.pdf"]],
      ['MEDIA: "chart.txt" "report.pdf"', pair],
      ["MEDIA: 'chart.txt', 'report.pdf'", pair],
      ["**MEDIA: ./chart.txt ./report.pdf**", pair],
      ["`MEDIA: /sandbox/chart.txt /sandbox/report.pdf`", pair],
      ["MEDIA: `/sandbox/chart.txt` `/sandbox/report.pdf`", pair],
      ["MEDIA: `/sandbox/chart.txt /sandbox/report.pdf`", pair],
      ["MEDIA: ` /sandbox/chart.txt /sandbox/report.pdf `", pair],
      ["MEDIA: /sandbox/my chart.txt /sandbox/report.pdf", ["my chart.txt", "report.pdf"]],
      ['MEDIA: "/sandbox/chart,final.txt" /sandbox/report.pdf', ["chart,final.txt", "report.pdf"]],
      ["MEDIA: chart.txt report.pdf", ["chart.txt report.pdf"]],
    ] as const)("removes complete attached references in %s", async (marker, files) => {
      registerGatewayChat();
      mocks.callGatewayLeastPrivilege.mockResolvedValue({ ok: true, messageId: "gw-list" });
      await gatewaySend(
        {
          message: `Caption\n${marker}`,
          mediaUrls: files.map((name) => `/sandbox/${name}`),
        },
        { sandboxRoot: "/host-mirror", sandboxContainerWorkdir: "/sandbox" },
      );
      expect(gatewayMessageParams()).toMatchObject({
        message: "Caption",
        mediaUrls: files.map((name) => `/host-mirror/${name}`),
      });
    });

    it.each([
      "MEDIA: chart.txt report.pdf",
      "MEDIA: /sandbox/chart.txt /sandbox/report.pdf for details",
      "MEDIA: ` /sandbox/chart.txt /sandbox/report.pdf, `",
    ])("keeps %s when a full parsed filename is not attached", async (message) => {
      registerGatewayChat();
      mocks.callGatewayLeastPrivilege.mockResolvedValue({ ok: true, messageId: "gw-list" });
      await gatewaySend(
        { message, mediaUrls: ["/sandbox/chart.txt", "/sandbox/report.pdf"] },
        { sandboxRoot: "/host-mirror", sandboxContainerWorkdir: "/sandbox" },
      );
      expect(gatewayMessageParams().message).toBe(message);
    });

    it.each([
      ["@report.pdf", "MEDIA: @report.pdf", "report.pdf"],
      ["@@report.pdf", "MEDIA: @@report.pdf", "@report.pdf"],
      ["@report.pdf", 'MEDIA: ["report.pdf", "@report.pdf"]', "report.pdf"],
    ])(
      "keeps a distinct literal directive %s / %s after sandbox normalization",
      async (media, marker, normalized) => {
        registerGatewayChat();
        mocks.callGatewayLeastPrivilege.mockResolvedValue({ ok: true, messageId: "gw-reference" });
        await gatewaySend(
          { message: marker, media },
          { sandboxRoot: "/host-mirror", sandboxContainerWorkdir: "/sandbox" },
        );
        expect(gatewayMessageParams()).toMatchObject({
          message: marker,
          mediaUrls: [`/host-mirror/${normalized}`],
        });
      },
    );

    it("keeps an explicitly selected message empty without reviving its unused caption", async () => {
      registerGatewayChat();
      mocks.callGatewayLeastPrivilege.mockResolvedValue({ ok: true, messageId: "gw-empty" });
      await gatewaySend(
        {
          message: "MEDIA: /sandbox/chart.txt",
          media: "/sandbox/chart.txt",
          caption: "Unused caption",
        },
        { sandboxRoot: "/host-mirror", sandboxContainerWorkdir: "/sandbox" },
      );
      expect(gatewayMessageParams()).toMatchObject({
        message: "",
        caption: "",
        mediaUrls: ["/host-mirror/chart.txt"],
      });
    });

    it.each([
      ["./other/chart.txt", "/sandbox/chart.txt"],
      ["./chart.txt", "/sandbox/other/chart.txt"],
      ["chart.txt", "/sandbox/other/chart.txt"],
      ["reports/chart.txt", "/sandbox/other/chart.txt"],
      ["~/report.pdf", "/sandbox/~/report.pdf"],
      ['["./~/report.pdf", "~/report.pdf"]', "/sandbox/~/report.pdf"],
      ["./other/../chart.txt", "/sandbox/chart.txt"],
      ["./other//chart.txt", "/sandbox/other/chart.txt"],
      ["file:./chart.txt", "/sandbox/chart.txt"],
      ["./scheme:chart.txt", "/sandbox/scheme:chart.txt"],
    ])("keeps ambiguous or unmatched %s with %s", async (marker, media) => {
      registerGatewayChat();
      mocks.callGatewayLeastPrivilege.mockResolvedValue({ ok: true, messageId: "gw-alias" });
      using resolve = vi.spyOn(sandboxPaths, "resolveSandboxedMediaSource");
      const message = `Caption\nMEDIA: ${marker}`;
      await gatewaySend(
        { message, mediaUrls: [media] },
        { sandboxRoot: "/host-mirror", sandboxContainerWorkdir: "/sandbox" },
      );
      expect(gatewayMessageParams().message).toBe(message);
      expect(resolve.mock.calls.map(([arg]) => arg.media)).toEqual([media]);
      expect(mocks.loadWebMedia).not.toHaveBeenCalled();
    });

    const photo = "https://example.test/a.png";
    it("does not treat unused scalar aliases or plugin previews as sent attachments", async () => {
      const plugin = registerGatewayChat();
      plugin.actions.describeMessageTool = () => ({
        actions: ["send"],
        mediaSourceParams: { send: ["channelData.gatewaychat.previewImageUrl"] },
      });
      mocks.callGatewayLeastPrivilege.mockResolvedValue({ ok: true, messageId: "gw-preview" });
      const message = "**MEDIA: ./preview.png**";
      await gatewaySend(
        {
          message,
          media: photo,
          image: "./preview.png",
          channelData: { gatewaychat: { previewImageUrl: "./preview.png" } },
          originalMediaUrls: ["./preview.png"],
        },
        { sandboxRoot: "/host-mirror" },
      );
      expect(gatewayMessageParams()).toMatchObject({ message, mediaUrls: [photo] });
    });

    it.each([
      ["text only", "MEDIA: /workspace/other.png", undefined],
      ["wrapped text only", "**MEDIA: ./chart.txt**", undefined],
      ["unmatched", "Caption\nMEDIA: /workspace/other.png", photo],
      ["mixed", `MEDIA: ${photo}\nMEDIA: /workspace/other.png`, photo],
      ["mixed list", `MEDIA: ["${photo}", "./other.png"]`, photo],
      ["padded unmatched member", `MEDIA: [" ${photo}", " ./other.png "]`, photo],
      ["blank member", `MEDIA: [" ${photo}", "   "]`, photo],
      ["padded rejected path", `MEDIA: [" ${photo}", " ../other.png "]`, photo],
      ["padded trailing comma", `MEDIA: [" ${photo}", "${photo} ",]`, photo],
      ["padded missing comma", `MEDIA: [" ${photo}" "${photo} "]`, photo],
      ["padded list with prose", `MEDIA: [" ${photo}", "${photo} "] for details`, photo],
      ["padded singleton", `MEDIA: [" ${photo}"]`, photo],
      ["padded mixed quoting", `MEDIA: " ${photo}" ${photo}`, photo],
      ["padded unmatched backtick list", `MEDIA: \` ${photo} ./other.png \``, photo],
      ["padded unclosed backtick list", `MEDIA: \` ${photo} ${photo}`, photo],
      ["padded backtick list suffix", `MEDIA: \` ${photo} ${photo} \` for details`, photo],
      ["unattached array", `MEDIA: ["${photo}"]`, undefined],
      ["unquoted array", `MEDIA: [${photo}]`, photo],
      ["dangling array comma", `MEDIA: ["${photo}",]`, photo],
      ["mixed paths", `MEDIA: ${photo} ./other.png`, photo],
      ["rejected path", `MEDIA: ${photo} ../other.png`, photo],
      ["extra delimiter", `MEDIA: ${photo},, ${photo}`, photo],
      ["dangling delimiter", `MEDIA: ${photo} ${photo},`, photo],
      ["unclosed quote", `MEDIA: ${photo} "${photo}`, photo],
      ["unclosed code span", `MEDIA: \`${photo} ${photo}`, photo],
      ["trailing punctuation", `MEDIA: ${photo} ${photo})`, photo],
      ["trailing list prose", `MEDIA: ${photo} ${photo} for details`, photo],
      ["rejected list", `MEDIA: ["${photo}", "../other.png"]`, photo],
      ["empty member", `MEDIA: ["${photo}", ""]`, photo],
      ["invalid member", `MEDIA: ["${photo}", "not a file"]`, photo],
      ["trailing prose after list", `MEDIA: ["${photo}", "${photo}"] for details`, photo],
      ["empty list", `MEDIA: ${photo}\nMEDIA: []`, photo],
      ["missing comma", `MEDIA: ["${photo}" "${photo}"]`, photo],
      ["extra comma", `MEDIA: ["${photo}", , "${photo}"]`, photo],
      ["trailing comma", `MEDIA: ["${photo}", "${photo}",]`, photo],
      ["unterminated list", `MEDIA: ["${photo}", "${photo}"`, photo],
      ["fenced list", `\`\`\`text\nMEDIA: ["${photo}", "${photo}"]\n\`\`\``, photo],
      ["wrapped mixed", `**MEDIA: ${photo}**\n_MEDIA: ./other.png_`, photo],
      ["empty", `**MEDIA: ${photo}**\nMEDIA:`, photo],
      ["wrapped malformed", `**MEDIA: ${photo}**\n**MEDIA: file://**`, photo],
      ["partial wrapper", `**MEDIA: ${photo}*`, photo],
      ["wrapped trailing prose", `**MEDIA: ${photo} for details**`, photo],
      ["wrapped unterminated quote", `**MEDIA: "${photo}**`, photo],
      ["wrapped fenced", `\`\`\`text\n**MEDIA: ${photo}**\n\`\`\``, photo],
      ["rejected", `MEDIA: ${photo}\nMEDIA: ../other.png`, photo],
      ["malformed", `MEDIA: ${photo}\nMEDIA: file://`, photo],
      ["unterminated quote", `MEDIA: "${photo}`, photo],
      ["fenced", `Example:\n\`\`\`text\nMEDIA: ${photo}\n\`\`\``, photo],
      ["prose", `See MEDIA: ${photo} for details`, photo],
      ["trailing prose", `MEDIA: ${photo} for details`, photo],
    ] as const)(
      "keeps %s MEDIA text out of sandbox resolution and staging",
      async (_label, message, media) => {
        registerGatewayChat();
        mocks.callGatewayLeastPrivilege.mockResolvedValue({ ok: true, messageId: "gw-media" });
        using resolve = vi.spyOn(sandboxPaths, "resolveSandboxedMediaSource");
        const readFile = vi.fn(async () => Buffer.from("unexpected read"));
        await gatewaySend(
          { message, mediaUrls: media ? [media] : undefined },
          {
            sandboxRoot: "/host-mirror",
            workspaceMediaAccess: { localRoots: ["/host-mirror"], readFile },
          },
        );
        const params = gatewayMessageParams();
        expect(params.message).toBe(message);
        expect(params.media).toBe(media);
        expect(params.mediaUrls).toEqual(media ? [media] : undefined);
        expect(params.attachments).toBeUndefined();
        expect(resolve.mock.calls.map(([arg]) => arg.media)).toEqual(media ? [media] : []);
        expect(readFile).not.toHaveBeenCalled();
        expect(mocks.loadWebMedia).not.toHaveBeenCalled();
      },
    );

    it.each([
      ["caption", "", "off", undefined],
      ["caption", "\n[[reply_to:explicit-42]]", "off", "explicit-42"],
      ["text", "", "all", "current-42"],
      ["caption", "\n[[reply_to_current]]", "all", "current-42"],
    ] as const)(
      "clears redundant %s with suffix %j and reply mode %s",
      async (key, suffix, replyToMode, replyTo) => {
        registerGatewayChat();
        mocks.callGatewayLeastPrivilege.mockResolvedValue({ ok: true, messageId: "gw-caption" });
        await gatewaySend(
          { [key]: `MEDIA: file:///workspace/a%20b.png${suffix}`, media: "/workspace/a b.png" },
          {
            toolContext: {
              currentChannelProvider: "gatewaychat",
              currentChannelId: "user-123",
              currentMessageId: "current-42",
              replyToMode,
            },
          },
        );
        const params = gatewayMessageParams();
        expect(params).toMatchObject({
          message: "",
          [key]: "",
          mediaUrls: ["/workspace/a b.png"],
        });
        expect(params.replyTo).toBe(replyTo);
      },
    );

    it("does not activate a different caption by removing the entire message", async () => {
      registerGatewayChat();
      mocks.callGatewayLeastPrivilege.mockResolvedValue({ ok: true, messageId: "gw-caption" });
      const message = `MEDIA: ${photo}`;
      const caption = "MEDIA: /workspace/other.png";
      await gatewaySend({ message, caption, media: photo });
      expect(gatewayMessageParams()).toMatchObject({
        message: "",
        caption: "",
        mediaUrls: [photo],
      });
    });

    it("keeps the selected reply when clearing conflicting text fallbacks", async () => {
      registerGatewayChat();
      mocks.callGatewayLeastPrivilege.mockResolvedValue({ ok: true, messageId: "gw-reply" });
      await gatewaySend({
        message: `MEDIA: ${photo}\n[[reply_to:original-42]]`,
        media: photo,
        text: "Unused text",
        caption: "Unused caption",
        silent: true,
      });
      expect(gatewayMessageParams()).toMatchObject({
        message: "",
        text: "",
        caption: "",
        replyTo: "original-42",
        silent: true,
      });
    });

    it("reads host media under the turn's access before gateway dispatch", async () => {
      registerGatewayChat();
      mocks.callGatewayLeastPrivilege.mockResolvedValue({ ok: true, messageId: "gw-host-media" });
      mocks.loadWebMedia.mockImplementationOnce(async (_mediaUrl, options) => {
        expect(options).toMatchObject({ localRoots: ["/managed-media"] });
        throw Object.assign(new Error("Local media path is not under an allowed directory"), {
          code: "path-not-allowed",
        });
      });

      await expect(
        gatewaySend(
          { media: "/workspace/plans.txt" },
          {
            mediaAccess: { localRoots: ["/managed-media"] },
            requesterOrigin: {
              sessionKey: "agent:main:main",
              messageProvider: "gatewaychat",
              chatType: "group",
              groupId: "ops",
            },
          },
        ),
      ).rejects.toThrow("not under an allowed directory");
      expect(mocks.callGatewayLeastPrivilege).not.toHaveBeenCalled();
    });

    it("leaves operator media for the Gateway to read", async () => {
      registerGatewayChat();
      mocks.callGatewayLeastPrivilege.mockResolvedValue({ ok: true, messageId: "gw-operator" });

      await gatewaySend({ media: "/workspace/plans.txt" });

      expect(gatewayMessageParams().media).toBe("/workspace/plans.txt");
      expect(mocks.loadWebMedia).not.toHaveBeenCalled();
    });

    it("applies TTS before gateway-executed plugin sends", async () => {
      registerGatewayChat(vi.fn(async () => jsonResult({ ok: true, local: true })));
      mocks.callGatewayLeastPrivilege.mockResolvedValue({
        ok: true,
        messageId: "gw-send-tts",
      });
      mocks.maybeApplyTtsToPayload.mockResolvedValueOnce({
        mediaUrl: "file:///tmp/openclaw-voice.ogg",
        audioAsVoice: true,
        spokenText: "hello there",
      });

      await gatewaySend(
        { message: "[[tts:text]]hello there[[/tts:text]]" },
        {
          cfg: {
            ...createEnabledMessageActionConfig("gatewaychat"),
            tts: { auto: "tagged" },
          } as OpenClawConfig,
        },
      );

      expectRecordFields(
        gatewayMessageParams(),
        {
          message: "",
          media: "file:///tmp/openclaw-voice.ogg",
          mediaUrl: "file:///tmp/openclaw-voice.ogg",
          asVoice: true,
          audioAsVoice: true,
          spokenText: "hello there",
        },
        "gateway message params",
      );
      expect(mocks.executeSendAction).not.toHaveBeenCalled();
    });
  });
  describe("presentation send routing", () => {
    const chart = (title: string, categories: string[], name: string, values: number[]) => ({
      blocks: [{ type: "chart", chartType: "line", title, categories, series: [{ name, values }] }],
    });
    const handleAction = vi.fn(async ({ params }: { params: Record<string, unknown> }) =>
      jsonResult({
        ok: true,
        presentation: params.presentation ?? null,
        message: params.message ?? null,
      }),
    );

    const cardPlugin: ChannelPlugin = {
      ...createActionPluginBase("cardchat", "Card Chat", "Card-only send test plugin."),
      actions: {
        describeMessageTool: () => ({ actions: ["send"], capabilities: ["presentation"] }),
        supportsAction: ({ action }) => action === "send",
        resolveExecutionMode: ({ action }) => (action === "send" ? "gateway" : "local"),
        handleAction,
      },
    };

    function registerLocalCardPlugin() {
      setTestPlugin(
        {
          ...cardPlugin,
          actions: { ...cardPlugin.actions, resolveExecutionMode: () => "local" },
          outbound: {
            deliveryMode: "direct",
            sendText: async () => ({ channel: "cardchat", messageId: "msg-test" }),
          },
        },
        "cardchat",
      );
    }

    beforeEach(() => {
      setTestPlugin(cardPlugin, "cardchat");
      handleAction.mockClear();
    });

    afterEach(() => {
      setActivePluginRegistry(createTestRegistry([]));
      vi.clearAllMocks();
    });

    it("keeps presentation-only sends on action-only gateway plugins", async () => {
      const presentation = {
        blocks: [{ type: "text", text: "Presentation-only payload" }],
      };
      mocks.callGatewayLeastPrivilege.mockResolvedValueOnce({ ok: true, messageId: "card-1" });

      const result = await cardSend({ presentation });

      expect(result).toMatchObject({ kind: "send", handledBy: "plugin" });
      expect(handleAction).not.toHaveBeenCalled();
      expect(mocks.executeSendAction).not.toHaveBeenCalled();
      const gatewayActionParams = gatewayMessageParams();
      expect(gatewayActionParams).not.toHaveProperty("message");
      expectRecordFields(gatewayActionParams, { presentation }, "gateway action params");
    });

    it("omits a blank shared-schema location from gateway-routed sends", async () => {
      const cfg = {
        ...createEnabledMessageActionConfig("cardchat"),
        messages: { responsePrefix: "[Nexus]" },
      } as OpenClawConfig;
      mocks.callGatewayLeastPrivilege.mockResolvedValueOnce({
        ok: true,
        messageId: "card-location",
      });

      const result = await cardSend({ message: "hello", location: "" }, { cfg });

      expect(result).toMatchObject({ kind: "send", handledBy: "plugin" });
      expect(handleAction).not.toHaveBeenCalled();
      const gatewayActionParams = gatewayMessageParams();
      expect(gatewayActionParams).not.toHaveProperty("location");
    });

    it("routes local chart presentations through core delivery", async () => {
      const sourceSessionKey = "agent:main:cardchat:direct:restricted-creator";
      const presentation = chart("Deployments", ["Mon", "Tue"], "Production", [2, 3]);
      mocks.executeSendAction.mockResolvedValueOnce({
        handledBy: "core",
        payload: { ok: true },
      });
      vi.mocked(resolveOutboundSessionRoute).mockResolvedValueOnce({
        sessionKey: "agent:main:cardchat:channel:test-card",
        baseSessionKey: "agent:main:cardchat:channel:test-card",
        peer: { kind: "channel", id: "test-card" },
        chatType: "channel",
        from: "cardchat:channel:test-card",
        to: "channel:test-card",
      });
      registerLocalCardPlugin();

      const result = await cardSend(
        { message: "Deployment trend", presentation },
        {
          agentId: "main",
          sessionKey: sourceSessionKey,
        },
      );

      expect(result).toMatchObject({ kind: "send", handledBy: "core" });
      expect(handleAction).not.toHaveBeenCalled();
      expect(mocks.callGatewayLeastPrivilege).not.toHaveBeenCalled();
      const executeCall = readMockCallArg(mocks.executeSendAction, "execute send call");
      expectRecordFields(executeCall, { message: "Deployment trend" }, "execute send call");
      const executeContext = readRecordField(executeCall, "ctx", "execute send context");
      expectRecordFields(executeContext, { conversationType: "channel" }, "execute send context");
      expectRecordFields(
        readRecordField(executeCall, "payload", "execute send payload"),
        { text: "Deployment trend", presentation },
        "execute send payload",
      );
      expect(ensureOutboundSessionEntry).toHaveBeenCalledWith(
        expect.objectContaining({ sourceSessionKey }),
      );
    });

    it.each([
      ["model-authored message-tool sends", "message-tool" as const, "caller"],
      ["operator CLI and gateway sends", undefined, undefined],
    ])("marks the delivery retry owner for %s", async (_label, actionOrigin, expected) => {
      const presentation = chart("Trend", ["Mon"], "Prod", [1]);
      mocks.executeSendAction.mockResolvedValueOnce({ handledBy: "core", payload: { ok: true } });
      registerLocalCardPlugin();

      await cardSend(
        { message: "Deployment trend", presentation },
        {
          ...(actionOrigin ? { actionOrigin } : {}),
          agentId: "main",
        },
      );

      const executeCall = readMockCallArg(mocks.executeSendAction, "execute send call");
      const executeContext = readRecordField(executeCall, "ctx", "execute send context");
      expect(executeContext.deliveryRetryOwner).toBe(expected);
    });

    it("keeps non-presentation sends on plugin-owned handling", async () => {
      const cardJson = JSON.stringify({
        body: {
          elements: [{ tag: "markdown", content: "Card body" }],
        },
      });
      const result = await runMessageAction({
        cfg: {
          channels: { cardchat: { enabled: true, responsePrefix: "[Nexus]" } },
        } as OpenClawConfig,
        params: {
          channel: "cardchat",
          target: "channel:test-card",
          message: cardJson,
        },
      });

      expect(result).toMatchObject({
        kind: "send",
        handledBy: "plugin",
        payload: { ok: true },
      });
      const pluginParams = readRecordField(readFirstPluginCall(handleAction), "params", "params");
      expect(pluginParams.message).toBe(`[Nexus] ${cardJson}`);
    });
  });
});
