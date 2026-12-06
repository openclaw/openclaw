import fs from "node:fs/promises";
import path from "node:path";
import { buildChannelInboundEventContext } from "openclaw/plugin-sdk/channel-inbound";
import { createPluginRuntimeMock } from "openclaw/plugin-sdk/channel-test-helpers";
import { withOpenClawTestState } from "openclaw/plugin-sdk/test-state";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildLineMessageContext } from "./bot-message-context.js";
import { downloadLineMedia } from "./download.js";
import { setLineRuntime } from "./runtime.js";
import type { ResolvedLineAccount } from "./types.js";
import { createTestMessageEvent } from "./webhook-spool.test-support.js";

const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);
const PDF = Buffer.from("%PDF-1.4\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%EOF\n");
const UNKNOWN_AUDIO_BYTES = Buffer.from("unknown-audio-bytes");
const streamCases = [undefined, "application/octet-stream"].flatMap((header) =>
  [
    { layout: "whole", chunks: [UNKNOWN_AUDIO_BYTES] },
    {
      layout: "bytewise",
      chunks: Array.from(UNKNOWN_AUDIO_BYTES, (_, index) =>
        UNKNOWN_AUDIO_BYTES.subarray(index, index + 1),
      ),
    },
    {
      layout: "empty-interleaved",
      chunks: [
        Buffer.alloc(0),
        UNKNOWN_AUDIO_BYTES.subarray(0, 5),
        Buffer.alloc(0),
        UNKNOWN_AUDIO_BYTES.subarray(5),
        Buffer.alloc(0),
      ],
    },
  ].map(({ layout, chunks }) => ({ layout, chunks, header, headerName: header ?? "absent" })),
);

const account: ResolvedLineAccount = {
  accountId: "default",
  enabled: true,
  channelAccessToken: "token",
  channelSecret: "secret",
  tokenSource: "config",
  config: {},
};

describe("LINE file message media kind", () => {
  beforeEach(() => {
    setLineRuntime(
      createPluginRuntimeMock({
        channel: { inbound: { buildContext: buildChannelInboundEventContext } },
      }),
    );
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  describe.each([
    ["voice-note.m4a", "audio/x-m4a", ".m4a"],
    ["voice-note.mp3", "audio/mpeg", ".mp3"],
    ["voice-note.wav", "audio/wav", ".wav"],
    [undefined, undefined, ""],
  ] as const)("streamed filename %s", (originalFilename, contentType, extension) => {
    it.each(streamCases)(
      "preserves $layout bytes with $headerName MIME",
      async ({ chunks, header }) => {
        await withOpenClawTestState({ label: "line-filename-stream" }, async () => {
          vi.stubGlobal(
            "fetch",
            vi.fn(
              async () =>
                new Response(
                  new ReadableStream<Uint8Array>({
                    start(controller) {
                      for (const chunk of chunks) {
                        controller.enqueue(Buffer.from(chunk));
                      }
                      controller.close();
                    },
                  }),
                  { headers: header ? { "content-type": header } : {} },
                ),
            ),
          );

          const media = await downloadLineMedia("file-1", account.channelAccessToken, 1024, {
            originalFilename,
          });

          expect(await fs.readFile(media.path)).toEqual(UNKNOWN_AUDIO_BYTES);
          expect(media.contentType).toBe(contentType ?? header);
          expect(path.extname(media.path)).toBe(extension);
          if (originalFilename) {
            expect(path.basename(media.path)).toMatch(/^voice-note---/);
          }
        });
      },
    );
  });

  it.each([
    ["diagram.png", "image/png", PNG, "image/png", "image"],
    ["upload.bin", "application/octet-stream", PNG, "image/png", "image"],
    ["report.pdf", "application/pdf", PDF, "application/pdf", "document"],
    ["report.png", "image/png", PDF, "application/pdf", "document"],
  ] as const)(
    "hands the agent %s served as %s with the detected media kind",
    async (fileName, header, bytes, contentType, kind) => {
      await withOpenClawTestState({ label: "line-file-media-kind" }, async (state) => {
        const fetchMock = vi.fn(async (input: RequestInfo | URL) =>
          String(input instanceof Request ? input.url : input).endsWith("/message/file-1/content")
            ? new Response(bytes, { headers: { "content-type": header } })
            : new Response("{}", { status: 404 }),
        );
        vi.stubGlobal("fetch", fetchMock);

        const media = await downloadLineMedia("file-1", account.channelAccessToken, 1024, {
          originalFilename: fileName,
        });
        const context = await buildLineMessageContext({
          event: createTestMessageEvent({
            message: { id: "file-1", type: "file", fileName, fileSize: bytes.length },
            source: { type: "user", userId: "user-1" },
            webhookEventId: "evt-file-1",
          }),
          allMedia: [{ path: media.path, contentType: media.contentType, fileName }],
          cfg: { session: { store: state.path("sessions.json") } },
          account,
          commandAuthorized: true,
        });

        expect(await fs.readFile(media.path)).toEqual(bytes);
        expect(context?.ctxPayload.media).toEqual([
          expect.objectContaining({
            path: media.path,
            contentType,
            kind,
          }),
        ]);
      });
    },
  );
});
