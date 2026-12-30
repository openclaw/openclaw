import fs from "node:fs/promises";
import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createNoisyPngBuffer, createSolidPngBuffer } from "../../test/helpers/image-fixtures.js";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { detectAndLoadPromptImages } from "../agents/embedded-agent-runner/run/images.js";
import { parseSessionPendingInputMessage } from "../config/sessions/session-pending-input-value.js";
import { SessionMutationAuthorizationChangedError } from "./session-mutation-authorization-error.js";

const saveMediaBufferMock = vi.hoisted(() =>
  vi.fn(async (_buffer: Buffer, mime?: string, _subdir?: string) => ({
    id: `fake-id-${Math.random().toString(36).slice(2, 10)}`,
    path: `/tmp/openclaw-test-media/inbound/fake.${mime?.split("/")[1] ?? "bin"}`,
    size: 0,
    contentType: mime,
  })),
);
const deleteMediaBufferMock = vi.hoisted(() =>
  vi.fn(async (_id: string, _subdir?: string) => undefined),
);
const probeMediaFilesWithinBudgetMock = vi.hoisted(() =>
  vi.fn(async (inputs: readonly unknown[]) => inputs.map(() => ({}))),
);

vi.mock("../media/store.js", async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  return {
    ...actual,
    saveMediaBuffer: saveMediaBufferMock,
    deleteMediaBuffer: deleteMediaBufferMock,
  };
});
vi.mock("../media/media-probe.js", () => ({
  probeMediaFilesWithinBudget: probeMediaFilesWithinBudgetMock,
}));

import { MAX_AUDIO_BYTES, MAX_IMAGE_BYTES } from "@openclaw/media-core/constants";
import {
  DEFAULT_WORKER_PENDING_BYTES,
  getWorkerComputeCapacity,
} from "../infra/worker-task-capacity.js";
import { WorkerTaskPool } from "../infra/worker-task-pool.js";
import {
  canonicalizePersistedUserMessageMedia,
  readPersistedMediaFacts,
} from "../media/media-facts.js";
import {
  buildPersistedUserTurnMediaInputsFromFields,
  buildPersistedUserTurnMessage,
} from "../sessions/user-turn-transcript.message.js";
import { resolveChatAttachmentPolicy } from "./chat-attachment-policy.js";
import {
  type ChatAttachment,
  discardPreparedInboundMedia,
  initialRecordingError,
  MediaOffloadError,
  parseMessageWithAttachments,
  persistInboundImagesForTranscript,
  stripImageMediaMarkers,
} from "./chat-attachments.js";
import { sanitizeChatHistoryMessages } from "./chat-display-projection.sanitize.js";
import {
  initialAudioInspection,
  normalizeRpcAttachmentsToChatAttachments,
} from "./server-methods/attachment-normalize.js";

const PNG_1x1 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/woAAn8B9FD5fHAAAAAASUVORK5CYII=";
const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const GENERIC_MP4 = Buffer.from(
  "0000001c6674797069736f6d0000020069736f6d69736f326d70343100000008",
  "hex",
).toString("base64");

function pngAttachment(overrides: Partial<ChatAttachment> = {}): ChatAttachment {
  return {
    type: "image",
    mimeType: "image/png",
    fileName: "dot.png",
    content: PNG_1x1,
    ...overrides,
  };
}

function pdfAttachment(overrides: Partial<ChatAttachment> = {}): ChatAttachment {
  return {
    type: "file",
    mimeType: "application/pdf",
    fileName: "report.pdf",
    content: Buffer.from("%PDF-1.4\n").toString("base64"),
    ...overrides,
  };
}

function savedMedia(id: string, contentType: string, size: number) {
  return { id, path: `/media/inbound/${id}`, size, contentType };
}

function boundedImageFixture(kind: string): Buffer {
  const fixedHeaders: Record<string, string> = {
    gif:
      "47494638396120001000800000000000ffffff" +
      "21f90400000000002c0000000001000100000202440100".repeat(2) +
      "3b",
    webp: "52494646b8d4010057454250565038200a0000000000009d012a20001000",
    "webp-lossless": "52494646b8d40100574542505650384c0a0000002f1fc00300000000000000",
    "webp-extended": "52494646b8d4010057454250565038580a000000000000001f00000f0000",
  };
  const exif = "ffe1002245786966000049492a0008000000010012010300010000000600000000000000";
  const orientation =
    kind === "jpeg-large-exif"
      ? "ffe1ea6245786966000049492a0042ea0000" +
        "00".repeat(59_962) +
        exif.slice(36) +
        "00".repeat(6)
      : kind === "jpeg-rotated" || kind === "jpeg-fallback"
        ? exif
        : "";
  const app2 = kind === "jpeg-fallback" ? ("ffe2ea62" + "00".repeat(60_000)).repeat(5) : "";
  const frame = kind === "jpeg-progressive" ? "ffc2" : "ffc0";
  const header = Buffer.from(
    fixedHeaders[kind] ??
      `ffd8${app2}${frame}000b080010002001011100${orientation}ffda0008010100003f00`,
    "hex",
  );

  return Buffer.concat([header, Buffer.alloc(Math.max(0, 120_000 - header.length))]);
}

function persist(
  media: Pick<Awaited<ReturnType<typeof parseMessageWithAttachments>>, "images" | "offloadedRefs">,
  options: Partial<
    Pick<Parameters<typeof persistInboundImagesForTranscript>[0], "log" | "assertCurrent">
  > = {},
) {
  return persistInboundImagesForTranscript({
    ...media,
    log: { warn: vi.fn() },
    logContext: "chat.send",
    ...options,
  });
}

beforeEach(() => {
  saveMediaBufferMock.mockClear();
  deleteMediaBufferMock.mockClear();
  probeMediaFilesWithinBudgetMock.mockReset();
  probeMediaFilesWithinBudgetMock.mockImplementation(async (inputs: readonly unknown[]) =>
    inputs.map(() => ({})),
  );
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("discardPreparedInboundMedia", () => {
  it("deletes only the managed inbound id and reports cleanup failures", async () => {
    const error = new Error("unlink denied");
    deleteMediaBufferMock.mockRejectedValueOnce(error);
    const warn = vi.fn();
    const prepared = { id: "managed-id", path: "/external/user-owned.png" };

    await expect(discardPreparedInboundMedia([prepared], { warn })).resolves.toBeUndefined();

    expect(deleteMediaBufferMock).toHaveBeenCalledExactlyOnceWith("managed-id", "inbound");
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining("failed to discard prepared inbound media managed-id: unlink denied"),
    );
  });
});

describe("composer attachment origin", () => {
  it.each([
    { origin: "paste", expected: "paste" },
    { origin: "file", expected: "file" },
    { origin: "clipboard", expected: undefined },
  ])(
    "retains bounded origin $origin through transcript and history without changing content",
    async ({ origin, expected }) => {
      const bytes = Buffer.from("First line\nSecond line\n", "utf8");
      const fileName = "pasted-text-123.txt";
      saveMediaBufferMock.mockResolvedValueOnce(
        savedMedia("pasted-text-123.txt", "text/plain", bytes.length),
      );
      const attachments = [
        { mimeType: "text/plain", fileName, origin, content: bytes.toString("base64") },
      ];
      const parsed = await parseMessageWithAttachments(
        "Read this",
        normalizeRpcAttachmentsToChatAttachments(attachments),
      );
      const persisted = await persist(parsed);
      const message = buildPersistedUserTurnMessage({
        text: "Read this",
        media: persisted.entries.map((entry) => entry.fact),
      });
      const canonical = canonicalizePersistedUserMessageMedia(message).message;
      const recovered = buildPersistedUserTurnMediaInputsFromFields(canonical);
      const history = expectDefined(
        asOptionalRecord(sanitizeChatHistoryMessages([canonical])[0]),
        "projected history message",
      );
      for (const fact of [parsed.media[0], recovered[0], readPersistedMediaFacts(history)?.[0]]) {
        if (expected === undefined) {
          expect(fact).not.toHaveProperty("origin");
        } else {
          expect(fact).toHaveProperty("origin", expected);
        }
      }
      expect(history).toMatchObject({ role: "user", content: "Read this" });
      expect(recovered[0]).toMatchObject({
        fileName,
        contentType: "text/plain",
        sizeBytes: bytes.length,
      });
    },
  );
});

it.each([
  String.raw`text/csv; charset=utf-8; HEADER="Abse\nt"`,
  'text/csv; name=Q4-12".csv; header=absent',
])("retains an explicit headerless CSV declaration in chat history for %s", async (mimeType) => {
  const fileName = "names.csv";
  const bytes = Buffer.from("Alice,42\nBob,17");
  saveMediaBufferMock.mockResolvedValueOnce(savedMedia(fileName, "text/csv", bytes.length));
  const parsed = await parseMessageWithAttachments("Read this", [
    {
      mimeType,
      fileName,
      content: bytes.toString("base64"),
    },
  ]);
  const persisted = await persist(parsed);
  const message = buildPersistedUserTurnMessage({
    text: "Read this",
    media: persisted.entries.map((entry) => entry.fact),
  });
  const history = expectDefined(
    asOptionalRecord(sanitizeChatHistoryMessages([message])[0]),
    "projected history message",
  );
  expect(readPersistedMediaFacts(history)?.[0]).toMatchObject({
    fileName,
    contentType: "text/csv; header=absent",
  });
});

describe("persistInboundImagesForTranscript", () => {
  it.each([
    ["inline", 32, 16],
    ["worker", 32, 16],
    ["offloaded", 32, 16],
    ["unreadable", undefined, undefined],
    ["mime-hint", 40, 30],
    ["bounded-jpeg", 32, 16],
    ["bounded-jpeg-progressive", 32, 16],
    ["bounded-jpeg-rotated", 16, 32],
    ["bounded-jpeg-large-exif", 16, 32],
    ["jpeg-fallback", 16, 32],
    ["bounded-gif", 32, 16],
    ["bounded-webp", 32, 16],
    ["bounded-webp-lossless", 32, 16],
    ["bounded-webp-extended", 32, 16],
  ] as const)(
    "persists byte-authoritative dimensions for %s images",
    async (kind, width, height) => {
      let bytes = createNoisyPngBuffer(32, 16);
      const format = kind.startsWith("bounded-")
        ? kind.slice(8).split("-")[0]
        : kind === "jpeg-fallback"
          ? "jpeg"
          : "png";
      const mimeType = `image/${format}`;
      const fileName = `upload.${format}`;
      if (format !== "png") {
        bytes = boundedImageFixture(kind.replace("bounded-", ""));
      } else if (kind === "offloaded" || kind === "worker") {
        bytes = Buffer.concat([bytes, Buffer.alloc(kind === "worker" ? 1_900_000 : 2_000_000)]);
      } else if (kind === "mime-hint") {
        bytes = Buffer.alloc(70);
        bytes.set(Buffer.from("ffd8e00032", "hex"));
        bytes.set(Buffer.from("ffc0000b08001e0028", "hex"), 53);
      } else if (kind === "unreadable") {
        bytes = Buffer.from("89504e470d0a1a0a0000000000000000", "hex");
      }
      const supplied = { width: 999, height: 777 };
      const base64 = bytes.toString("base64");
      const from = vi.spyOn(Buffer, "from");
      const parsed = await parseMessageWithAttachments(
        "Inspect",
        normalizeRpcAttachmentsToChatAttachments([
          pngAttachment({
            fileName,
            mimeType,
            content: `data:${mimeType};base64,${base64}`,
            ...(kind === "inline" ? {} : supplied),
          }),
        ]),
        { supportsImages: kind !== "unreadable" },
      );
      const storage = kind === "offloaded" || kind === "unreadable" ? "offloaded" : "inline";
      expect(parsed.imageOrder).toEqual([storage]);
      if (
        kind === "inline" ||
        kind === "worker" ||
        kind === "offloaded" ||
        kind.startsWith("bounded-")
      ) {
        expect(from).not.toHaveBeenCalledWith(base64, "base64");
      }
      const persisted = await persist(parsed);
      const message = buildPersistedUserTurnMessage({
        text: "Inspect",
        media: persisted.entries.map((entry) => entry.fact),
      });
      const recovered = readPersistedMediaFacts(message)?.[0];
      expect(recovered).toMatchObject({ kind: "image", fileName, contentType: mimeType });
      expect([recovered?.width, recovered?.height]).toEqual([width, height]);
      expect(saveMediaBufferMock.mock.calls[0]?.[0]?.equals(bytes), "saved image bytes").toBe(true);
    },
  );

  it.each(["authorization", "disk"])("preserves %s upload failure semantics", async (failure) => {
    const error =
      failure === "authorization"
        ? new SessionMutationAuthorizationChangedError({
            code: "FORBIDDEN",
            message: "File and image uploads are disabled",
            details: { code: "UPLOADS_DISABLED" },
          })
        : new Error("disk unavailable");
    saveMediaBufferMock.mockRejectedValueOnce(error);
    const warn = vi.fn();
    const result = persist(
      {
        images: [{ type: "image", data: PNG_1x1, mimeType: "image/png" }],
        offloadedRefs: [],
      },
      { log: { warn }, assertCurrent: () => {} },
    );
    if (failure === "authorization") {
      await expect(result).rejects.toBe(error);
      expect(warn).not.toHaveBeenCalled();
    } else {
      await expect(result).resolves.toEqual({ entries: [], omission: "inline-image-save-failed" });
      expect(warn).toHaveBeenCalledWith(expect.stringContaining(error.message));
    }
  });

  it("preserves video upload evidence across transcript storage and reload", async () => {
    saveMediaBufferMock.mockResolvedValueOnce(savedMedia("video", "video/mp4", 100));
    const parsed = await parseMessageWithAttachments("Watch", [
      { fileName: "video.mp4", mimeType: "video/mp4", content: GENERIC_MP4 },
    ]);
    const result = await persist(parsed);
    const message = buildPersistedUserTurnMessage({
      text: "Watch",
      media: result.entries.map((entry) => entry.fact),
    });
    const canonical = canonicalizePersistedUserMessageMedia(message).message;
    const recovered = buildPersistedUserTurnMediaInputsFromFields(
      parseSessionPendingInputMessage(JSON.stringify(canonical)),
    );
    expect(recovered[0]).toMatchObject({ kind: "video", directUpload: true });
  });

  it("preserves original mixed-media order in claim-only transcript facts", async () => {
    const fileName = "bands café 雪 🦞.png";
    saveMediaBufferMock.mockResolvedValueOnce(savedMedia("video", "video/mp4", 100));
    const parsed = await parseMessageWithAttachments("Compare these", [
      { fileName: "video.mp4", mimeType: "video/mp4", content: GENERIC_MP4, durationMs: 2_000 },
      pngAttachment({ fileName }),
    ]);
    saveMediaBufferMock.mockResolvedValueOnce(savedMedia("inline", "image/png", 5));

    const result = await persist({
      images: parsed.images,
      offloadedRefs: [
        { ...parsed.offloadedRefs[0]!, mediaRef: "https://signed.example/private-video" },
      ],
    });

    expect(result.entries.map((entry) => entry.sourceIndex)).toEqual([0, 1]);
    expect(result.entries.map((entry) => entry.fact)).toEqual([
      {
        url: "media://inbound/video",
        contentType: "video/mp4",
        kind: "video",
        fileName: "video.mp4",
        sizeBytes: Buffer.from(GENERIC_MP4, "base64").length,
        durationMs: 2_000,
        hydrationSuppressed: true,
      },
      {
        url: "media://inbound/inline",
        contentType: "image/png",
        kind: "image",
        fileName,
        sizeBytes: 5,
        width: 1,
        height: 1,
      },
    ]);
    expect(result.omission).toBe("none");
  });
});

describe("parseMessageWithAttachments", () => {
  it("serializes warm inline images identically to cold historical images", async () => {
    const workspaceDir = tempDirs.make("openclaw-warm-image-");
    const imagePath = path.join(workspaceDir, "photo.png");
    const bytes = createSolidPngBuffer(2, 1, { r: 12, g: 34, b: 56 });
    await fs.writeFile(imagePath, bytes);
    const warm = await parseMessageWithAttachments("inspect", [
      pngAttachment({ fileName: "photo.png", content: bytes.toString("base64") }),
    ]);
    const cold = await detectAndLoadPromptImages({
      prompt: "",
      workspaceDir,
      workspaceOnly: true,
      model: { input: ["text", "image"] },
      media: [{ path: imagePath, contentType: "image/png" }],
    });
    expect(warm.images).toEqual([
      { type: "image", data: bytes.toString("base64"), mimeType: "image/png" },
    ]);
    expect(JSON.stringify(warm.images)).toBe(JSON.stringify(cold.images));
  });

  it("keeps mixed image/PDF markers in normal and image-stripped routing order", async () => {
    const bigPng = Buffer.alloc(2_100_000);
    bigPng.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
    const parsed = await parseMessageWithAttachments("x", [
      pdfAttachment(),
      pngAttachment(),
      pngAttachment({ fileName: "big.png", content: bigPng.toString("base64") }),
    ]);
    expect(parsed).toMatchObject({
      images: [{ type: "image", mimeType: "image/png" }],
      offloadedRefs: [
        { mimeType: "application/pdf", sourceIndex: 0 },
        { mimeType: "image/png", sourceIndex: 2 },
      ],
      imageOrder: ["inline", "offloaded"],
    });
    const pdfRef = expectDefined(parsed.offloadedRefs[0], "offloaded PDF ref");
    const imageRef = expectDefined(parsed.offloadedRefs[1], "offloaded image ref");
    expect(parsed.message).toBe(
      `x\n[media attached: ${pdfRef.mediaRef}]\n[media attached: ${imageRef.mediaRef}]`,
    );
    expect(stripImageMediaMarkers(parsed.message, parsed.offloadedRefs)).toBe(
      `x\n[media attached: ${pdfRef.mediaRef}]`,
    );
  });
});

describe("parseMessageWithAttachments validation errors", () => {
  it.each([
    ["empty string", { content: "" }, {}, "empty-payload"],
    ["empty typed array", { content: new Uint8Array(0) }, {}, "empty-payload"],
    ["empty array buffer", { content: new ArrayBuffer(0) }, {}, "empty-payload"],
    [
      "empty source",
      { source: { type: "base64", media_type: "application/pdf", data: "" } },
      {},
      "empty-payload",
    ],
    [
      "ZIP disguised as PNG",
      pngAttachment({ content: "UEsDBHppcC1hcmNoaXZlLWJ5dGVz" }),
      { acceptNonImage: false },
      "unsupported-non-image",
    ],
    ["inline images disabled", pngAttachment(), { supportsInlineImages: false }, "text-only-image"],
  ] as const)("rejects %s without writing media", async (_name, attachment, options, reason) => {
    const caught = await parseMessageWithAttachments(
      "x",
      normalizeRpcAttachmentsToChatAttachments([attachment]),
      options,
    ).catch((error: unknown) => error);
    expect(caught).toMatchObject({ name: "UnsupportedAttachmentError", reason });
    expect(saveMediaBufferMock).not.toHaveBeenCalled();
  });

  it("continues to omit RPC attachments without recognized content", () => {
    expect(
      normalizeRpcAttachmentsToChatAttachments([
        { content: undefined },
        { content: null },
        { mimeType: "image/png" },
        { source: { type: "base64", media_type: "application/pdf", data: null } },
      ]),
    ).toEqual([]);
  });

  it.each([
    [
      "audio",
      "audio/mpeg",
      "voice.mp3",
      Buffer.from([0xff, 0xfb, 0x90, 0x00]).toString("base64"),
      "audio/mpeg",
    ],
    ["video", "audio/aac", "clip.mp4", GENERIC_MP4, "video/mp4"],
  ])(
    "surfaces structured inbound %s facts %#",
    async (kind, mimeType, fileName, content, expectedMimeType) => {
      const durationMs = kind === "audio" ? 2345 : 1500;
      if (kind === "audio") {
        probeMediaFilesWithinBudgetMock.mockResolvedValueOnce([{ durationMs }]);
      }
      const parsed = await parseMessageWithAttachments(
        "play this",
        [{ type: kind, mimeType, fileName, content, durationMs: 1_500 }],
        { supportsInlineImages: false },
      );

      expect(parsed.offloadedRefs).toMatchObject([
        {
          kind,
          mimeType: expectedMimeType,
          label: fileName,
          durationMs,
          mediaRef: expect.stringMatching(/^media:\/\/inbound\//u),
        },
      ]);
      expect(parsed.media[0]).toMatchObject({ kind, contentType: expectedMimeType, durationMs });
    },
  );

  it("caps text-only image offloads", async () => {
    const attachments = Array.from({ length: 11 }, (_, index) =>
      pngAttachment({ fileName: `dot-${index}.png` }),
    );
    const parsed = await parseMessageWithAttachments("see these", attachments, {
      supportsImages: false,
    });
    expect(parsed.images).toHaveLength(0);
    expect(parsed.offloadedRefs).toHaveLength(10);
    expect(parsed.imageOrder).toHaveLength(10);
    expect(parsed.message.match(/\[media attached: media:\/\/inbound\//g)).toHaveLength(10);
    expect(parsed.message).toContain(
      "[image attachment omitted: text-only attachment limit reached]",
    );
    expect(stripImageMediaMarkers(parsed.message, parsed.offloadedRefs)).toBe(
      "see these\n[image attachment omitted: text-only attachment limit reached]",
    );
  });

  it("accepts only byte-confirmed images for a model that reads them before saving anything", async () => {
    const imagesForModelOnly = { refusal: "images only" };
    const untyped = pngAttachment({ fileName: "shot", mimeType: "application/octet-stream" });
    const mislabeled = pngAttachment({ fileName: "shot.txt", mimeType: "text/plain" });
    const parsed = await parseMessageWithAttachments(
      "see",
      [pngAttachment(), untyped, mislabeled],
      { imagesForModelOnly },
    );
    expect(parsed.images).toHaveLength(3);
    expect(parsed.offloadedRefs).toEqual([]);
    probeMediaFilesWithinBudgetMock.mockClear();

    const text = Buffer.from("plain notes").toString("base64");
    const offloadSized = pngAttachment({
      content: Buffer.concat([Buffer.from(PNG_1x1, "base64"), Buffer.alloc(2_100_000)]).toString(
        "base64",
      ),
    });
    const png = Buffer.from(PNG_1x1, "base64");
    const padded = Buffer.concat([png, Buffer.alloc(9001 + ((4 - ((png.length + 9001) % 3)) % 3))]);
    const encoded = padded.toString("base64");
    const offCanonical = pngAttachment({ content: `${encoded.slice(0, -3)}B==` });
    for (const [attachments, options] of [
      [[offCanonical], {}],
      [[offloadSized, pdfAttachment()], {}],
      [[pngAttachment({ content: text, mimeType: "application/octet-stream" })], {}],
      [[pngAttachment({ fileName: "notes.txt", content: text, mimeType: "text/plain" })], {}],
      [[pngAttachment(), pdfAttachment()], {}],
      [[pngAttachment()], { supportsImages: false }],
      [[{ type: "video", videoUploadId: "upload-1" }], { claimVideo: vi.fn() }],
    ] as const) {
      await expect(
        parseMessageWithAttachments("see", [...attachments], { ...options, imagesForModelOnly }),
      ).rejects.toThrow("images only");
    }
    expect(saveMediaBufferMock).not.toHaveBeenCalled();
    expect(probeMediaFilesWithinBudgetMock).not.toHaveBeenCalled();
  });

  it("claims and then deletes an uploaded video when a later attachment is invalid", async () => {
    const video = savedMedia("clip.mp4", "video/mp4", 30);
    const claimVideo = vi.fn(async () => video);
    await expect(
      parseMessageWithAttachments(
        "see",
        [{ type: "video", videoUploadId: "upload-1" }, pngAttachment({ content: "" })],
        { claimVideo },
      ),
    ).rejects.toThrow();
    expect(claimVideo).toHaveBeenCalledWith("upload-1");
    expect(deleteMediaBufferMock).toHaveBeenCalledWith(video.id, "inbound");
  });

  it("saves nothing when a later attachment in the batch is invalid", async () => {
    const offloadSized = pngAttachment({
      content: Buffer.concat([Buffer.from(PNG_1x1, "base64"), Buffer.alloc(2_100_000)]).toString(
        "base64",
      ),
    });
    const oversized = pngAttachment({
      content: Buffer.concat([
        Buffer.from(PNG_1x1, "base64"),
        Buffer.alloc(MAX_IMAGE_BYTES + 1),
      ]).toString("base64"),
    });
    for (const options of [{}, { imagesForModelOnly: { refusal: "images only" } }]) {
      for (const later of [pngAttachment({ content: "" }), oversized]) {
        await expect(
          parseMessageWithAttachments("see", [offloadSized, later], options),
        ).rejects.toThrow();
      }
    }
    expect(saveMediaBufferMock).not.toHaveBeenCalled();
  });
});

describe("attachment validation", () => {
  it("reports compute saturation as retryable without writing media", async () => {
    const capacity = getWorkerComputeCapacity();
    expect(capacity.admit(DEFAULT_WORKER_PENDING_BYTES)).toBe(true);
    try {
      await expect(
        parseMessageWithAttachments("x", [
          pdfAttachment({
            content: Buffer.alloc(256 * 1024).toString("base64"),
          }),
        ]),
      ).rejects.toBeInstanceOf(MediaOffloadError);
      expect(saveMediaBufferMock).not.toHaveBeenCalled();
    } finally {
      capacity.finish(DEFAULT_WORKER_PENDING_BYTES);
    }
  });

  it("cancels queued attachment computation before writing media", async () => {
    const controller = new AbortController();
    const reason = new Error("upload cancelled");
    const parsing = parseMessageWithAttachments(
      "read this",
      [pdfAttachment({ content: Buffer.alloc(256 * 1024).toString("base64") })],
      { signal: controller.signal },
    );
    controller.abort(reason);
    await expect(parsing).rejects.toBe(reason);
    expect(saveMediaBufferMock).not.toHaveBeenCalled();
  });

  it("saves nothing when capability resolution is cancelled", async () => {
    const controller = new AbortController();
    const reason = new Error("upload cancelled");
    await expect(
      parseMessageWithAttachments("read these", [pdfAttachment(), pngAttachment()], {
        signal: controller.signal,
        supportsImages: async () => {
          controller.abort(reason);
          return false;
        },
      }),
    ).rejects.toBe(reason);
    expect(saveMediaBufferMock).not.toHaveBeenCalled();
  });

  it("deletes earlier offloads when a later save fails", async () => {
    const first = savedMedia("first.pdf", "application/pdf", 8);
    saveMediaBufferMock.mockResolvedValueOnce(first).mockRejectedValueOnce(new Error("disk full"));
    await expect(
      parseMessageWithAttachments("read these", [pdfAttachment(), pdfAttachment()]),
    ).rejects.toThrow(/Failed to save intercepted media/);
    expect(deleteMediaBufferMock).toHaveBeenCalledWith(first.id, "inbound");
  });

  it.each(["image", "request"] as const)(
    "enforces the %s byte ceiling before full decoding",
    async (limit) => {
      const policy = resolveChatAttachmentPolicy({ agents: { defaults: { mediaMaxMb: 20 } } });
      expect(policy.maxImageBytes).toBe(MAX_IMAGE_BYTES);
      const content =
        limit === "image"
          ? PNG_1x1.slice(0, 64) + "A".repeat(Math.ceil((MAX_IMAGE_BYTES + 3) / 3) * 4 - 64)
          : "A".repeat(10_000);
      const from = vi.spyOn(Buffer, "from");
      await expect(
        parseMessageWithAttachments("x", [pngAttachment({ content })], {
          maxBytes: limit === "image" ? policy.maxBytes : 16,
        }),
      ).rejects.toThrow(limit === "image" ? /image exceeds size limit/i : /exceeds size limit/i);
      if (limit === "request") {
        expect(from).not.toHaveBeenCalledWith(expect.anything(), "base64");
      }
      expect(from).not.toHaveBeenCalledWith(content, "base64");
      expect(saveMediaBufferMock).not.toHaveBeenCalled();
    },
  );
});

function wavOfSize(size: number) {
  const clip = Buffer.alloc(size);
  Buffer.from(
    "524946462800000057415645666d74201000000001000100803e0000007d000002001000646174610400000001000200",
    "hex",
  ).copy(clip);
  clip.writeUInt32LE(clip.length - 8, 4);
  clip.writeUInt32LE(clip.length - 44, 40);
  return clip;
}

it.each([false, true])(
  "keeps a 17 MiB batch of uploads together as files (audio model: %s)",
  async (supportsAudio) => {
    const mib = 1024 * 1024;
    const files: ChatAttachment[] = [
      { origin: "file", mimeType: "audio/wav", content: wavOfSize(9 * mib).toString("base64") },
      { origin: "paste", mimeType: "audio/wav", content: wavOfSize(8 * mib).toString("base64") },
    ];
    expect(initialAudioInspection(files, MAX_AUDIO_BYTES).length).toBe(0);
    const parsed = await parseMessageWithAttachments("", files, {
      supportsAudio: async () => supportsAudio,
    });
    expect(parsed.offloadedRefs.map((ref) => [ref.origin, ref.sizeBytes, ref.nativeAudio])).toEqual(
      [
        ["file", 9 * mib, undefined],
        ["paste", 8 * mib, undefined],
      ],
    );
  },
);

it("accepts the audio limit with a non-audio sibling before session creation", async () => {
  const half = wavOfSize(MAX_AUDIO_BYTES / 2).toString("base64");
  const upload: ChatAttachment = { origin: "paste", content: half };
  expect(initialAudioInspection([upload, upload], MAX_AUDIO_BYTES / 2)).toEqual([]);
  expect(initialAudioInspection([upload], MAX_AUDIO_BYTES / 2 - 1)).toHaveLength(1);
  const batch = initialAudioInspection(
    [
      upload,
      { type: "native-audio", content: half },
      { origin: "file", fileName: "misleading.wav", mimeType: "audio/wav", content: "aGk=" },
    ],
    MAX_AUDIO_BYTES,
  );
  await expect(initialRecordingError(batch, MAX_AUDIO_BYTES)).resolves.toBeUndefined();
  expect(saveMediaBufferMock).not.toHaveBeenCalled();
});

it("checks large recording bytes off-thread and rejects oversize before scanning", async () => {
  const clip = wavOfSize(MAX_AUDIO_BYTES);
  const check = (bytes: Buffer) =>
    initialRecordingError(
      [{ type: "native-audio", mimeType: "audio/wav", content: bytes.toString("base64") }],
      20 * 1024 * 1024,
    );
  using tasks = vi.spyOn(WorkerTaskPool.prototype, "run");
  await expect(check(clip)).resolves.toBeUndefined();
  expect(tasks).toHaveBeenCalledOnce();
  const result = await tasks.mock.results[0]?.value;
  expect(result).toMatchObject({ sizeBytes: MAX_AUDIO_BYTES, byteMime: "audio/wav" });
  expect(result).not.toHaveProperty("buffer");
  tasks.mockClear();
  await expect(check(Buffer.alloc(MAX_AUDIO_BYTES + 1024 * 1024))).resolves.toMatch(
    /exceeds.*limit/i,
  );
  expect(tasks).not.toHaveBeenCalled();
  expect(saveMediaBufferMock).not.toHaveBeenCalled();
});
