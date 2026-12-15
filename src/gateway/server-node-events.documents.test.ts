import { readFile } from "node:fs/promises";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentCommandOpts } from "../agents/command/types.js";
import { resetGatewayWorkAdmission } from "../process/gateway-work-admission.js";
import {
  buildNodeEventContext,
  buildSessionLookup,
  runtimeMocks,
} from "./server-node-events.test-support.js";

const { handleNodeEvent } = await import("./server-node-events.js");
const {
  agentCommandFromGatewayIngress: dispatch,
  upsertSessionEntryCore: touchSession,
  persistInboundImagesForTranscript: persistImages,
  parseMessageWithAttachments: parseAttachments,
} = runtimeMocks;
const request = (
  attachments: Array<{ type: string; fileName: string; mimeType: string; content: string }>,
  message = "Read the attachment",
) =>
  handleNodeEvent(buildNodeEventContext(), "proof-node", {
    event: "agent.request",
    payloadJSON: JSON.stringify({
      sessionKey: "agent:main:main",
      message,
      attachments,
    }),
  });
const actual =
  await vi.importActual<typeof import("./chat-attachments.js")>("./chat-attachments.js");
beforeEach(() => {
  resetGatewayWorkAdmission();
  vi.clearAllMocks();
  parseAttachments.mockImplementation(actual.parseMessageWithAttachments);
  persistImages.mockImplementation(actual.persistInboundImagesForTranscript);
});
afterEach(() => {
  resetGatewayWorkAdmission();
  runtimeMocks.loadSessionEntry.mockImplementation((sessionKey: string) =>
    buildSessionLookup(sessionKey),
  );
});

describe("node document attachments", () => {
  it("admits a captionless turn only after parsing its inline image", async () => {
    const image = { type: "image", fileName: "drawing.svg", mimeType: "image/svg+xml" };
    const content = Buffer.from(
      '<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>',
    ).toString("base64");
    expect(await request([], "")).toMatchObject({ handled: false, reason: "empty_message" });
    expect(await request([{ ...image, content: "!!!" }], "")).toMatchObject({
      handled: false,
      reason: "invalid_attachments",
    });
    expect(dispatch).not.toHaveBeenCalled();
    expect(await request([{ ...image, content }], "")).toMatchObject({ handled: true });
    expect(dispatch.mock.calls[0]?.[0]).toMatchObject({
      message: "",
      gatewayImageOnlyTurn: true,
      images: [{ type: "image", data: content, mimeType: image.mimeType }],
    });
  });
  it("hands the shared PDF bytes and durable reference to the agent", async () => {
    const pdf = Buffer.from("%PDF-1.4\n% node document fixture\n%%EOF");
    const receipt = await request([
      {
        type: "file",
        fileName: "sample.pdf",
        mimeType: "application/pdf",
        content: pdf.toString("base64"),
      },
    ]);
    expect(receipt).toMatchObject({ handled: true, reason: "accepted" });
    const input: AgentCommandOpts | undefined = dispatch.mock.calls[0]?.[0];
    expect(input).toMatchObject({
      sessionKey: "agent:main:main",
      media: [
        {
          contentType: "application/pdf",
          fileName: "sample.pdf",
          url: expect.stringMatching(/^media:\/\/inbound\//u),
        },
      ],
      transcriptMessage: "Read the attachment",
      transcriptMedia: [{ contentType: "application/pdf", fileName: "sample.pdf" }],
    });
    const source = input?.media?.[0]?.path;
    expect(source).toBeDefined();
    if (!source) {
      throw new Error("Missing managed document");
    }
    expect(await readFile(source)).toEqual(pdf);
  });
  it("includes the shared document text in the agent request, not the transcript", async () => {
    const content = "Sample packing slip D3-9507";
    expect(
      await request([
        {
          type: "file",
          mimeType: "text/plain",
          fileName: "packing-slip.txt",
          content: Buffer.from(content).toString("base64"),
        },
      ]),
    ).toMatchObject({ handled: true });
    expect(dispatch.mock.calls[0]?.[0]).toMatchObject({
      message: expect.stringContaining(content),
      transcriptMessage: "Read the attachment",
    });
  });
  it.each([
    [
      "unknown",
      "application/octet-stream",
      "data.bin",
      "AAECAwQF",
      128,
      "unsupported_attachment_type",
    ],
    [
      "executable",
      "application/x-msdownload",
      "program.exe",
      "TVqQAAMAAAA=",
      128,
      "unsupported_attachment_type",
    ],
    ["oversized", "application/pdf", "sample.pdf", "JVBERi0xLjQK", 4, "attachment_too_large"],
    ["oversized image", "image/jpeg", "photo.jpg", "/9j/4AAQSkZJRg==", 4, "invalid_attachments"],
  ] as const)(
    "refuses attachments before dispatch: %s",
    async (_name, mimeType, fileName, content, maxBytes, reason) => {
      runtimeMocks.resolveChatAttachmentMaxBytes.mockReturnValueOnce(maxBytes);
      expect(
        await request([
          { type: mimeType.startsWith("image/") ? "image" : "file", mimeType, fileName, content },
        ]),
      ).toMatchObject({ handled: false, reason });
      expect(dispatch).not.toHaveBeenCalled();
      expect(touchSession).not.toHaveBeenCalled();
      expect(persistImages).not.toHaveBeenCalled();
    },
  );
  it("admits only byte-confirmed images into a device-folder session", async () => {
    runtimeMocks.loadSessionEntry.mockImplementation((sessionKey: string) =>
      buildSessionLookup(sessionKey, { deviceFolder: { deviceId: "proof-node", path: "/work" } }),
    );
    const labeled = { type: "image", fileName: "shot.png", mimeType: "image/png" };
    expect(
      await request([{ ...labeled, content: Buffer.from("plain notes").toString("base64") }]),
    ).toMatchObject({ handled: false, reason: "unsupported_attachment_type" });
    expect(dispatch).not.toHaveBeenCalled();
    expect(
      await request([
        {
          ...labeled,
          content:
            "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
        },
      ]),
    ).toMatchObject({ handled: true });
    expect(dispatch).toHaveBeenCalledOnce();
  });
});
