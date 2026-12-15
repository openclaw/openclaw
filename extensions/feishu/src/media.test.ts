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
type CfbEntry = { name: string; type: number; left?: number; right?: number; child?: number };
const cfbBuffer = (entries: CfbEntry[]) => {
  const buffer = Buffer.alloc(1536);
  Buffer.from("d0cf11e0a1b11ae1", "hex").copy(buffer, 0);
  buffer.writeUInt16LE(0x003e, 24);
  buffer.writeUInt16LE(3, 26);
  buffer.writeUInt16LE(0xfffe, 28);
  buffer.writeUInt16LE(9, 30);
  buffer.writeUInt16LE(6, 32);
  buffer.writeUInt32LE(1, 44);
  buffer.writeUInt32LE(0, 48);
  buffer.writeUInt32LE(4096, 56);
  buffer.writeUInt32LE(0xfffffffe, 60);
  buffer.writeUInt32LE(0xfffffffe, 68);
  buffer.writeUInt32LE(1, 76);
  for (let offset = 80; offset < 512; offset += 4) {
    buffer.writeUInt32LE(0xffffffff, offset);
  }
  buffer.writeUInt32LE(0xfffffffe, 1024);
  buffer.writeUInt32LE(0xfffffffd, 1028);
  for (let offset = 1032; offset < 1536; offset += 4) {
    buffer.writeUInt32LE(0xffffffff, offset);
  }
  entries.forEach((entry, index) => {
    const offset = 512 + index * 128;
    buffer.write(entry.name, offset, "utf16le");
    buffer.writeUInt16LE((entry.name.length + 1) * 2, offset + 64);
    buffer.writeUInt8(entry.type, offset + 66);
    buffer.writeUInt32LE(entry.left ?? 0xffffffff, offset + 68);
    buffer.writeUInt32LE(entry.right ?? 0xffffffff, offset + 72);
    buffer.writeUInt32LE(entry.child ?? 0xffffffff, offset + 76);
    buffer.writeUInt32LE(0xfffffffe, offset + 116);
  });
  return buffer;
};
const cfbOfficeBuffer = (streamName: string) =>
  cfbBuffer([
    { name: "Root Entry", type: 5, child: 1 },
    { name: streamName, type: 2 },
  ]);
const cfbV4OfficeBuffer = (streamName: string) => {
  const buffer = Buffer.alloc(12288);
  Buffer.from("d0cf11e0a1b11ae1", "hex").copy(buffer, 0);
  buffer.writeUInt16LE(0x003e, 24);
  buffer.writeUInt16LE(4, 26);
  buffer.writeUInt16LE(0xfffe, 28);
  buffer.writeUInt16LE(12, 30);
  buffer.writeUInt16LE(6, 32);
  buffer.writeUInt32LE(1, 40);
  buffer.writeUInt32LE(1, 44);
  buffer.writeUInt32LE(0, 48);
  buffer.writeUInt32LE(4096, 56);
  buffer.writeUInt32LE(0xfffffffe, 60);
  buffer.writeUInt32LE(0xfffffffe, 68);
  buffer.writeUInt32LE(1, 76);
  for (let offset = 80; offset < 512; offset += 4) {
    buffer.writeUInt32LE(0xffffffff, offset);
  }
  const entries: CfbEntry[] = [
    { name: "Root Entry", type: 5, child: 1 },
    { name: streamName, type: 2 },
  ];
  entries.forEach((entry, index) => {
    const offset = 4096 + index * 128;
    buffer.write(entry.name, offset, "utf16le");
    buffer.writeUInt16LE((entry.name.length + 1) * 2, offset + 64);
    buffer.writeUInt8(entry.type, offset + 66);
    buffer.writeUInt32LE(entry.left ?? 0xffffffff, offset + 68);
    buffer.writeUInt32LE(entry.right ?? 0xffffffff, offset + 72);
    buffer.writeUInt32LE(entry.child ?? 0xffffffff, offset + 76);
    buffer.writeUInt32LE(0xfffffffe, offset + 116);
  });
  buffer.writeUInt32LE(0xfffffffe, 8192);
  buffer.writeUInt32LE(0xfffffffd, 8196);
  for (let offset = 8200; offset < 12288; offset += 4) {
    buffer.writeUInt32LE(0xffffffff, offset);
  }
  return buffer;
};
const oggPage = (segment: string) => `OggS${"\0".repeat(22)}\x01${segment}`.padEnd(58, "\0");
const zipBytes = Buffer.from("504b0304140000000800000000000000000000000000000000", "hex");
const tarBytes = (() => {
  const buffer = Buffer.alloc(1024);
  buffer.write("ustar", 257);
  return buffer;
})();
const gzipBytes = Buffer.from("1f8b0800000000000000", "hex");
const exeBytes = Buffer.from("4d5a90000300000004000000ffff0000", "hex");
const mp3Bytes = Buffer.concat([Buffer.from([0xff, 0xfb, 0x90, 0x00]), Buffer.alloc(500)]);
const wavBytes = Buffer.from("524946462400000057415645666d7420", "hex");
const webmBytes = Buffer.from(
  "1a45dfa39f4286810142f7810142f2810442f381084282847765626d42878102",
  "hex",
);
const isoBmffBytes = (brand: string) =>
  Buffer.concat([
    Buffer.from("0000001866747970", "hex"),
    Buffer.from(brand.padEnd(4, " "), "latin1"),
    Buffer.alloc(8),
    Buffer.from(brand.padEnd(4, " "), "latin1"),
  ]);
const aviBytes = Buffer.from("5249464624000000415649204c495354", "hex");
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

  it("keeps detected PDF content out of the video upload path", async () => {
    loadWebMediaMock.mockResolvedValueOnce(
      webMedia("report.mp4", "application/pdf", "%PDF-1.7 document"),
    );

    await sendMedia({ mediaUrl: "/tmp/report.mp4", fileName: "report.pdf" });

    expect(uploadData()).toMatchObject({ file_type: "pdf", file_name: "report.pdf" });
    expect(messageData()).toMatchObject({ msg_type: "file" });
  });

  it.each([
    ["application/msword", "report.docx", "doc"],
    [
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      "report.docx",
      "doc",
    ],
    ["application/vnd.ms-excel", "report.xlsx", "xls"],
    ["application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", "report.xlsx", "xls"],
    ["application/vnd.ms-powerpoint", "report.pptx", "ppt"],
    [
      "application/vnd.openxmlformats-officedocument.presentationml.presentation",
      "report.pptx",
      "ppt",
    ],
  ] as const)(
    "keeps loader-reported Office content (%s) on its native upload type",
    async (contentType, fileName, fileType) => {
      loadWebMediaMock.mockResolvedValueOnce(webMedia("report.bin", contentType, "office-bytes"));

      await sendMedia({ mediaUrl: "/tmp/report.bin", fileName });

      expect(uploadData()).toMatchObject({ file_type: fileType, file_name: fileName });
      expect(messageData()).toMatchObject({ msg_type: "file" });
    },
  );

  it.each([
    ["WordDocument", "report.doc", "doc"],
    ["Workbook", "report.xls", "xls"],
    ["Book", "report.xls", "xls"],
    ["PowerPoint Document", "report.ppt", "ppt"],
  ] as const)(
    "keeps legacy Office CFB content (%s) staged as .bin on its native upload type",
    async (streamName, fileName, fileType) => {
      loadWebMediaMock.mockResolvedValueOnce({
        buffer: cfbOfficeBuffer(streamName),
        fileName: "report.bin",
        contentType: "application/x-cfb",
      });

      await sendMedia({ mediaUrl: "/tmp/report.bin", fileName });

      expect(uploadData()).toMatchObject({ file_type: fileType, file_name: fileName });
      expect(messageData()).toMatchObject({ msg_type: "file" });
    },
  );

  it("classifies CFB content by root streams, ignoring embedded Office objects", async () => {
    loadWebMediaMock.mockResolvedValueOnce({
      buffer: cfbBuffer([
        { name: "Root Entry", type: 5, child: 1 },
        { name: "Workbook", type: 2, right: 2 },
        { name: "Embedded", type: 1, child: 3 },
        { name: "WordDocument", type: 2 },
      ]),
      fileName: "report.bin",
      contentType: "application/x-cfb",
    });

    await sendMedia({ mediaUrl: "/tmp/report.bin", fileName: "report.xls" });

    expect(uploadData()).toMatchObject({ file_type: "xls", file_name: "report.xls" });
  });

  it.each([
    ["unknown CFB stream", cfbOfficeBuffer("__substg1.0_0037001F")],
    ["malformed CFB header", Buffer.from("d0cf11e0a1b11ae1", "hex")],
  ] as const)("keeps %s staged as .bin on the stream upload type", async (_label, buffer) => {
    loadWebMediaMock.mockResolvedValueOnce({
      buffer,
      fileName: "report.bin",
      contentType: "application/x-cfb",
    });

    await sendMedia({ mediaUrl: "/tmp/report.bin", fileName: "report.doc" });

    expect(uploadData()).toMatchObject({ file_type: "stream", file_name: "report.doc" });
    expect(messageData()).toMatchObject({ msg_type: "file" });
  });

  it("keeps version 4 legacy Office CFB content staged as .bin on its native upload type", async () => {
    loadWebMediaMock.mockResolvedValueOnce({
      buffer: cfbV4OfficeBuffer("WordDocument"),
      fileName: "report.bin",
      contentType: "application/x-cfb",
    });

    await sendMedia({ mediaUrl: "/tmp/report.bin", fileName: "report.doc" });

    expect(uploadData()).toMatchObject({ file_type: "doc", file_name: "report.doc" });
    expect(messageData()).toMatchObject({ msg_type: "file" });
  });

  it("rejects CFB allocation metadata that expands beyond the physical sectors", async () => {
    const buffer = cfbOfficeBuffer("WordDocument");
    for (let offset = 76; offset < 512; offset += 4) {
      buffer.writeUInt32LE(1, offset);
    }
    loadWebMediaMock.mockResolvedValueOnce({
      buffer,
      fileName: "report.bin",
      contentType: "application/x-cfb",
    });

    await sendMedia({ mediaUrl: "/tmp/report.bin", fileName: "report.doc" });

    expect(uploadData()).toMatchObject({ file_type: "stream", file_name: "report.doc" });
    expect(messageData()).toMatchObject({ msg_type: "file" });
  });

  it.each([
    ["voice.m4a", "audio/mp4", "voice.m4a"],
    ["voice.m4a", "audio/x-m4a", "demo.mp4"],
    ["book.m4b", "audio/mp4", "book.m4b"],
    ["download", "audio/mp4", "voice.m4a"],
    ["clip.mp4", "audio/mp4", "clip.mp4"],
  ] as const)(
    "keeps ambiguous M4A audio (%s, %s) out of the video upload path",
    async (sourceName, contentType, displayName) => {
      const isoBmff = Buffer.concat([
        Buffer.from("000000186674797069736f6d0000020069736f6d69736f32", "hex"),
        Buffer.from("audio-data"),
      ]);
      loadWebMediaMock.mockResolvedValueOnce({
        buffer: isoBmff,
        fileName: sourceName,
        contentType,
      });

      await sendMedia({ mediaUrl: `https://example.com/${sourceName}`, fileName: displayName });

      expect(uploadData()).toMatchObject({ file_type: "stream", file_name: displayName });
      expect(messageData()).toMatchObject({ msg_type: "file" });
      expect(runFfmpegMock).not.toHaveBeenCalled();
    },
  );

  it.each(["demo.mp4", "notes.txt", "report.pdf"])(
    "does not use the display name %s as the source type for unnamed URLs",
    async (displayName) => {
      loadWebMediaMock.mockResolvedValueOnce({
        buffer: Buffer.from("generic-download-bytes"),
        fileName: undefined,
        contentType: "application/octet-stream",
      });

      await sendMedia({ mediaUrl: "https://example.com/", fileName: displayName });

      expect(uploadData()).toMatchObject({ file_type: "stream", file_name: displayName });
      expect(messageData()).toMatchObject({ msg_type: "file" });
      expect(runFfmpegMock).not.toHaveBeenCalled();
    },
  );

  it("keeps a truncated CFB directory without a FAT entry on the stream upload type", async () => {
    const buffer = cfbOfficeBuffer("WordDocument");
    buffer.writeUInt32LE(0xffffffff, 76);
    loadWebMediaMock.mockResolvedValueOnce({
      buffer,
      fileName: "report.bin",
      contentType: "application/x-cfb",
    });

    await sendMedia({ mediaUrl: "/tmp/report.bin", fileName: "report.doc" });

    expect(uploadData()).toMatchObject({ file_type: "stream", file_name: "report.doc" });
    expect(messageData()).toMatchObject({ msg_type: "file" });
  });

  it.each([
    ["zip", zipBytes, "archive.mp4"],
    ["tar", tarBytes, "report.pdf"],
    ["gzip", gzipBytes, "report.docx"],
    ["exe", exeBytes, "clip.mp4"],
    ["webm", webmBytes, "clip.mp4"],
    ["mp3", mp3Bytes, "report.pdf"],
    ["wav", wavBytes, "report.docx"],
    ["zip with a legacy Office suffix", zipBytes, "report.doc"],
  ] as const)(
    "does not let the source suffix type sniffed %s content (%s)",
    async (_label, buffer, sourceName) => {
      loadWebMediaMock.mockResolvedValueOnce({
        buffer,
        fileName: sourceName,
        contentType: "application/octet-stream",
      });

      await sendMedia({ mediaUrl: `/tmp/${sourceName}` });

      expect(uploadData()).toMatchObject({ file_type: "stream", file_name: sourceName });
      expect(messageData()).toMatchObject({ msg_type: "file" });
      expect(runFfmpegMock).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["wav", wavBytes],
    ["M4A-brand ISO-BMFF", isoBmffBytes("M4A")],
    ["generic Ogg", Buffer.from(oggPage("\x05hello"), "latin1")],
  ] as const)(
    "keeps sniffed %s audio named clip.mp4 out of the video upload path",
    async (_label, buffer) => {
      loadWebMediaMock.mockResolvedValueOnce({
        buffer,
        fileName: "clip.mp4",
        contentType: "application/octet-stream",
      });

      await sendMedia({ mediaUrl: "/tmp/clip.mp4" });

      expect(uploadData()).toMatchObject({ file_type: "stream", file_name: "clip.mp4" });
      expect(messageData()).toMatchObject({ msg_type: "file" });
      expect(runFfmpegMock).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["sniffed QuickTime", isoBmffBytes("qt"), "voice.m4a", "audio/mp4"],
    ["sniffed AVI", aviBytes, "book.m4b", "audio/mp4"],
    ["loader-reported QuickTime", isoBmffBytes("isom"), "voice.m4a", "video/quicktime"],
  ] as const)(
    "lets explicit video (%s) past the M4A audio guard",
    async (_label, buffer, sourceName, contentType) => {
      loadWebMediaMock.mockResolvedValueOnce({ buffer, fileName: sourceName, contentType });

      await sendMedia({ mediaUrl: `/tmp/${sourceName}` });

      expect(uploadData()).toMatchObject({ file_type: "mp4", file_name: sourceName });
      expect(messageData()).toMatchObject({ msg_type: "media" });
    },
  );

  it.each([
    ["sniffed video/x-m4v", isoBmffBytes("M4V"), "download", "video/x-m4v"],
    [
      ".m4v source suffix",
      Buffer.from("generic-video-bytes"),
      "clip.m4v",
      "application/octet-stream",
    ],
  ] as const)(
    "routes M4V video (%s) to the media upload path",
    async (_label, buffer, sourceName, contentType) => {
      loadWebMediaMock.mockResolvedValueOnce({ buffer, fileName: sourceName, contentType });

      await sendMedia({ mediaUrl: `/tmp/${sourceName}` });

      expect(uploadData()).toMatchObject({ file_type: "mp4", file_name: sourceName });
      expect(messageData()).toMatchObject({ msg_type: "media" });
    },
  );

  it.each([
    ["report.docx", "doc"],
    ["report.xlsx", "xls"],
    ["report.pptx", "ppt"],
    ["report.docm", "doc"],
  ] as const)(
    "keeps zip-sniffed OOXML content named %s on its native upload type",
    async (sourceName, fileType) => {
      loadWebMediaMock.mockResolvedValueOnce({
        buffer: zipBytes,
        fileName: sourceName,
        contentType: "application/zip",
      });

      await sendMedia({ mediaUrl: `/tmp/${sourceName}` });

      expect(uploadData()).toMatchObject({ file_type: fileType, file_name: sourceName });
      expect(messageData()).toMatchObject({ msg_type: "file" });
    },
  );

  it.each([
    ["report.doc", "doc"],
    ["report.docx", "stream"],
  ] as const)(
    "classifies unrecognized CFB content named %s as %s",
    async (sourceName, fileType) => {
      loadWebMediaMock.mockResolvedValueOnce({
        buffer: cfbOfficeBuffer("__substg1.0_0037001F"),
        fileName: sourceName,
        contentType: "application/x-cfb",
      });

      await sendMedia({ mediaUrl: `/tmp/${sourceName}` });

      expect(uploadData()).toMatchObject({ file_type: fileType, file_name: sourceName });
      expect(messageData()).toMatchObject({ msg_type: "file" });
    },
  );

  it.each([
    ["leading-newline PDF", Buffer.from("\n%PDF-1.7 document"), "report.pdf", "pdf"],
    ["generic bytes", Buffer.from("generic-download-bytes"), "report.docx", "doc"],
  ] as const)(
    "keeps the suffix fallback for %s when sniffing is inconclusive",
    async (_label, buffer, sourceName, fileType) => {
      loadWebMediaMock.mockResolvedValueOnce({
        buffer,
        fileName: sourceName,
        contentType: "application/octet-stream",
      });

      await sendMedia({ mediaUrl: `/tmp/${sourceName}` });

      expect(uploadData()).toMatchObject({ file_type: fileType, file_name: sourceName });
      expect(messageData()).toMatchObject({ msg_type: "file" });
    },
  );

  it.each([
    ["application/vnd.ms-word.template.macroenabled.12", "report.dotm", "doc"],
    ["application/vnd.ms-excel.template.macroenabled.12", "report.xltm", "xls"],
    ["application/vnd.ms-excel.sheet.binary.macroenabled.12", "report.xlsb", "xls"],
    ["application/vnd.ms-powerpoint.slideshow.macroenabled.12", "report.ppsm", "ppt"],
    ["application/vnd.ms-powerpoint.template.macroenabled.12", "report.potm", "ppt"],
  ] as const)(
    "keeps Office variant content (%s) staged as .bin on its native upload type",
    async (contentType, fileName, fileType) => {
      loadWebMediaMock.mockResolvedValueOnce(webMedia("report.bin", contentType, "office-bytes"));

      await sendMedia({ mediaUrl: "/tmp/report.bin", fileName });

      expect(uploadData()).toMatchObject({ file_type: fileType, file_name: fileName });
      expect(messageData()).toMatchObject({ msg_type: "file" });
    },
  );

  it.each([
    [".docm", "doc"],
    [".dotx", "doc"],
    [".dotm", "doc"],
    [".xlsm", "xls"],
    [".xltx", "xls"],
    [".xltm", "xls"],
    [".xlsb", "xls"],
    [".pptm", "ppt"],
    [".ppsx", "ppt"],
    [".ppsm", "ppt"],
    [".potx", "ppt"],
    [".potm", "ppt"],
  ] as const)("types generic %s sources as %s by suffix", async (ext, fileType) => {
    const sourceName = `report${ext}`;
    loadWebMediaMock.mockResolvedValueOnce({
      buffer: Buffer.from("generic-download-bytes"),
      fileName: sourceName,
      contentType: "application/octet-stream",
    });

    await sendMedia({ mediaUrl: `/tmp/${sourceName}` });

    expect(uploadData()).toMatchObject({ file_type: fileType, file_name: sourceName });
    expect(messageData()).toMatchObject({ msg_type: "file" });
  });

  it.each([
    [
      "directory sector also listed as a FAT sector",
      () => {
        const buffer = cfbOfficeBuffer("WordDocument");
        buffer.writeUInt32LE(2, 44);
        buffer.writeUInt32LE(0, 80);
        return buffer;
      },
    ],
    [
      "DIFAT sector also listed as a FAT sector",
      () => {
        const difat = Buffer.alloc(512, 0xff);
        difat.writeUInt32LE(0xfffffffe, 508);
        const buffer = Buffer.concat([cfbOfficeBuffer("WordDocument"), difat]);
        buffer.writeUInt32LE(2, 68);
        buffer.writeUInt32LE(2, 80);
        return buffer;
      },
    ],
    [
      "DIFAT sector also used as a directory sector",
      () => {
        const buffer = Buffer.concat([cfbOfficeBuffer("WordDocument"), Buffer.alloc(512, 0xff)]);
        buffer.writeUInt32LE(2, 68);
        buffer.writeUInt32LE(2, 1024);
        buffer.writeUInt32LE(0xfffffffe, 1032);
        return buffer;
      },
    ],
    [
      "DIFAT entries expanding beyond the physical sectors",
      () => {
        const difat = Buffer.alloc(512);
        for (let offset = 0; offset < 508; offset += 4) {
          difat.writeUInt32LE(1, offset);
        }
        difat.writeUInt32LE(0xfffffffe, 508);
        const buffer = Buffer.concat([cfbOfficeBuffer("WordDocument"), difat]);
        buffer.writeUInt32LE(2, 68);
        return buffer;
      },
    ],
    [
      "root child pointing at the root entry",
      () =>
        cfbBuffer([
          { name: "Root Entry", type: 5, child: 0, right: 1 },
          { name: "WordDocument", type: 2 },
        ]),
    ],
    [
      "sibling link pointing at the root entry",
      () =>
        cfbBuffer([
          { name: "Root Entry", type: 5, child: 1 },
          { name: "WordDocument", type: 2, right: 0 },
        ]),
    ],
    [
      "intermediate directory entry with an invalid type",
      () =>
        cfbBuffer([
          { name: "Root Entry", type: 5, child: 1 },
          { name: "Other", type: 3, right: 2 },
          { name: "WordDocument", type: 2 },
        ]),
    ],
    [
      "stream name without a NUL terminator",
      () => {
        const buffer = cfbOfficeBuffer("WordDocument");
        buffer.writeUInt16LE(0x58, 512 + 128 + 24);
        return buffer;
      },
    ],
    ["stream name with a leading space", () => cfbOfficeBuffer(" WordDocument")],
    ["stream name with a trailing space", () => cfbOfficeBuffer("WordDocument ")],
  ] as const)(
    "keeps malformed CFB content (%s) on the stream upload type",
    async (_label, build) => {
      loadWebMediaMock.mockResolvedValueOnce({
        buffer: build(),
        fileName: "report.bin",
        contentType: "application/x-cfb",
      });

      await sendMedia({ mediaUrl: "/tmp/report.bin", fileName: "report.doc" });

      expect(uploadData()).toMatchObject({ file_type: "stream", file_name: "report.doc" });
      expect(messageData()).toMatchObject({ msg_type: "file" });
    },
  );

  it("matches CFB stream names case-insensitively", async () => {
    loadWebMediaMock.mockResolvedValueOnce({
      buffer: cfbOfficeBuffer("worddocument"),
      fileName: "report.bin",
      contentType: "application/x-cfb",
    });

    await sendMedia({ mediaUrl: "/tmp/report.bin", fileName: "report.doc" });

    expect(uploadData()).toMatchObject({ file_type: "doc", file_name: "report.doc" });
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
