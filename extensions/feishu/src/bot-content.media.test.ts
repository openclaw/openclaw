import { beforeEach, describe, expect, it, vi } from "vitest";
import { createFeishuTestConfig } from "./bot.test-support.js";

type SaveResource = typeof import("./media.js").saveMessageResourceFeishu;
const saveMessageResourceFeishu = vi.hoisted(() => vi.fn<SaveResource>());
vi.mock("./media.js", () => ({ saveMessageResourceFeishu }));
import { resolveFeishuMediaList } from "./bot-content.js";
import { parsePostContent } from "./post.js";

const cfg = createFeishuTestConfig({ dmPolicy: "open" });
const download = (content: unknown, messageType = "post") =>
  resolveFeishuMediaList({
    cfg,
    messageId: "msg-files",
    messageType,
    content: JSON.stringify(content),
    maxBytes: 1024,
  });
const document = (path: string, contentType: string) => ({
  path: `/tmp/${path}`,
  contentType,
  kind: "document",
});
const file = (file_key: string, file_name: string) => ({ file_key, file_name, is_folder: false });
const saved = (name: string, contentType: string, size = 12) => ({
  id: name,
  path: `/tmp/${name}`,
  size,
  contentType,
});
function expectFileDownload(fileKey: string, originalFilename?: string) {
  expect(saveMessageResourceFeishu).toHaveBeenCalledWith(
    expect.objectContaining({ messageId: "msg-files", fileKey, type: "file", originalFilename }),
  );
}

describe("resolveFeishuMediaList post files[]", () => {
  beforeEach(() => {
    saveMessageResourceFeishu.mockReset();
    saveMessageResourceFeishu.mockImplementation(async ({ originalFilename, fileKey, type }) =>
      saved(
        originalFilename ?? fileKey,
        originalFilename?.endsWith(".csv")
          ? "text/csv"
          : originalFilename?.endsWith(".zip")
            ? "application/zip"
            : type === "image"
              ? "image/png"
              : "video/mp4",
        Buffer.byteLength(fileKey),
      ),
    );
  });

  it.each(
    (["direct", "locale", "outer"] as const).flatMap((wrapper) =>
      [false, true].flatMap((caption) =>
        Array.from({ length: 8 }, (_, mask) => ({ wrapper, caption, mask })),
      ),
    ),
  )(
    "preserves post files ($wrapper, caption=$caption, mask=$mask)",
    async ({ wrapper, caption, mask }) => {
      const inline = (mask & 1) !== 0;
      const topA = (mask & 2) !== 0;
      const topB = (mask & 4) !== 0;
      const files = [
        ...(topA ? [file("file_a", "a.zip"), file("file_a", "duplicate.zip")] : []),
        ...(topB ? [file("file_b", "b.zip")] : []),
        { ...file("folder", "ignored.zip"), is_folder: true },
        file("invalid/key", "invalid.zip"),
      ];
      const inlineMedia = { tag: "media", file_key: "file_a", file_name: "inline.csv" };
      const payload = {
        title: "",
        content: [
          [
            ...(caption ? [{ tag: "text", text: "Files attached" }] : []),
            ...(inline ? [inlineMedia] : []),
          ],
        ],
      };
      const content =
        wrapper === "direct"
          ? { ...payload, files }
          : wrapper === "locale"
            ? { en_us: { ...payload, files } }
            : { post: { en_us: payload }, files };
      const expected = [
        ...(inline
          ? [{ key: "file_a", name: "inline.csv", kind: "video" }]
          : topA
            ? [{ key: "file_a", name: "a.zip", kind: "document" }]
            : []),
        ...(topB ? [{ key: "file_b", name: "b.zip", kind: "document" }] : []),
      ];
      expect(await download(content)).toEqual(
        expected.map(({ name, kind }) => ({
          path: `/tmp/${name}`,
          contentType: name.endsWith(".csv") ? "text/csv" : "application/zip",
          kind,
        })),
      );
      expect(
        saveMessageResourceFeishu.mock.calls.map(([request]) => ({
          messageId: request.messageId,
          key: request.fileKey,
          name: request.originalFilename,
          type: request.type,
        })),
      ).toEqual(
        expected.map(({ key, name }) => ({ messageId: "msg-files", key, name, type: "file" })),
      );
      const parsed = JSON.stringify(content);
      expect(
        parsePostContent(parsed, { renderMediaPlaceholders: false, emptyTextFallback: "" })
          .textContent,
      ).toBe(caption ? "Files attached" : "");
      expect(parsePostContent(parsed, { includeTopLevelFiles: false }).attachments).toEqual(
        inline ? [{ kind: "file", key: "file_a", fileName: "inline.csv" }] : [],
      );
    },
  );

  it("keeps unnamed top-level files as documents when download supplies the filename", async () => {
    saveMessageResourceFeishu.mockResolvedValue(saved("report.pdf", "application/pdf"));
    expect(await download({ title: "", content: [[]], files: [{ file_key: "file_pdf" }] })).toEqual(
      [document("report.pdf", "application/pdf")],
    );
    expectFileDownload("file_pdf");
  });

  it.each([undefined, "clip.csv"])("keeps inline media %s as video", async (fileName) => {
    expect(
      await download({
        title: "",
        content: [[{ tag: "media", file_key: "file_inline", file_name: fileName }]],
      }),
    ).toEqual([
      {
        path: `/tmp/${fileName ?? "file_inline"}`,
        contentType: fileName ? "text/csv" : "video/mp4",
        kind: "video",
      },
    ]);
  });

  it("keeps standalone files on the document download path", async () => {
    expect(await download({ file_key: "file_usage", file_name: "usage.zip" }, "file")).toEqual([
      document("usage.zip", "application/zip"),
    ]);
    expectFileDownload("file_usage", "usage.zip");
  });
});
