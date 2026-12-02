import { expect, it } from "vitest";
import { selectFilePreviewProvider } from "./chat-file-preview-provider.ts";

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
