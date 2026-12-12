import { expect, it } from "vitest";
import { buildChatItems } from "./chat-thread-build.ts";
import { createProps } from "./chat-thread.test-support.ts";
import { imageName } from "./components/chat-image-presentation.ts";
import { projectMessageMedia } from "./components/chat-message-media-projection.ts";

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
  ["https://cdn.example.invalid", undefined],
  ["data:image/png;base64,AA==", undefined],
  ["/api/chat/media/outgoing/main/attachment-1/full", undefined],
  [`/tmp/media/${UUID}.png`, undefined],
])("names an image from its source %s only when the basename is readable", (url, name) => {
  expect(imageName({ url })).toBe(name);
});
