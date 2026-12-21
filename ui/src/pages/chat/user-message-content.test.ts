/* @vitest-environment jsdom */

import { describe, expect, it } from "vitest";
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
  it("uses the decoded paste size only for the matching image", () => {
    const attachment = { id: "pasted-portrait", mimeType: "image/png", fileName: "scene.png" };
    const register = (dataUrl: string) =>
      registerChatAttachmentPayload({
        attachment,
        dataUrl,
        file: new File([], attachment.fileName),
      });
    const image = document.createElement("img");
    image.src = "data:image/png;base64,QQ==";
    Object.defineProperties(image, {
      naturalWidth: { value: 720 },
      naturalHeight: { value: 1280 },
    });
    try {
      register(image.src);
      recordAttachmentImageSize(attachment, image);
      expect(buildAttachmentContent([attachment])?.[0]).toMatchObject({
        type: "image",
        width: 720,
        height: 1280,
      });
      register("data:image/png;base64,Qg==");
      recordAttachmentImageSize(attachment, image);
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
