import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { Readable } from "node:stream";
import type { WAMessage } from "baileys";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { enrichWhatsAppInboundMessage } from "./message-enrichment.js";

const downloadMediaMessage = vi.hoisted(() => vi.fn());
const warn = vi.hoisted(() => vi.fn());

vi.mock("openclaw/plugin-sdk/logging-core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("openclaw/plugin-sdk/logging-core")>()),
  createSubsystemLogger: () => ({ child: () => ({ warn }) }),
}));

vi.mock("./runtime-api.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./runtime-api.js")>()),
  downloadMediaMessage,
}));

const PNG_BYTES = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);
const PDF_BYTES = Buffer.from("%PDF-1.4\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%EOF\n");

function enrich(mimetype: string, fileName = "upload.bin") {
  return enrichWhatsAppInboundMessage({
    msg: {
      key: { id: "doc-1", remoteJid: "15550001111@s.whatsapp.net", fromMe: false },
      message: { documentMessage: { mimetype, fileName, caption: "what is this?" } },
    } as WAMessage,
    sock: { updateMediaMessage: vi.fn(), logger: {} } as never,
  });
}

describe("enrichWhatsAppInboundMessage document media kind", () => {
  beforeEach(() => {
    downloadMediaMessage.mockReset();
    warn.mockReset();
  });

  it.each([
    [PNG_BYTES, "image/png", "image"],
    [PNG_BYTES, "application/octet-stream", "image"],
    [PDF_BYTES, "application/pdf", "document"],
    [PDF_BYTES, "image/png", "document"],
  ] as const)("classifies %s declared as %s as %s", async (bytes, mimetype, expectedKind) => {
    downloadMediaMessage.mockImplementation(() => Readable.from([bytes]));
    const enriched = await enrich(mimetype);
    expect(downloadMediaMessage).toHaveBeenCalledOnce();
    expect(enriched?.mediaPath).toBeTruthy();
    expect(enriched).toMatchObject({ mediaKind: expectedKind, nativeMedia: { kind: "document" } });
  });

  it.each([
    { name: "TypeError", errorClass: "TypeError" },
    { name: "private-media-download-content", errorClass: "Error" },
  ])("redacts download failure content ($errorClass)", async ({ name, errorClass }) => {
    const marker = "private-media-download-content";
    downloadMediaMessage.mockRejectedValueOnce(Object.assign(new Error(marker), { name }));

    const enriched = await enrich("application/pdf", "upload.pdf");
    expect(enriched?.body).toContain("what is this?");
    expect(enriched?.body).toContain("[whatsapp attachment unavailable]");
    expect(enriched).toMatchObject({ commandBody: "what is this?", mediaPath: undefined });
    expect(warn).toHaveBeenCalledExactlyOnceWith(
      "WhatsApp inbound media materialization failed",
      expect.objectContaining({
        failureStage: "direct",
        errorClass,
        mediaKind: "document",
        messageId: "doc-1",
      }),
    );
    expect(JSON.stringify(warn.mock.calls)).not.toContain(marker);
  });

  it("keeps the message when the media server cuts the body short", async () => {
    const actual = await vi.importActual<typeof import("./runtime-api.js")>("./runtime-api.js");
    downloadMediaMessage.mockImplementation(actual.downloadMediaMessage);
    const server = createServer((_request, response) => {
      response.writeHead(200, { "content-length": "1000000" });
      response.write(Buffer.alloc(16), () => response.destroy());
    });
    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", resolve);
    });
    const { port } = server.address() as AddressInfo;
    try {
      const enriched = await enrichWhatsAppInboundMessage({
        msg: {
          key: { id: "img-1", remoteJid: "15550001111@s.whatsapp.net", fromMe: false },
          message: {
            imageMessage: {
              mimetype: "image/jpeg",
              caption: "look at this",
              url: `http://127.0.0.1:${port}/media`,
              mediaKey: Buffer.alloc(32, 1),
            },
          },
        } as WAMessage,
        sock: { updateMediaMessage: vi.fn(), logger: {} } as never,
      });

      expect(enriched?.body).toContain("look at this");
      expect(enriched?.body).toContain("[whatsapp attachment unavailable]");
      expect(warn).toHaveBeenCalledExactlyOnceWith(
        "WhatsApp inbound media materialization failed",
        expect.objectContaining({ failureStage: "direct", mediaKind: "image" }),
      );
    } finally {
      server.close();
    }
  }, 30_000);

  it("marks a voice note the message replies to as quoted", async () => {
    downloadMediaMessage.mockImplementation(() => Readable.from([Buffer.from("OggS")]));
    const enriched = await enrichWhatsAppInboundMessage({
      msg: {
        key: { id: "reply-1", remoteJid: "15550001111@s.whatsapp.net", fromMe: false },
        message: {
          extendedTextMessage: {
            text: "how does this sound?",
            contextInfo: {
              stanzaId: "voice-1",
              participant: "15550002222@s.whatsapp.net",
              quotedMessage: { audioMessage: { mimetype: "audio/ogg; codecs=opus", ptt: true } },
            },
          },
        },
      } as WAMessage,
      sock: { updateMediaMessage: vi.fn(), logger: {} } as never,
    });
    expect(enriched).toMatchObject({
      body: "how does this sound?",
      mediaKind: "audio",
      mediaQuoted: true,
    });
    expect(enriched?.mediaPath).toBeTruthy();
  });
});

describe("enrichWhatsAppInboundMessage quoted voice notes", () => {
  const voice = { mimetype: "audio/ogg; codecs=opus", ptt: true };
  const reply = (loadQuotedAudio: boolean) =>
    enrichWhatsAppInboundMessage({
      msg: {
        key: { id: "voice-2", remoteJid: "15550001111@s.whatsapp.net", fromMe: false },
        message: {
          audioMessage: {
            ...voice,
            contextInfo: { stanzaId: "voice-1", quotedMessage: { audioMessage: voice } },
          },
        },
      } as WAMessage,
      sock: { updateMediaMessage: vi.fn(), logger: {} } as never,
      loadQuotedAudio,
    });

  beforeEach(() => {
    downloadMediaMessage.mockReset();
    warn.mockReset();
  });

  it.each([true, false])("loads the quoted recording next to the new one: %s", async (enabled) => {
    downloadMediaMessage.mockImplementation(() => Readable.from([Buffer.from("OggS voice")]));
    const enriched = await reply(enabled);
    expect(downloadMediaMessage).toHaveBeenCalledTimes(enabled ? 2 : 1);
    expect(enriched).toMatchObject({ mediaKind: "audio", mediaQuoted: false });
    expect(enriched?.mediaPath).toBeTruthy();
    expect(Boolean(enriched?.quotedAudio?.path)).toBe(enabled);
    expect(enriched?.quotedAudio?.path).not.toBe(enriched?.mediaPath);
  });

  it("keeps the new recording when the quoted one is unavailable", async () => {
    downloadMediaMessage
      .mockImplementationOnce(() => Readable.from([Buffer.from("OggS voice")]))
      .mockRejectedValueOnce(new Error("expired"));
    const enriched = await reply(true);
    expect(enriched?.mediaPath).toBeTruthy();
    expect(enriched?.quotedAudio).toBeUndefined();
    expect(warn).toHaveBeenCalledOnce();
  });
});
