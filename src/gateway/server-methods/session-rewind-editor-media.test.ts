import { readFile } from "node:fs/promises";
import { expect, it, vi } from "vitest";
import { saveMediaBuffer } from "../../media/store.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { gatewayConnect } from "../server/client-fixtures.test-support.js";
import { prepareMessageCutEditorReply } from "./session-rewind-editor-media.js";

vi.mock("../payload-limits.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../payload-limits.js")>()),
  // Leave room for the encoded 6 MiB PDF and a video reference, but not both inline.
  MAX_PAYLOAD_BYTES: 8 * 1024 * 1024 + 1024,
}));

const source = {
  sessionKey: "agent:main:source",
  agentId: "main",
  sessionId: "source",
  entryId: "message",
  targetSessionKey: "agent:main:source",
};

it("refuses a missing managed video but preserves ordinary best-effort media", () =>
  withOpenClawTestState({ scenario: "minimal" }, async () => {
    const plan = (contentType: string) =>
      prepareMessageCutEditorReply({
        requestId: "cut",
        allowStoredVideo: true,
        source,
        editor: {
          editorText: "Keep the original",
          editorMediaRefs: [{ path: "media://inbound/missing.mp4", contentType }],
        },
      });
    await expect(plan("video/mp4")).rejects.toThrow(
      /video is unavailable.*Chat history has not changed.*attach the video/i,
    );
    expect((await plan("application/pdf")).finish("source")).toEqual({
      editorText: "Keep the original",
    });
  }));

it("refuses a Rewind with a managed video beyond the first ten files", () =>
  withOpenClawTestState({ scenario: "minimal" }, async () => {
    const clip = await readFile("ui/src/e2e/fixtures/video-poster.mp4");
    const video = await saveMediaBuffer(clip, "video/mp4", "inbound");
    const documents = Array.from({ length: 10 }, (_, index) => ({
      path: `media://inbound/brief-${index}.pdf`,
      contentType: "application/pdf",
    }));
    await expect(
      prepareMessageCutEditorReply({
        requestId: "cut",
        allowStoredVideo: true,
        source,
        editor: {
          editorMediaRefs: [
            ...documents,
            { path: `media://inbound/${video.id}`, contentType: "video/mp4" },
          ],
        },
      }),
    ).rejects.toThrow(/history has not changed.*fewer files/i);
  }));

it("keeps a 6 MiB PDF and a compact video when both cannot fit inline", () =>
  withOpenClawTestState({ scenario: "minimal" }, async () => {
    const video = await readFile("ui/src/e2e/fixtures/video-poster.mp4");
    const document = Buffer.concat([Buffer.from("%PDF-1.3\n"), Buffer.alloc(6 * 1024 * 1024, 65)]);
    const files = await Promise.all([
      saveMediaBuffer(video, "video/mp4", "inbound"),
      saveMediaBuffer(document, "application/pdf", "inbound", document.length),
    ]);
    const options = {
      requestId: "cut",
      allowStoredVideo: true,
      acceptsWarnings: true,
      client: gatewayConnect([]).client,
      source,
      editor: {
        editorText: "Preserve both files",
        editorMediaRefs: files.map((file, index) => ({
          path: `media://inbound/${file.id}`,
          contentType: index === 0 ? "video/mp4" : "application/pdf",
        })),
      },
    };
    const reply = await prepareMessageCutEditorReply(options);
    expect(reply.finish("source", "rewind01").editorAttachments).toEqual([
      expect.objectContaining({
        sizeBytes: video.length,
        storedVideo: expect.objectContaining({ rewindControlId: "rewind01" }),
      }),
      { mimeType: "application/pdf", data: document.toString("base64") },
    ]);
    // The PDF fits alone, but leaves too little space for a later video reference.
    const large = Buffer.alloc(6 * 1024 * 1024);
    video.copy(large);
    const saved = await saveMediaBuffer(large, "video/mp4", "inbound", large.length);
    const crowded = await prepareMessageCutEditorReply({
      ...options,
      editor: {
        editorText: "x".repeat(730),
        editorMediaRefs: [
          options.editor.editorMediaRefs[1]!,
          { path: `media://inbound/${saved.id}`, contentType: "video/mp4" },
        ],
      },
    });
    expect(crowded.finish("source", "rewind02")).toMatchObject({
      editorAttachmentsIncomplete: true,
      editorAttachments: [{ storedVideo: { mediaId: saved.id } }],
    });
  }));
