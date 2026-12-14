import { expect, it } from "vitest";
import {
  selectFilePreviewProvider,
  selectRegisteredFileRenderer,
} from "./chat-file-preview-provider.ts";

it("prefers the native reader, then an extension, then the download fallback", () => {
  const example = {
    id: "example",
    matches: ({ filename }: { filename: string }) => /\.(pdf|docx)$/.test(filename),
  };
  const mimeType = "application/octet-stream";
  expect(selectFilePreviewProvider({ mimeType, filename: "sample.pdf" }, [example])?.id).toBe(
    "pdf",
  );
  const word = { mimeType, filename: "sample.docx" };
  expect(selectFilePreviewProvider(word, [example])).toBe(example);
  expect(selectFilePreviewProvider(word)).toBeUndefined();
  expect(selectFilePreviewProvider({ mimeType: "text/plain", filename: "sample.txt" })?.id).toBe(
    "text",
  );
});

it("prefers a format renderer to generic text without taking over PDF", () => {
  const xml = { mimeType: "application/xml", filename: "Score.MUSIC.XML" };
  const generic = { value: { extensions: [".xml", ".pdf"] } };
  const score = { value: { extensions: [".music.xml"] } };
  expect(selectRegisteredFileRenderer(xml, [generic, score])).toBe(score);
  expect(
    selectRegisteredFileRenderer({ ...xml, filename: "score.pdf" }, [generic]),
  ).toBeUndefined();
  const provider = { id: "score", matches: () => true };
  expect(selectFilePreviewProvider(xml, [provider])).toBe(provider);
});
