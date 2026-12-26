/* @vitest-environment jsdom */

import { describe, expect, it, onTestFinished, vi } from "vitest";
import {
  getChatAttachmentDataUrl,
  getChatAttachmentPreviewUrl,
  recordAttachmentImageSize,
  registerChatAttachmentPayload,
  releaseChatAttachmentPayloads,
} from "./attachment-payload-store.ts";
import { buildLocalUserMessage } from "./user-message-content.ts";

function buildAttachmentContent(
  attachments: Parameters<typeof buildLocalUserMessage>[0]["attachments"],
) {
  return buildLocalUserMessage({ attachments, createdAt: 1, text: "" })?.content;
}

describe("buildUserChatMessageContentBlocks", () => {
  it.each(["pasted", "restored"])("sends the decoded size of a %s image", (origin) => {
    vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:portrait");
    vi.spyOn(URL, "revokeObjectURL").mockReturnValue(undefined);
    onTestFinished(() => {
      vi.restoreAllMocks();
    });
    const dataUrl = "data:image/png;base64,QQ==";
    const metadata = { id: `${origin}-portrait`, mimeType: "image/png", fileName: "scene.png" };
    const register = () =>
      registerChatAttachmentPayload({ attachment: metadata, dataUrl, file: new File([], "") });
    const attachment = origin === "pasted" ? register() : { ...metadata, dataUrl };
    const preview = (src: string) => {
      const image = document.createElement("img");
      image.src = src;
      Object.defineProperties(image, {
        naturalWidth: { value: 720 },
        naturalHeight: { value: 1280 },
      });
      return image;
    };
    try {
      const url = getChatAttachmentPreviewUrl(attachment);
      recordAttachmentImageSize(attachment, preview("blob:another-image"));
      expect(buildAttachmentContent([attachment])?.[0]).not.toHaveProperty("width");
      recordAttachmentImageSize(attachment, preview(url!));
      expect(buildAttachmentContent([attachment])?.[0]).toMatchObject({
        type: "image",
        width: 720,
        height: 1280,
      });
      register();
      expect(buildAttachmentContent([attachment])?.[0]).not.toHaveProperty("width");
    } finally {
      releaseChatAttachmentPayloads([attachment]);
    }
  });

  it("keeps staged video attachments typed as video content", () => {
    expect(
      buildAttachmentContent([
        {
          id: "video-1",
          mimeType: "video/mp4",
          fileName: "demo.mp4",
          previewUrl: "blob:demo-video",
        },
      ]),
    ).toEqual([
      {
        type: "attachment",
        attachment: {
          url: "blob:demo-video",
          kind: "video",
          label: "demo.mp4",
          mimeType: "video/mp4",
        },
      },
    ]);
  });

  it.each([
    ["clip.avi", ""],
    ["clip.mkv", "application/octet-stream"],
  ])("falls back to the %s extension when MIME is %s", (fileName, mimeType) => {
    const [block] =
      buildAttachmentContent([
        {
          id: `video-${fileName}-${mimeType}`,
          mimeType,
          fileName,
          previewUrl: `blob:${fileName}`,
        },
      ]) ?? [];

    expect(block?.attachment?.kind).toBe("video");
  });
});

it.each(["paste", "file", undefined] as const)(
  "preserves recorded and legacy origins in optimistic attachments: %s",
  (origin) => {
    const attachments = [
      {
        id: `origin-attachment-${origin}`,
        mimeType: "text/plain",
        fileName: "pasted-text-123.txt",
        dataUrl: "data:text/plain;base64,bm90ZXM=",
        ...(origin ? { origin } : {}),
      },
    ];
    try {
      const content = buildAttachmentContent(attachments);
      expect(content).toEqual([
        {
          type: "attachment",
          attachment: {
            url: expect.any(String),
            kind: "document",
            label: "pasted-text-123.txt",
            mimeType: "text/plain",
            ...(origin ? { origin } : {}),
          },
        },
      ]);
      expect(content?.[0]?.attachment?.url).toBe(getChatAttachmentPreviewUrl(attachments[0]!));
      expect(getChatAttachmentDataUrl(attachments[0]!)).toBe("data:text/plain;base64,bm90ZXM=");
    } finally {
      releaseChatAttachmentPayloads(attachments);
    }
  },
);
