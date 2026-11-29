import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { feishuPlugin } from "../channel-plugin-api.js";
import { FEISHU_PROPAGATE_MEDIA_UPLOAD_FAILURE_MARKER } from "./outbound.js";

const renderPresentation = vi.hoisted(() => vi.fn());
const sendPayload = vi.hoisted(() => vi.fn());

vi.mock("./channel.runtime.js", () => ({
  feishuChannelRuntime: { feishuOutbound: { renderPresentation, sendPayload } },
}));

afterAll(() => {
  vi.doUnmock("./channel.runtime.js");
  vi.resetModules();
});

describe("Feishu public outbound presentation hooks", () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  const presentation = { title: "Status", blocks: [{ type: "text" as const, text: "Ready" }] };
  const payload = { presentation };
  const ctx = {
    cfg: {},
    to: "chat:oc_group",
    accountId: "work",
    threadId: "om_parent",
    text: "",
    payload,
  };

  it("renders and sends native payloads through the advertised plugin capability", async () => {
    const rendered = { channelData: { feishu: { card: { schema: "2.0" } } } };
    const receipt = { channel: "feishu", messageId: "om_card" };
    renderPresentation.mockResolvedValueOnce(rendered);
    sendPayload.mockResolvedValueOnce(receipt);

    expect(feishuPlugin.outbound?.presentationCapabilities?.supported).toBe(true);
    const renderContext = { ctx, payload, presentation };
    const result = await feishuPlugin.outbound?.renderPresentation?.(renderContext);
    expect(renderPresentation).toHaveBeenCalledExactlyOnceWith(renderContext);
    expect(result).toBe(rendered);

    const sendContext = { ...ctx, payload: rendered };
    await expect(feishuPlugin.outbound?.sendPayload?.(sendContext)).resolves.toBe(receipt);
    expect(sendPayload).toHaveBeenCalledExactlyOnceWith(sendContext);
  });

  it("prepares action attachments for core settlement without losing upload failures", async () => {
    const prepared = await feishuPlugin.actions?.prepareSendPayload?.({
      ctx: {
        channel: "feishu",
        action: "send",
        cfg: {},
        params: { filePath: "/tmp/report.pdf", message: "Report" },
      },
      to: "chat:oc_group",
      payload: { text: "Report" },
    });
    expect(prepared).toMatchObject({
      text: "Report",
      mediaUrl: "/tmp/report.pdf",
      mediaUrls: ["/tmp/report.pdf"],
      channelData: { feishu: { [FEISHU_PROPAGATE_MEDIA_UPLOAD_FAILURE_MARKER]: true } },
    });
  });
});
