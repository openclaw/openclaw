import { expect, it } from "vitest";
import {
  selectAttachmentViewer,
  selectRegisteredFileRenderer,
} from "./chat-file-preview-provider.ts";

it("ranks compound plugin matches and reserves PDF for the host", () => {
  const xml = { mimeType: "application/xml", filename: "Score.MUSIC.XML" };
  const generic = { value: { extensions: [".xml", ".pdf"] } };
  const score = { value: { extensions: [".music.xml"] } };
  expect(selectRegisteredFileRenderer(xml, [generic, score])).toBe(score);
  expect(selectRegisteredFileRenderer(xml, [score, { ...score }])).toBe(score);
  expect(
    selectRegisteredFileRenderer({ ...xml, filename: "score.pdf" }, [generic]),
  ).toBeUndefined();
  expect(
    selectRegisteredFileRenderer({ ...xml, filename: "score.txt" }, [generic]),
  ).toBeUndefined();
});

it("keeps native source eligibility and fallback order", () => {
  const pdf = {
    mimeType: "application/pdf",
    filename: "score.pdf",
    kind: "document",
    local: true,
    hasDocumentSource: true,
    hasMediaSource: true,
    hasPassivePreview: true,
    showImageOrState: false,
  } as const;
  expect(selectAttachmentViewer(pdf)).toBe("pdf");
  expect(selectAttachmentViewer({ ...pdf, local: false })).toBe("passive");
  expect(selectAttachmentViewer({ ...pdf, kind: "video", mimeType: "video/mp4" })).toBe("video");
  expect(
    selectAttachmentViewer({
      ...pdf,
      kind: "audio",
      mimeType: "audio/mpeg",
      hasPassivePreview: false,
    }),
  ).toBe("audio");
});
