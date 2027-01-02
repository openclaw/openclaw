import fs from "node:fs/promises";
import { Readable } from "node:stream";
import { isChannelPartialDeliveryError } from "openclaw/plugin-sdk/channel-inbound";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import {
  MEDIA_FFMPEG_MAX_AUDIO_DURATION_SECS,
  type runFfmpeg,
  type runFfprobe,
  type transcodeAudioBufferToOpus,
} from "openclaw/plugin-sdk/media-runtime";
import { withEnvAsync, withTempDir } from "openclaw/plugin-sdk/test-env";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { ClawdbotConfig } from "../runtime-api.js";
import { saveMessageResourceFeishu, sendMediaFeishu } from "./media.js";
import { withFeishuSendContext } from "./send-context.js";

type FileUploadData = {
  file: Buffer;
  file_name: string;
  file_type: string;
  duration?: number;
};
type MessageData = { msg_type: string; content: string; receive_id: string };
type ResourceRequest = { params: { type: string }; path: { file_key: string; message_id: string } };

const createFeishuClientMock = vi.hoisted(() => vi.fn());
const resolveFeishuAccountMock = vi.hoisted(() => vi.fn());
const normalizeFeishuTargetMock = vi.hoisted(() => vi.fn());
const resolveReceiveIdTypeMock = vi.hoisted(() => vi.fn());
const loadWebMediaMock = vi.hoisted(() =>
  vi.fn<(url: string, options: { localRoots?: readonly string[] }) => Promise<unknown>>(),
);
const transcodeAudioMock = vi.hoisted(() => vi.fn<typeof transcodeAudioBufferToOpus>());
const runFfprobeMock = vi.hoisted(() => vi.fn<typeof runFfprobe>());
const runFfmpegMock = vi.hoisted(() => vi.fn<typeof runFfmpeg>());
const videoCover = Buffer.from("synthetic-video-cover");

const fileCreateMock = vi.hoisted(() =>
  vi.fn<(request: { data: FileUploadData }) => Promise<unknown>>(),
);
const imageCreateMock = vi.hoisted(() => vi.fn());
const messageCreateMock = vi.hoisted(() =>
  vi.fn<(request: { data: MessageData }) => Promise<unknown>>(),
);
const messageReplyMock = vi.hoisted(() => vi.fn());
const messageResourceGetMock = vi.hoisted(() =>
  vi.fn<(request: ResourceRequest) => Promise<unknown>>(),
);

const FEISHU_MEDIA_HTTP_TIMEOUT_MS = 120_000;
const emptyConfig: ClawdbotConfig = {};
const validPngImage = Buffer.from(
  "89504e470d0a1a0a0000000d4948445200000001000000010802000000907753de",
  "hex",
);
const account = {
  configured: true,
  accountId: "main",
  config: {},
  appId: "app_id",
  appSecret: "app_secret",
  domain: "feishu",
};

vi.mock("./client.js", () => ({ createFeishuClient: createFeishuClientMock }));

vi.mock("./accounts.js", () => ({
  resolveFeishuAccount: resolveFeishuAccountMock,
  resolveFeishuRuntimeAccount: resolveFeishuAccountMock,
}));

vi.mock("./targets.js", () => ({
  normalizeFeishuTarget: normalizeFeishuTargetMock,
  resolveReceiveIdType: resolveReceiveIdTypeMock,
}));

vi.mock("./runtime.js", () => ({
  getFeishuRuntime: () => ({ media: { loadWebMedia: loadWebMediaMock } }),
}));

vi.mock("openclaw/plugin-sdk/media-runtime", async (importOriginal) => {
  const actual = await importOriginal<typeof import("openclaw/plugin-sdk/media-runtime")>();
  return {
    ...actual,
    transcodeAudioBufferToOpus: transcodeAudioMock,
    runFfprobe: runFfprobeMock,
    runFfmpeg: runFfmpegMock,
  };
});

function sendMedia(options: Omit<Parameters<typeof sendMediaFeishu>[0], "cfg" | "to">) {
  return sendMediaFeishu({ cfg: emptyConfig, to: "user:ou_target", ...options });
}

const webMedia = (fileName: string, contentType: string, bytes: string) => ({
  buffer: Buffer.from(bytes),
  fileName,
  contentType,
});
const oggPage = (segment: string) => `OggS${"\0".repeat(22)}\x01${segment}`.padEnd(58, "\0");
const vorbisMedia = webMedia("reply.ogg", "audio/ogg", oggPage("\x1e\x01vorbis"));
const oggOpus = Buffer.from(oggPage("\x13OpusHead"));
const uploadData = () => fileCreateMock.mock.calls[0]![0].data;
const messageData = () => messageCreateMock.mock.calls[0]![0].data;
const resourceRequest = (callIndex: number) => messageResourceGetMock.mock.calls[callIndex]![0];
const resourceResponse = (data: string | Buffer[], headers?: Record<string, string>) => ({
  getReadableStream: () => Readable.from(typeof data === "string" ? [Buffer.from(data)] : data),
  headers,
});

function expectNotCalled(...mocks: Array<{ mock: { calls: unknown[][] } }>) {
  for (const mock of mocks) {
    expect(mock).not.toHaveBeenCalled();
  }
}

function expectMediaLoad(url: string, localRoots: readonly string[], extra = {}) {
  const [loadedUrl, options] = loadWebMediaMock.mock.calls[0]!;
  expect(loadedUrl).toBe(url);
  expect(options).toEqual({
    maxBytes: expect.any(Number),
    optimizeImages: false,
    localRoots,
    ...extra,
  });
  expect(options.localRoots).toBe(localRoots);
}

async function withIsolatedHome<T>(run: () => Promise<T>): Promise<T> {
  return withTempDir("openclaw-feishu-media-", (tempHome) => withEnvAsync({ HOME: tempHome }, run));
}

function downloadResource(
  options: Partial<Omit<Parameters<typeof saveMessageResourceFeishu>[0], "cfg">> = {},
) {
  return withIsolatedHome(() =>
    saveMessageResourceFeishu({
      cfg: emptyConfig,
      maxBytes: 1024,
      messageId: "om_123",
      fileKey: "file_v3_01abc123",
      type: "file",
      ...options,
    }),
  );
}

afterAll(() => {
  for (const id of [
    "./client.js",
    "./accounts.js",
    "./targets.js",
    "./runtime.js",
    "openclaw/plugin-sdk/media-runtime",
  ]) {
    vi.doUnmock(id);
  }
  vi.resetModules();
});

beforeEach(() => {
  vi.clearAllMocks();
  resolveFeishuAccountMock.mockReturnValue(account);
  createFeishuClientMock.mockReturnValue({
    im: { messageResource: { get: messageResourceGetMock } },
  });
  messageResourceGetMock.mockImplementation(async () => resourceResponse("fake-audio-data"));
});

describe("sendMediaFeishu msg_type routing", () => {
  beforeEach(() => {
    normalizeFeishuTargetMock.mockReturnValue("ou_target");
    resolveReceiveIdTypeMock.mockReturnValue("open_id");
    createFeishuClientMock.mockReturnValue({
      im: {
        file: { create: fileCreateMock },
        image: { create: imageCreateMock },
        message: { create: messageCreateMock, reply: messageReplyMock },
        messageResource: { get: messageResourceGetMock },
      },
    });
    fileCreateMock.mockResolvedValue({ code: 0, data: { file_key: "file_key_1" } });
    imageCreateMock.mockResolvedValue({ code: 0, data: { image_key: "image_key_1" } });
    messageCreateMock.mockResolvedValue({ code: 0, data: { message_id: "msg_1" } });
    messageReplyMock.mockResolvedValue({ code: 0, data: { message_id: "msg_reply" } });
    loadWebMediaMock.mockResolvedValue(webMedia("remote.opus", "audio/ogg", "remote-audio"));
    messageResourceGetMock.mockImplementation(async () => resourceResponse("resource-bytes"));
    transcodeAudioMock.mockResolvedValue(oggOpus);
    runFfprobeMock.mockResolvedValue("1.234\n");
    runFfmpegMock.mockImplementation(async (args) => {
      await fs.writeFile(args.at(-1)!, videoCover);
      return "";
    });
  });

  it.each([
    ["report.pdf", "application/pdf", Buffer.from("%PDF-1.7 document"), true],
    ["report.pdf", "application/pdf", Buffer.from("%PDF-1.7 document"), false],
    [
      "diagram.png",
      "image/png",
      Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>'),
      false,
    ],
  ] as const)(
    "sends %s as a file despite voice intent or image metadata",
    async (fileName, contentType, buffer, audioAsVoice) => {
      loadWebMediaMock.mockResolvedValueOnce({ buffer, fileName, contentType });
      const isPdf = fileName.endsWith(".pdf");
      const result = await sendMedia({
        mediaUrl: `https://example.com/${isPdf ? "download.ogg" : fileName}`,
        audioAsVoice,
      });
      expect(imageCreateMock).not.toHaveBeenCalled();
      expect(uploadData().file_type).toBe(isPdf ? "pdf" : "stream");
      expect(messageData()).toMatchObject({ msg_type: "file" });
      expect(result.voiceIntentDegradedToFile).toBe(isPdf ? true : undefined);
    },
  );

  it("keeps display-name overrides out of upload type selection", async () => {
    loadWebMediaMock.mockResolvedValueOnce(
      webMedia("report.pdf", "application/pdf", "%PDF-1.7 document"),
    );

    await sendMedia({ mediaUrl: "/tmp/report.pdf", fileName: "demo.mp4" });

    expect(uploadData()).toMatchObject({ file_type: "pdf", file_name: "demo.mp4" });
    expect(messageData()).toMatchObject({ msg_type: "file" });
  });

  it.each([
    ["report.mp4", "report.pdf", "mp4", "media"],
    ["report.mov", "demo.mp4", "mp4", "media"],
    ["report.avi", undefined, "mp4", "media"],
    ["report.bin", "demo.mp4", "stream", "file"],
    ["report.bin", undefined, "stream", "file"],
  ] as const)(
    "routes PDF bytes staged as %s by source name without an explicit filename",
    async (sourceName, displayName, fileType, msgType) => {
      loadWebMediaMock.mockResolvedValueOnce(
        webMedia(sourceName, "application/octet-stream", "%PDF-1.7 document"),
      );
      await sendMedia({
        mediaUrl: `https://example.com/${sourceName}`,
        ...(displayName ? { fileName: displayName } : {}),
      });
      expect(uploadData()).toMatchObject({
        file_type: fileType,
        file_name: displayName ?? sourceName,
      });
      expect(messageData()).toMatchObject({ msg_type: msgType });
    },
  );

  it("routes staged PDF bytes by an explicit direct-send filename", async () => {
    loadWebMediaMock.mockResolvedValueOnce(
      webMedia("report.mp4", "application/octet-stream", "%PDF-1.7 document"),
    );
    await sendMedia({
      mediaUrl: "https://example.com/report.mp4",
      fileName: "report.pdf",
      routingFileName: "report.pdf",
    });
    expect(uploadData()).toMatchObject({ file_type: "pdf", file_name: "report.pdf" });
    expect(messageData()).toMatchObject({ msg_type: "file" });
    expect(runFfmpegMock).not.toHaveBeenCalled();
  });

  it.each([
    [
      "UEsDBBQAAAAAAGFIj13GEnoH8QAAAPEAAAATAAAAW0NvbnRlbnRfVHlwZXNdLnhtbDw/eG1sIHZlcnNpb249IjEuMCI/PjxUeXBlcyB4bWxucz0iaHR0cDovL3NjaGVtYXMub3BlbnhtbGZvcm1hdHMub3JnL3BhY2thZ2UvMjAwNi9jb250ZW50LXR5cGVzIj48T3ZlcnJpZGUgUGFydE5hbWU9Ii93b3JkL2RvY3VtZW50LnhtbCIgQ29udGVudFR5cGU9ImFwcGxpY2F0aW9uL3ZuZC5vcGVueG1sZm9ybWF0cy1vZmZpY2Vkb2N1bWVudC53b3JkcHJvY2Vzc2luZ21sLmRvY3VtZW50Lm1haW4reG1sIi8+PC9UeXBlcz5QSwMEFAAAAAAAYUiPXSuEJhIEAAAABAAAABEAAAB3b3JkL2RvY3VtZW50LnhtbDx4Lz5QSwECFAMUAAAAAABhSI9dxhJ6B/EAAADxAAAAEwAAAAAAAAAAAAAAgAEAAAAAW0NvbnRlbnRfVHlwZXNdLnhtbFBLAQIUAxQAAAAAAGFIj10rhCYSBAAAAAQAAAARAAAAAAAAAAAAAACAASIBAAB3b3JkL2RvY3VtZW50LnhtbFBLBQYAAAAAAgACAIAAAABVAQAAAAA=",
      "report.docx",
      "doc",
    ],
    [
      "UEsDBBQAAAAAAGFIj110vYL26QAAAOkAAAATAAAAW0NvbnRlbnRfVHlwZXNdLnhtbDw/eG1sIHZlcnNpb249IjEuMCI/PjxUeXBlcyB4bWxucz0iaHR0cDovL3NjaGVtYXMub3BlbnhtbGZvcm1hdHMub3JnL3BhY2thZ2UvMjAwNi9jb250ZW50LXR5cGVzIj48T3ZlcnJpZGUgUGFydE5hbWU9Ii94bC93b3JrYm9vay54bWwiIENvbnRlbnRUeXBlPSJhcHBsaWNhdGlvbi92bmQub3BlbnhtbGZvcm1hdHMtb2ZmaWNlZG9jdW1lbnQuc3ByZWFkc2hlZXRtbC5zaGVldC5tYWluK3htbCIvPjwvVHlwZXM+UEsDBBQAAAAAAGFIj10rhCYSBAAAAAQAAAAPAAAAeGwvd29ya2Jvb2sueG1sPHgvPlBLAQIUAxQAAAAAAGFIj110vYL26QAAAOkAAAATAAAAAAAAAAAAAACAAQAAAABbQ29udGVudF9UeXBlc10ueG1sUEsBAhQDFAAAAAAAYUiPXSuEJhIEAAAABAAAAA8AAAAAAAAAAAAAAIABGgEAAHhsL3dvcmtib29rLnhtbFBLBQYAAAAAAgACAH4AAABLAQAAAAA=",
      "report.xlsx",
      "xls",
    ],
    [
      "UEsDBBQAAAAAAGFIj10vICcR9gAAAPYAAAATAAAAW0NvbnRlbnRfVHlwZXNdLnhtbDw/eG1sIHZlcnNpb249IjEuMCI/PjxUeXBlcyB4bWxucz0iaHR0cDovL3NjaGVtYXMub3BlbnhtbGZvcm1hdHMub3JnL3BhY2thZ2UvMjAwNi9jb250ZW50LXR5cGVzIj48T3ZlcnJpZGUgUGFydE5hbWU9Ii9wcHQvcHJlc2VudGF0aW9uLnhtbCIgQ29udGVudFR5cGU9ImFwcGxpY2F0aW9uL3ZuZC5vcGVueG1sZm9ybWF0cy1vZmZpY2Vkb2N1bWVudC5wcmVzZW50YXRpb25tbC5wcmVzZW50YXRpb24ubWFpbit4bWwiLz48L1R5cGVzPlBLAwQUAAAAAABhSI9dK4QmEgQAAAAEAAAAFAAAAHBwdC9wcmVzZW50YXRpb24ueG1sPHgvPlBLAQIUAxQAAAAAAGFIj10vICcR9gAAAPYAAAATAAAAAAAAAAAAAACAAQAAAABbQ29udGVudF9UeXBlc10ueG1sUEsBAhQDFAAAAAAAYUiPXSuEJhIEAAAABAAAAABQAAAAAAAAAAAAAAIABJwEAAHBwdC9wcmVzZW50YXRpb24ueG1sUEsFBgAAAAACAAIAgwAAAF0BAAAAAA==",
      "report.pptx",
      "ppt",
    ],
  ] as const)(
    "preserves the existing classifier for staged Office document %s",
    async (base64, displayName, fileType) => {
      const buffer = Buffer.from(base64, "base64");
      loadWebMediaMock.mockResolvedValueOnce({
        buffer,
        fileName: "report.bin",
        contentType: "application/octet-stream",
      });
      await sendMedia({ mediaUrl: "/tmp/report.bin", fileName: displayName });
      expect(uploadData()).toMatchObject({ file_type: "stream", file_name: displayName });
      expect(messageData()).toMatchObject({ msg_type: "file" });
      vi.clearAllMocks();
      fileCreateMock.mockResolvedValue({ code: 0, data: { file_key: "file_key_1" } });
      messageCreateMock.mockResolvedValue({ code: 0, data: { message_id: "msg_1" } });
      loadWebMediaMock.mockResolvedValueOnce({
        buffer,
        fileName: "report.bin",
        contentType: "application/octet-stream",
      });
      await sendMedia({
        mediaUrl: "/tmp/report.bin",
        fileName: displayName,
        routingFileName: displayName,
      });
      expect(uploadData()).toMatchObject({ file_type: fileType, file_name: displayName });
      expect(messageData()).toMatchObject({ msg_type: "file" });
    },
  );

  it.each([
    ["report.doc", "doc"],
    ["report.xls", "xls"],
    ["report.ppt", "ppt"],
    ["demo.mp4", "mp4"],
  ] as const)(
    "routes staged legacy Office CFB displayed as %s only for explicit filenames",
    async (displayName, explicitFileType) => {
      const buffer = Buffer.from("d0cf11e0a1b11ae1", "hex");
      loadWebMediaMock.mockResolvedValueOnce({
        buffer,
        fileName: "report.bin",
        contentType: "application/octet-stream",
      });
      await sendMedia({ mediaUrl: "/tmp/report.bin", fileName: displayName });
      expect(uploadData()).toMatchObject({ file_type: "stream", file_name: displayName });
      expect(messageData()).toMatchObject({ msg_type: "file" });
      vi.clearAllMocks();
      fileCreateMock.mockResolvedValue({ code: 0, data: { file_key: "file_key_1" } });
      messageCreateMock.mockResolvedValue({ code: 0, data: { message_id: "msg_1" } });
      runFfprobeMock.mockResolvedValue("1.234\n");
      runFfmpegMock.mockImplementation(async (args) => {
        await fs.writeFile(args.at(-1)!, videoCover);
        return "";
      });
      loadWebMediaMock.mockResolvedValueOnce({
        buffer,
        fileName: "report.bin",
        contentType: "application/octet-stream",
      });
      await sendMedia({
        mediaUrl: "/tmp/report.bin",
        fileName: displayName,
        routingFileName: displayName,
      });
      expect(uploadData()).toMatchObject({ file_type: explicitFileType, file_name: displayName });
      expect(messageData()).toMatchObject({
        msg_type: explicitFileType === "mp4" ? "media" : "file",
      });
    },
  );

  it("routes every byte kind by name origin across the source/display matrix", async () => {
    const suffixes = [
      "doc",
      "xls",
      "ppt",
      "pdf",
      "mp4",
      "mov",
      "avi",
      "bin",
      "zip",
      "docx",
    ] as const;
    const routingFileType = (suffix: string) =>
      ["mp4", "mov", "avi"].includes(suffix)
        ? "mp4"
        : suffix === "docx"
          ? "doc"
          : ["doc", "xls", "ppt", "pdf"].includes(suffix)
            ? suffix
            : "stream";
    const byteCases = [
      Buffer.from("d0cf11e0a1b11ae1", "hex"),
      Buffer.from("%PDF-1.7 document"),
      Buffer.from(
        "UEsDBBQAAAAAAGFIj13GEnoH8QAAAPEAAAATAAAAW0NvbnRlbnRfVHlwZXNdLnhtbDw/eG1sIHZlcnNpb249IjEuMCI/PjxUeXBlcyB4bWxucz0iaHR0cDovL3NjaGVtYXMub3BlbnhtbGZvcm1hdHMub3JnL3BhY2thZ2UvMjAwNi9jb250ZW50LXR5cGVzIj48T3ZlcnJpZGUgUGFydE5hbWU9Ii93b3JkL2RvY3VtZW50LnhtbCIgQ29udGVudFR5cGU9ImFwcGxpY2F0aW9uL3ZuZC5vcGVueG1sZm9ybWF0cy1vZmZpY2Vkb2N1bWVudC53b3JkcHJvY2Vzc2luZ21sLmRvY3VtZW50Lm1haW4reG1sIi8+PC9UeXBlcz5QSwMEFAAAAAAAYUiPXSuEJhIEAAAABAAAABEAAAB3b3JkL2RvY3VtZW50LnhtbDx4Lz5QSwECFAMUAAAAAABhSI9dxhJ6B/EAAADxAAAAEwAAAAAAAAAAAAAAgAEAAAAAW0NvbnRlbnRfVHlwZXNdLnhtbFBLAQIUAxQAAAAAAGFIj10rhCYSBAAAAAQAAAARAAAAAAAAAAAAAACAASIBAAB3b3JkL2RvY3VtZW50LnhtbFBLBQYAAAAAAgACAIAAAABVAQAAAAA=",
        "base64",
      ),
      Buffer.from("generic bytes"),
      Buffer.from("PK\u0003\u0004 generic zip bytes"),
    ];
    for (const buffer of byteCases) {
      for (const origin of ["none", "display", "explicit"] as const) {
        for (const sourceSuffix of suffixes) {
          for (const displaySuffix of suffixes) {
            vi.clearAllMocks();
            fileCreateMock.mockResolvedValue({ code: 0, data: { file_key: "file_key_1" } });
            messageCreateMock.mockResolvedValue({ code: 0, data: { message_id: "msg_1" } });
            runFfprobeMock.mockResolvedValue("1.234\n");
            runFfmpegMock.mockImplementation(async (args) => {
              await fs.writeFile(args.at(-1)!, videoCover);
              return "";
            });
            const sourceName = `report.${sourceSuffix}`;
            const displayName = `archive.${displaySuffix}`;
            loadWebMediaMock.mockResolvedValueOnce({
              buffer,
              fileName: sourceName,
              contentType: "application/octet-stream",
            });
            await sendMedia({
              mediaUrl: `/tmp/${sourceName}`,
              ...(origin === "none" ? {} : { fileName: displayName }),
              ...(origin === "explicit" ? { routingFileName: displayName } : {}),
            });
            const expectedFileType = routingFileType(
              origin === "explicit" ? displaySuffix : sourceSuffix,
            );
            expect(uploadData(), `${origin} ${sourceName} ${displayName}`).toMatchObject({
              file_type: expectedFileType,
              file_name: origin === "none" ? sourceName : displayName,
            });
            expect(messageData().msg_type).toBe(expectedFileType === "mp4" ? "media" : "file");
          }
        }
      }
    }
  });

  it.each([
    ["report.mp4", "report.docx", "mp4"],
    ["report.xlsx", "report.docx", "xls"],
    ["report.bin", "demo.mp4", "stream"],
  ] as const)(
    "routes Word bytes staged as %s by source name for display-only names",
    async (sourceName, displayName, fileType) => {
      loadWebMediaMock.mockResolvedValueOnce({
        buffer: Buffer.from(
          "UEsDBBQAAAAAAGFIj13GEnoH8QAAAPEAAAATAAAAW0NvbnRlbnRfVHlwZXNdLnhtbDw/eG1sIHZlcnNpb249IjEuMCI/PjxUeXBlcyB4bWxucz0iaHR0cDovL3NjaGVtYXMub3BlbnhtbGZvcm1hdHMub3JnL3BhY2thZ2UvMjAwNi9jb250ZW50LXR5cGVzIj48T3ZlcnJpZGUgUGFydE5hbWU9Ii93b3JkL2RvY3VtZW50LnhtbCIgQ29udGVudFR5cGU9ImFwcGxpY2F0aW9uL3ZuZC5vcGVueG1sZm9ybWF0cy1vZmZpY2Vkb2N1bWVudC53b3JkcHJvY2Vzc2luZ21sLmRvY3VtZW50Lm1haW4reG1sIi8+PC9UeXBlcz5QSwMEFAAAAAAAYUiPXSuEJhIEAAAABAAAABEAAAB3b3JkL2RvY3VtZW50LnhtbDx4Lz5QSwECFAMUAAAAAABhSI9dxhJ6B/EAAADxAAAAEwAAAAAAAAAAAAAAgAEAAAAAW0NvbnRlbnRfVHlwZXNdLnhtbFBLAQIUAxQAAAAAAGFIj10rhCYSBAAAAAQAAAARAAAAAAAAAAAAAACAASIBAAB3b3JkL2RvY3VtZW50LnhtbFBLBQYAAAAAAgACAIAAAABVAQAAAAA=",
          "base64",
        ),
        fileName: sourceName,
        contentType: "application/octet-stream",
      });
      await sendMedia({ mediaUrl: `/tmp/${sourceName}`, fileName: displayName });
      expect(uploadData()).toMatchObject({ file_type: fileType, file_name: displayName });
      expect(messageData()).toMatchObject({ msg_type: fileType === "mp4" ? "media" : "file" });
    },
  );

  it("preserves the existing classifier for staged bytes without a rename", async () => {
    loadWebMediaMock.mockResolvedValueOnce({
      buffer: Buffer.from("%PDF-1.7 document"),
      fileName: "report.bin",
      contentType: "application/octet-stream",
    });
    await sendMedia({ mediaUrl: "/tmp/report.bin" });
    expect(uploadData()).toMatchObject({ file_type: "stream", file_name: "report.bin" });
  });
  it("does not let an Office display name promote unknown bytes", async () => {
    loadWebMediaMock.mockResolvedValueOnce(
      webMedia("report.bin", "application/octet-stream", "generic"),
    );
    await sendMedia({ mediaUrl: "/tmp/report.bin", fileName: "report.docx" });
    expect(uploadData()).toMatchObject({ file_type: "stream", file_name: "report.docx" });
  });

  it("keeps a generic ZIP with an incorrect OOXML MIME hint out of the Office path", async () => {
    loadWebMediaMock.mockResolvedValueOnce(
      webMedia(
        "archive.zip",
        "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        "PK\u0003\u0004 generic zip bytes",
      ),
    );

    await sendMedia({ mediaUrl: "https://example.com/archive.zip" });

    expect(uploadData()).toMatchObject({ file_type: "stream", file_name: "archive.zip" });
    expect(messageData()).toMatchObject({ msg_type: "file" });
  });

  it("does not let a display name type an unnamed download", async () => {
    loadWebMediaMock.mockResolvedValueOnce({
      buffer: Buffer.from("generic bytes"),
      contentType: "application/octet-stream",
    });

    await sendMedia({ mediaUrl: "https://example.com/", fileName: "demo.mp4" });

    expect(uploadData()).toMatchObject({ file_type: "stream", file_name: "demo.mp4" });
    expect(messageData()).toMatchObject({ msg_type: "file" });
  });

  it("routes an unnamed download by an explicit direct-send filename", async () => {
    loadWebMediaMock.mockResolvedValueOnce({
      buffer: Buffer.from("generic bytes"),
      contentType: "application/octet-stream",
    });
    await sendMedia({
      mediaUrl: "https://example.com/",
      fileName: "report.pdf",
      routingFileName: "report.pdf",
    });
    expect(uploadData()).toMatchObject({ file_type: "pdf", file_name: "report.pdf" });
    expect(messageData()).toMatchObject({ msg_type: "file" });
  });

  it("rejects images exceeding the platform image-upload limit before contacting Feishu", async () => {
    const oversizedImage = Buffer.alloc(10 * 1024 * 1024 + 1);
    validPngImage.copy(oversizedImage);
    await expect(
      sendMedia({ mediaBuffer: oversizedImage, fileName: "oversized.png" }),
    ).rejects.toThrow("Feishu image exceeds its 10485760-byte upload limit");
    expectNotCalled(imageCreateMock, messageCreateMock);
  });

  it("rejects oversized voice inputs before starting transcoding", async () => {
    resolveFeishuAccountMock.mockReturnValue({
      ...account,
      config: { mediaMaxMb: 1 / (1024 * 1024) },
    });
    await expect(
      sendMedia({
        mediaBuffer: Buffer.from("oversized audio"),
        fileName: "voice.mp3",
        audioAsVoice: true,
      }),
    ).rejects.toThrow("Feishu file exceeds its 1-byte upload limit");
    expectNotCalled(transcodeAudioMock, fileCreateMock);
  });

  it("retains accepted image visibility when its platform identifier is missing", async () => {
    messageCreateMock.mockResolvedValueOnce({ code: 0, data: {} });
    const caught = await sendMedia({
      mediaBuffer: Buffer.from("49492a000800000000000000", "hex"),
      fileName: "scan.tif",
    }).catch((error: unknown) => error);
    expect(isChannelPartialDeliveryError(caught)).toBe(true);
    expect(caught).toBeInstanceOf(Error);
    expect(caught).toHaveProperty("message", "Feishu image send failed: no message_id returned");
    expect(caught).toHaveProperty("deliveryResult", { messageIds: [], visibleReplySent: true });
    expect(messageCreateMock).toHaveBeenCalledOnce();
  });

  it("rejects empty attachments before contacting Feishu", async () => {
    await expect(
      sendMedia({ mediaBuffer: Buffer.alloc(0), fileName: "empty.pdf" }),
    ).rejects.toThrow("Feishu attachments cannot be empty");
    expectNotCalled(imageCreateMock, fileCreateMock);
  });
  it("omits audio duration when probing fails", async () => {
    runFfprobeMock.mockRejectedValueOnce(new Error("ffprobe missing"));

    await sendMedia({ mediaBuffer: oggOpus, fileName: "reply.ogg" });

    expect(transcodeAudioMock).not.toHaveBeenCalled();
    expect(uploadData()).not.toHaveProperty("duration");
    expect(JSON.parse(messageData().content ?? "{}")).toEqual({ file_key: "file_key_1" });
  });

  it("uses msg_type=media for remote mp4 content even when the filename is generic", async () => {
    runFfprobeMock.mockResolvedValueOnce("6.789\n");
    loadWebMediaMock.mockResolvedValueOnce(webMedia("download", "video/mp4", "remote-video"));

    await sendMedia({ mediaUrl: "https://example.com/video" });

    expect(uploadData()).toMatchObject({ file_type: "mp4", duration: 6789 });
    expect(runFfprobeMock.mock.calls[0]![0].at(-1)).toMatch(/input\.mp4$/);
    expect(messageData().msg_type).toBe("media");
    expect(JSON.parse(messageData().content)).toEqual({
      file_key: "file_key_1",
      image_key: "image_key_1",
    });
    expect(imageCreateMock.mock.calls[0]![0].data.image).toEqual(videoCover);
  });

  it.each(["transcodes", "falls back"])("%s voice-intent Ogg Vorbis", async (outcome) => {
    const degraded = outcome === "falls back";
    loadWebMediaMock.mockResolvedValueOnce(vorbisMedia);
    if (degraded) {
      transcodeAudioMock.mockRejectedValueOnce(new Error("ffmpeg missing"));
    }
    const result = await sendMedia({
      mediaUrl: "https://example.com/reply.ogg",
      audioAsVoice: true,
    });
    expect(uploadData()).toMatchObject({
      file_type: degraded ? "stream" : "opus",
      file_name: degraded ? "reply.ogg" : "voice.ogg",
    });
    expect(uploadData().file).toEqual(degraded ? vorbisMedia.buffer : oggOpus);
    expect(messageData().msg_type).toBe(degraded ? "file" : "audio");
    expect(result.voiceIntentDegradedToFile).toBe(degraded ? true : undefined);
    expect(transcodeAudioMock).toHaveBeenCalledWith(
      expect.objectContaining({
        audioBuffer: vorbisMedia.buffer,
        inputFileName: "reply.ogg",
        maxDurationSeconds: MEDIA_FFMPEG_MAX_AUDIO_DURATION_SECS,
      }),
    );
  });

  it("uses the explicit filename for voice transcode eligibility", async () => {
    loadWebMediaMock.mockResolvedValueOnce(
      webMedia("voice.bin", "application/octet-stream", "audio-bytes"),
    );
    await sendMedia({
      mediaUrl: "/tmp/voice.bin",
      fileName: "voice.mp3",
      routingFileName: "voice.mp3",
      audioAsVoice: true,
    });
    expect(transcodeAudioMock).toHaveBeenCalledWith(
      expect.objectContaining({ inputFileName: "voice.mp3" }),
    );
    expect(uploadData()).toMatchObject({ file_type: "opus", file_name: "voice.ogg" });
    expect(messageData().msg_type).toBe("audio");
  });

  it("does not transcode voice media renamed away from audio by an explicit filename", async () => {
    loadWebMediaMock.mockResolvedValueOnce(
      webMedia("voice.mp3", "application/octet-stream", "audio-bytes"),
    );
    await sendMedia({
      mediaUrl: "/tmp/voice.mp3",
      fileName: "report.pdf",
      routingFileName: "report.pdf",
      audioAsVoice: true,
    });
    expect(transcodeAudioMock).not.toHaveBeenCalled();
    expect(uploadData()).toMatchObject({ file_type: "pdf", file_name: "report.pdf" });
    expect(messageData().msg_type).toBe("file");
  });

  it("keeps display-only names out of voice transcode eligibility", async () => {
    loadWebMediaMock.mockResolvedValueOnce(
      webMedia("voice.bin", "application/octet-stream", "audio-bytes"),
    );
    await sendMedia({ mediaUrl: "/tmp/voice.bin", fileName: "voice.mp3", audioAsVoice: true });
    expect(transcodeAudioMock).not.toHaveBeenCalled();
    expect(uploadData()).toMatchObject({ file_type: "stream", file_name: "voice.mp3" });
  });

  it("routes buffer media by routingFileName over the display name", async () => {
    await sendMedia({
      mediaBuffer: Buffer.from("generic bytes"),
      fileName: "archive.xls",
      routingFileName: "report.doc",
    });
    expect(uploadData()).toMatchObject({ file_type: "doc", file_name: "archive.xls" });
  });

  it("routes video into a topic reply", async () => {
    await sendMedia({
      mediaBuffer: Buffer.from("video"),
      fileName: "reply.mp4",
      replyToMessageId: "om_parent",
      replyInThread: true,
    });
    const [{ path, data }] = messageReplyMock.mock.calls[0]!;
    expect(path).toEqual({ message_id: "om_parent" });
    expect(data).toMatchObject({ msg_type: "media", reply_in_thread: true });
    expect(JSON.parse(data.content)).toEqual({
      file_key: "file_key_1",
      image_key: "image_key_1",
    });
  });

  it.each(["extraction", "empty", "oversized", "upload"])(
    "delivers video as a file when cover preparation fails: %s",
    async (failure) => {
      if (failure === "extraction") {
        runFfmpegMock.mockRejectedValueOnce(new Error("ffmpeg unavailable"));
      } else if (failure === "upload") {
        imageCreateMock.mockResolvedValueOnce({ code: 999, msg: "upload rejected" });
      } else {
        runFfmpegMock.mockImplementationOnce(async (args) => {
          await fs.writeFile(args.at(-1)!, Buffer.alloc(failure === "empty" ? 0 : 1024 * 1024 + 1));
          return "";
        });
      }
      resolveFeishuAccountMock.mockReturnValue({ ...account, config: { mediaMaxMb: 1 } });
      await sendMedia({ mediaBuffer: Buffer.from("video"), fileName: "clip.mp4" });
      expect(messageData().msg_type).toBe("file");
      expect(JSON.parse(messageData().content)).toEqual({ file_key: "file_key_1" });
      expect(uploadData().file).toEqual(Buffer.from("video"));
      if (failure !== "upload") {
        expect(imageCreateMock).not.toHaveBeenCalled();
      }
    },
  );

  it("delivers a file when the cover upload stalls", async () => {
    const started = createDeferred<void>();
    imageCreateMock.mockImplementationOnce(() => {
      started.resolve();
      return new Promise(() => {});
    });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const sending = sendMedia({ mediaBuffer: Buffer.from("video"), fileName: "clip.mp4" });
      await started.promise;
      await vi.advanceTimersByTimeAsync(5_000);
      await sending;
      expect(messageData().msg_type).toBe("file");
      expect(JSON.parse(messageData().content)).toEqual({ file_key: "file_key_1" });
    } finally {
      vi.useRealTimers();
    }
  });

  it("rechecks send authority after extracting a cover", async () => {
    const controller = new AbortController();
    runFfmpegMock.mockImplementationOnce(async (args) => {
      await fs.writeFile(args.at(-1)!, videoCover);
      controller.abort();
      return "";
    });
    await expect(
      withFeishuSendContext({ signal: controller.signal }, () =>
        sendMedia({ mediaBuffer: Buffer.from("video"), fileName: "clip.mp4" }),
      ),
    ).rejects.toThrow("Feishu sender retired");
    expectNotCalled(imageCreateMock, messageCreateMock, messageReplyMock);
  });

  it("passes mediaLocalRoots as localRoots to loadWebMedia for local paths (#27884)", async () => {
    loadWebMediaMock.mockResolvedValue(
      webMedia("报告—详情（2026）.pdf", "application/pdf", "local-file"),
    );

    const roots = ["/allowed/workspace", "/tmp/openclaw"];
    await sendMedia({ mediaUrl: "/allowed/workspace/file.pdf", mediaLocalRoots: roots });

    expectMediaLoad("/allowed/workspace/file.pdf", roots);
    expect(uploadData().file_name).toBe("报告—详情（2026）.pdf");
  });

  it("keeps approved workspace access authoritative over legacy access", async () => {
    const readFile = vi.fn(async () => Buffer.from("approved image"));
    const legacyReadFile = vi.fn(async () => Buffer.from("legacy image"));
    const localRoots = ["/approved/workspace"];
    const mediaAccess = { localRoots, workspaceDir: "/approved/workspace", readFile };
    await sendMedia({
      mediaUrl: "chart.png",
      mediaAccess,
      mediaLocalRoots: ["/legacy/workspace"],
      mediaReadFile: legacyReadFile,
    });
    expectMediaLoad("chart.png", localRoots, {
      readFile,
      hostReadCapability: true,
      workspaceDir: "/approved/workspace",
    });
  });

  it("rejects host readers without approved roots before any media dispatch", async () => {
    const readFile = vi.fn(async () => Buffer.from("unapproved image"));
    await expect(
      sendMedia({
        mediaUrl: "chart.png",
        mediaAccess: { readFile, workspaceDir: "/unapproved/workspace" },
      }),
    ).rejects.toThrow("Host media read requires explicit localRoots");
    expectNotCalled(loadWebMediaMock, readFile, fileCreateMock, imageCreateMock, messageCreateMock);
  });

  it("fails closed when media URL fetch is blocked", async () => {
    loadWebMediaMock.mockRejectedValueOnce(
      new Error("Blocked: resolves to private/internal IP address"),
    );

    await expect(sendMedia({ mediaUrl: "https://x/img", fileName: "voice.opus" })).rejects.toThrow(
      /private\/internal/i,
    );

    expectNotCalled(fileCreateMock, messageCreateMock);
  });

  it("rejects oversized message resource streams before saving the rest", async () => {
    messageResourceGetMock.mockResolvedValueOnce(
      resourceResponse([Buffer.alloc(4), Buffer.alloc(4)]),
    );
    await expect(downloadResource({ maxBytes: 7 })).rejects.toThrow(/Media exceeds/i);
  });

  it("rejects invalid file keys before calling feishu api", async () => {
    await expect(
      downloadResource({ fileKey: "x/../../bad", maxBytes: 30 * 1024 * 1024 }),
    ).rejects.toThrow("invalid file_key");

    expect(messageResourceGetMock).not.toHaveBeenCalled();
  });
});

describe("saveMessageResourceFeishu", () => {
  const httpStatusError = (status: number) =>
    Object.assign(new Error(`Request failed with status code ${status}`), {
      response: { status },
    });

  it("retries file resources as media after HTTP 502", async () => {
    const originalError = httpStatusError(502);
    messageResourceGetMock.mockRejectedValueOnce(originalError).mockResolvedValueOnce(
      resourceResponse("fake-ios-video-data", {
        "content-type": "video/mp4",
        "content-disposition": `attachment; filename="ios-video.mp4"`,
      }),
    );

    const result = await downloadResource();

    for (const [index, type] of ["file", "media"].entries()) {
      expect(resourceRequest(index)).toEqual({
        path: { message_id: "om_123", file_key: "file_v3_01abc123" },
        params: { type },
      });
    }
    expect(result).toMatchObject({
      size: "fake-ios-video-data".length,
      contentType: "video/mp4",
      id: expect.stringMatching(/^ios-video---[a-f0-9-]{36}\.mp4$/),
    });
  });

  it("rethrows the original HTTP 502 when the media retry fails", async () => {
    const originalError = httpStatusError(502);
    messageResourceGetMock
      .mockRejectedValueOnce(originalError)
      .mockRejectedValueOnce(new Error("media retry failed"));

    await expect(downloadResource()).rejects.toBe(originalError);

    expect(resourceRequest(0).params).toEqual({ type: "file" });
    expect(resourceRequest(1).params).toEqual({ type: "media" });
  });

  const latin1 = Buffer.from("武汉15座山.csv", "utf8").toString("latin1");
  it.each([
    [`attachment; filename="${latin1}"`, undefined, "武汉15座山"],
    [undefined, latin1, "武汉15座山"],
    ['attachment; filename="report; final.csv"', undefined, "report_final"],
    ["attachment; filename=\"a;b.csv\"; filename*=UTF-8''preferred.csv", undefined, "preferred"],
    ['attachment; filename="report; final.csv', undefined, "backup"],
  ])("saves the filename from %s / %s", async (disposition, originalFilename, base) => {
    const headers = disposition ? { "content-disposition": disposition } : undefined;
    messageResourceGetMock.mockResolvedValueOnce(resourceResponse("a,b\n1,2\n", headers));
    const result = await downloadResource({ originalFilename: originalFilename ?? "backup.csv" });
    expect(result.id).toMatch(new RegExp(`^${base}---[a-f0-9-]{36}\\.csv$`));
  });

  it("keeps the shipped 120-second media timeout for stalled stream bodies", async () => {
    vi.useFakeTimers();
    try {
      const { promise: readStarted, resolve: markReadStarted } = createDeferred<void>();
      const stalled = new Readable({
        read() {
          markReadStarted();
        },
      });
      messageResourceGetMock.mockResolvedValueOnce({
        getReadableStream: () => stalled,
        headers: { "content-type": "image/jpeg" },
      });
      const settled = vi.fn();
      const download = downloadResource({ type: "image" });
      const downloadSettled = download.then(settled, settled);
      try {
        await Promise.race([readStarted, download]);
        await vi.advanceTimersByTimeAsync(FEISHU_MEDIA_HTTP_TIMEOUT_MS - 1);
        expect(settled).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1);
        await expect(download).rejects.toMatchObject({
          name: "FeishuInboundMediaTimeoutError",
          message: `Feishu media download stalled: no data received for ${FEISHU_MEDIA_HTTP_TIMEOUT_MS}ms`,
        });
        expect(stalled.destroyed).toBe(true);
      } finally {
        stalled.destroy();
        await downloadSettled;
      }
    } finally {
      vi.useRealTimers();
    }
  });
});
