import { expect, it } from "vitest";
import { buildChatApiAttachments } from "./attachment-api.ts";
import { restoreChatApiAttachments } from "./attachment-restoration.ts";

it.each([
  {
    mediaType: "text/plain;charset=utf-8;name=notes%20copy.txt",
    mimeType: "text/plain",
    type: "file",
  },
  { mediaType: "image/png;name=preview.png", mimeType: "image/png", type: "image" },
])(
  "converts parameterized $mediaType data URLs into chat attachments",
  ({ mediaType, mimeType, type }) => {
    expect(
      buildChatApiAttachments([
        {
          id: "parameterized-attachment",
          dataUrl: `data:${mediaType};base64,bm90ZXM=`,
          mimeType,
          fileName: "attachment",
        },
      ]),
    ).toEqual([{ type, mimeType, fileName: "attachment", content: "bm90ZXM=" }]);
  },
);

it("preserves only explicit MP3 recording intent on restore", () => {
  const mp3 = { mimeType: "audio/mpeg", fileName: "clip.mp3", content: "SUQzBAAAAAAAFA==" };
  const sent = [
    { ...mp3, type: "native-audio" },
    { ...mp3, type: "file" },
  ];
  expect(buildChatApiAttachments(restoreChatApiAttachments(sent))).toEqual(sent);
});

it("keeps the captured revision on a recovered recording but not a regular upload", () => {
  const wav = { mimeType: "audio/wav", content: "UklGRg==", recordingRevision: "captured" };
  const restored = restoreChatApiAttachments([
    { ...wav, type: "native-audio" },
    { ...wav, type: "file" },
  ]);
  expect(buildChatApiAttachments(restored)).toEqual([
    { ...wav, type: "native-audio" },
    { type: "file", mimeType: wav.mimeType, content: wav.content },
  ]);
});

it("requires native audio only for recorded WAVs, including after draft recovery", () => {
  const wav = {
    origin: "file" as const,
    fileName: "recording-123.wav",
    mimeType: "audio/wav",
    dataUrl: "data:audio/wav;base64,UklGRg==",
  };
  const submitted = buildChatApiAttachments([
    { ...wav, id: "recorded", recordedAudio: true },
    { ...wav, id: "uploaded" },
  ]);
  const payload = {
    origin: "file",
    fileName: wav.fileName,
    mimeType: wav.mimeType,
    content: "UklGRg==",
  };
  expect(submitted).toEqual([
    { ...payload, type: "native-audio" },
    { ...payload, type: "file" },
  ]);
  expect(buildChatApiAttachments(restoreChatApiAttachments(submitted))).toEqual(submitted);
  const voiceNote = restoreChatApiAttachments([{ ...payload, type: "audio" }]);
  expect(buildChatApiAttachments(voiceNote)).toEqual([{ ...payload, type: "file" }]);
});

it("preserves a headerless CSV through upload serialization and draft recovery", () => {
  const submitted = buildChatApiAttachments([
    {
      id: "headerless-attachment",
      dataUrl: 'data:text/csv;name=report.csv;Header="absent";base64,bm90ZXM=',
      mimeType: "text/csv",
      fileName: "report.csv",
    },
  ]);
  expect(submitted).toEqual([
    {
      type: "file",
      mimeType: "text/csv; header=absent",
      fileName: "report.csv",
      content: "bm90ZXM=",
    },
  ]);
  expect(buildChatApiAttachments(restoreChatApiAttachments(submitted))).toEqual(submitted);
});

it("serializes supported-size parameterized attachments without losing bytes", () => {
  const content = Buffer.alloc(4 * 1024 * 1024, 0xab).toString("base64");
  expect(
    buildChatApiAttachments([
      {
        id: "large-attachment",
        dataUrl: `data:application/pdf;name=large.pdf;charset=utf-8;base64,${content}`,
        mimeType: "application/pdf",
        fileName: "large.pdf",
      },
    ]),
  ).toEqual([{ type: "file", mimeType: "application/pdf", fileName: "large.pdf", content }]);
});

it.each([
  "data:application/pdf;base64,",
  "data:;base64,QQ==",
  "data:application/pdf;name;base64,QQ==",
  "data:application/pdf;=empty-name;base64,QQ==",
  "data:application/pdf;name=x,broken;base64,QQ==",
  "data:application/pdf;base64;name=x,QQ==",
  "data:application/pdf,QQ==",
])("reports an unavailable payload instead of silently dropping %s", (dataUrl) => {
  expect(() =>
    buildChatApiAttachments([{ id: "broken", dataUrl, mimeType: "application/pdf" }]),
  ).toThrow();
});

it.each(["paste", "file", undefined] as const)(
  "preserves %s origin through queued API recovery without changing attachment bytes",
  (origin) => {
    const submitted = buildChatApiAttachments([
      {
        id: "origin-attachment",
        mimeType: "text/plain",
        fileName: "pasted-text-123.txt",
        dataUrl: "data:text/plain;base64,bm90ZXM=",
        ...(origin ? { origin } : {}),
      },
    ]);
    expect(submitted).toEqual([
      {
        type: "file",
        mimeType: "text/plain",
        fileName: "pasted-text-123.txt",
        content: "bm90ZXM=",
        ...(origin ? { origin } : {}),
      },
    ]);
    expect(buildChatApiAttachments(restoreChatApiAttachments(submitted))).toEqual(submitted);
  },
);
