import { expect, it } from "vitest";
import { buildChatItems } from "./chat-thread-build.ts";
import { createProps } from "./chat-thread.test-support.ts";
import { imageTitle } from "./components/chat-image-presentation.ts";
import { projectMessageMedia } from "./components/chat-message-media-projection.ts";
import {
  transcriptAttachmentMatches,
  transcriptImageName,
} from "./components/chat-transcript-attachments.ts";

const UUID = "43007e90-2ade-43f2-a781-42b843e9eca3";
const userMedia = (media: unknown[]) => ({ role: "user", content: "", __openclaw: { media } });

it("renders safe media-only history and filters empty or metadata-only user rows", () => {
  const safeRef = "media://inbound/safe-history-image.png";
  const items = buildChatItems(
    createProps({
      paneId: "media-history",
      sessionKey: "main",
      messages: [
        userMedia([{}, { url: safeRef, kind: "image" }]),
        userMedia([{ contentType: "image/png", fileName: "metadata-only-local.png" }]),
        { role: "user", content: "" },
      ],
    }),
  );
  expect(items).toHaveLength(1);
  expect(JSON.stringify(items)).toContain(safeRef);
  expect(JSON.stringify(items)).not.toContain("metadata-only-local.png");
  const { images } = projectMessageMedia(
    {
      role: "user",
      __openclaw: {
        media: [
          { url: safeRef, contentType: "image/png" },
          { url: "media://inbound/chart.png", contentType: "image/png", fileName: "chart.png" },
        ],
        mediaImageLayout: {
          slots: [{ kind: "inline", factIndex: 1 }],
          suppressedFactIndexes: [0],
        },
      },
    },
    [{ type: "image", inlineSlot: true, sources: [{ artifactId: "photo" }] }],
  );
  expect(images).toMatchObject([{ url: safeRef }, { artifactId: "photo" }]);
  expect(transcriptImageName(images[1]!)).toBe("chart.png");
});

it("carries paste origin and the persisted filename into the attachment card", () => {
  const { attachments } = projectMessageMedia(
    userMedia([
      {
        path: `media://inbound/pasted-text-123---${UUID}.txt`,
        fileName: "pasted-text-123.txt",
        contentType: "text/plain",
        origin: "paste",
      },
    ]),
    [],
  );
  expect(attachments[0]).toMatchObject({
    type: "attachment",
    attachment: { label: "pasted-text-123.txt", mimeType: "text/plain", origin: "paste" },
  });
});

it("keeps a persisted attachment when its kind is not a string", () => {
  const { images, attachments } = projectMessageMedia(
    userMedia([{ path: "media://inbound/unknown.dat", kind: 123 }]),
    [],
  );
  expect({ images, attachments }).toEqual({
    images: [],
    attachments: [
      {
        type: "attachment",
        attachment: {
          url: "media://inbound/unknown.dat",
          kind: "document",
          label: "unknown.dat",
        },
      },
    ],
  });
});

it.each([
  {
    path: `media://inbound/%E9%9B%AA---a1b2c3d4-e5f6-7890-abcd-ef1234567890.backup---${UUID}.pdf`,
    label: "雪---a1b2c3d4-e5f6-7890-abcd-ef1234567890.backup.pdf",
  },
  { path: "https://example.com/files/report---old.pdf", label: "report---old.pdf" },
])("preserves the original filename for $path", ({ label, ...media }) => {
  const { attachments } = projectMessageMedia(
    userMedia([{ ...media, contentType: "application/pdf" }]),
    [],
  );
  expect(attachments[0]?.attachment).toMatchObject({
    url: media.path,
    label,
    mimeType: "application/pdf",
  });
});

it.each([
  ["https://example.invalid/charts/latency-p95.png?token=synthetic", "latency-p95.png"],
  ["/Users/synthetic/project/docs/mobile.png", "mobile.png"],
  ["/media/inbound/photo.png?preview=.jpg", "photo.png"],
  ["/media/outbound/chart.png?ticket=synthetic#view", "chart.png"],
  ["/media/outbound/Q3%20revenue%20chart.png?ticket=synthetic", "Q3 revenue chart.png"],
  ["/media/outbound/?ticket=synthetic", undefined],
  ["/home/synthetic/project/media/chart#final.png", "chart#final.png"],
  ["/home/synthetic/project/media/Q3%20chart.png", "Q3%20chart.png"],
  ["/__openclaw__/media/photo.png?mediaTicket=signed#preview", "photo.png"],
  ["/control/__openclaw__/media/photo.png?mediaTicket=signed", "photo.png"],
  ["/__openclaw__/assistant-media?source=chart.png", undefined],
  ["/control/__openclaw__/assistant-media?source=chart.png&filename=chart.png", undefined],
  ["https://cdn.example.invalid", undefined],
  ["data:image/png;base64,AA==", undefined],
  ["/api/chat/media/outgoing/main/attachment-1/full", undefined],
  [`/tmp/media/${UUID}.png`, undefined],
  [`media://inbound/file_1---${UUID}.jpg`, "file_1.jpg"],
  [`media://inbound/${UUID}.jpg`, undefined],
])("names an image from its source %s only when the basename is readable", (url, name) => {
  expect(transcriptImageName({ url })).toBe(name);
  expect(transcriptImageName({ artifactId: "photo", inboundOriginal: url })).toBe(name);
});

it("labels rows by filename but keeps the description and download title searchable", () => {
  const entry = (image: { url: string; alt?: string; fileName?: string }) => ({
    kind: "image" as const,
    key: image.url,
    label: transcriptImageName(image) ?? imageTitle(image),
    image,
    options: {},
    onOpenSidebar: () => {},
  });
  const described = entry({
    url: "/api/chat/media/outgoing/main/attachment-1/full",
    alt: "Quarterly revenue",
    fileName: "chart.png",
  });
  expect(described.label).toBe("chart.png");
  expect(imageTitle(described.image)).toBe("Quarterly revenue");
  expect(transcriptAttachmentMatches(described, "revenue")).toBe(true);
  expect(transcriptAttachmentMatches(described, "chart")).toBe(true);

  const linked = entry({ url: "https://example.invalid/charts/latency-p95.png" });
  expect(linked.label).toBe("latency-p95.png");
  expect(imageTitle(linked.image)).toBe("Image");
  expect(transcriptAttachmentMatches(linked, "image")).toBe(true);
  expect(transcriptAttachmentMatches(linked, "p95")).toBe(true);
  expect(transcriptAttachmentMatches(linked, "revenue")).toBe(false);
});
