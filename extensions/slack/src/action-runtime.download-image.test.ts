import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { getImageMetadata } from "openclaw/plugin-sdk/media-runtime";
import { createSolidPngBuffer } from "openclaw/plugin-sdk/test-fixtures";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { slackActionRuntime } from "./action-runtime.js";
import { createSlackActions } from "./channel-actions.js";
import { SlackFileDownloadCapError } from "./limits.js";

const handleAction = createSlackActions("slack").handleAction;
if (!handleAction) {
  throw new Error("Slack channel action handler is missing");
}

describe("Slack downloaded image results", () => {
  let directory: string;
  let imagePath: string;

  beforeAll(async () => {
    directory = await mkdtemp(path.join(tmpdir(), "slack-image-result-"));
    imagePath = path.join(directory, "wide.png");
    await writeFile(imagePath, createSolidPngBuffer(2600, 1300, { r: 40, g: 80, b: 120 }));
  });
  afterEach(() => vi.restoreAllMocks());
  afterAll(async () => {
    await rm(directory, { recursive: true, force: true });
  });

  it("honors the configured image dimension limit in the downloaded result", async () => {
    const cfg: OpenClawConfig = {
      agents: { defaults: { imageMaxDimensionPx: 600 } },
      channels: { slack: { botToken: "test-token", channels: { C123: { enabled: true } } } },
    };
    vi.spyOn(slackActionRuntime, "resolveSlackConversationInfo").mockResolvedValue({
      type: "channel",
    });
    vi.spyOn(slackActionRuntime, "downloadSlackFile").mockResolvedValue({
      path: imagePath,
      contentType: "image/png",
      placeholder: "synthetic Slack image",
    });

    const result = await handleAction({
      action: "download-file",
      channel: "slack",
      accountId: "default",
      cfg,
      params: { fileId: "F123", channelId: "C123" },
    });
    const image = result.content.find((block) => block.type === "image");
    if (!image || image.type !== "image") {
      throw new Error("Slack download did not return an image");
    }
    const bytes = Buffer.from(image.data, "base64");
    expect(await getImageMetadata(bytes)).toEqual({ width: 600, height: 300 });
    expect(bytes.byteLength).toBeLessThanOrEqual(5 * 1024 * 1024);
    expect(result.details).toMatchObject({
      fileId: "F123",
      path: imagePath,
      media: { outbound: false },
    });
  }, 20_000);

  it("returns ok:false with the size-cap error when downloadSlackFile rejects an oversized file", async () => {
    const cfg: OpenClawConfig = {
      channels: {
        slack: {
          mediaMaxMb: 40,
          accounts: {
            work: {
              botToken: "test-token",
              mediaMaxMb: 20,
              channels: { C123: { enabled: true } },
            },
          },
        },
      },
    };
    vi.spyOn(slackActionRuntime, "resolveSlackConversationInfo").mockResolvedValue({
      type: "channel",
    });
    vi.spyOn(slackActionRuntime, "downloadSlackFile").mockRejectedValue(
      new SlackFileDownloadCapError(
        "Slack file F99 is 30.0 MB, above the 20.0 MB download cap for this Slack account (raise channels.slack.accounts.work.mediaMaxMb to allow it).",
      ),
    );

    const result = await handleAction({
      action: "download-file",
      channel: "slack",
      accountId: "work",
      cfg,
      params: { fileId: "F99", channelId: "C123" },
    });
    expect(result.details).toMatchObject({
      ok: false,
      error: expect.stringMatching(
        /30\.0 MB.*20\.0 MB.*channels\.slack\.accounts\.work\.mediaMaxMb/,
      ),
    });
  });
});
