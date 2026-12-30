// @vitest-environment node
import { expect, it } from "vitest";
import { normalizeMessage } from "./message-normalizer.ts";

it.each([
  ["art/cover other/detail.png", ["art/cover", "other/detail.png"]],
  ["reports/Sample Folder/Sample Report.pdf", ["reports/Sample", "Folder/Sample"]],
] as const)("keeps original attachments in saved text-only replies: %s", (line, urls) => {
  const result = normalizeMessage({ role: "assistant", content: "Ready\nMEDIA:" + line });
  const attachments = result.content.filter((item) => item.type === "attachment");
  expect(attachments.map((item) => item.attachment.url)).toEqual(urls);
});

it.each(["paste", "file", undefined, "unknown"])(
  "retains only recorded attachment origins for history: %s",
  (origin) => {
    const attachment = {
      url: "/media/pasted-text-123.txt",
      kind: "document",
      label: "pasted-text-123.txt",
      mimeType: "text/plain",
    };
    const result = normalizeMessage({
      role: "user",
      content: [{ type: "attachment", attachment: { ...attachment, origin } }],
    });
    expect(result.content).toEqual([
      {
        type: "attachment",
        attachment: {
          ...attachment,
          ...(origin === "paste" || origin === "file" ? { origin } : {}),
        },
      },
    ]);
  },
);
