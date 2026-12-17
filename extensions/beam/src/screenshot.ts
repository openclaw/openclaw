import { createHash } from "node:crypto";
import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";

export const SCREENSHOT_MEDIA_TYPE = "application/vnd.openclaw.beam.screenshot+json";
export const ATTACHMENTS_MEDIA_TYPE = "application/vnd.openclaw.beam.attachments+json";
export const MAX_SCREENSHOT_BYTES = 512 * 1024;
export const MAX_DOCUMENT_BYTES = 512 * 1024;
// Both files share the snapshot's atomic companion row. Leave room for base64 and metadata
// within the plugin KV limit of 1 MiB per serialized value.
export const MAX_ATTACHMENT_BYTES = 704 * 1024;

type BeamDocument = { name: string; pdf: string; sizeBytes: number; digest: string };
export type BeamScreenshot = { name: string; png: string; digest: string; document?: BeamDocument };

export function describeBeamDocument(doc: BeamDocument) {
  return {
    digest: doc.digest,
    name: doc.name,
    mimeType: "application/pdf",
    sizeBytes: doc.sizeBytes,
  };
}

export class BeamAttachmentInputError extends Error {
  constructor(
    message: string,
    readonly tooLarge = false,
  ) {
    super(message);
  }
}

function readFile(name: unknown, data: unknown, maxBytes: number, kind: "PNG" | "PDF") {
  if (
    typeof name !== "string" ||
    !name ||
    name === "." ||
    name === ".." ||
    Buffer.byteLength(name) > 255 ||
    name !== name.toWellFormed() ||
    /[/\\\p{Cc}\p{Cf}]/u.test(name) ||
    typeof data !== "string"
  ) {
    throw new BeamAttachmentInputError(`Supply a valid filename and base64 data for the ${kind}.`);
  }
  const sizeHelp = `Reduce the ${kind} to ${maxBytes / 1024} KiB or less.`;
  if (data.length > Math.ceil(maxBytes / 3) * 4) {
    throw new BeamAttachmentInputError(sizeHelp, true);
  }
  const bytes = Buffer.from(data, "base64");
  if (bytes.length > maxBytes) {
    throw new BeamAttachmentInputError(sizeHelp, true);
  }
  if (bytes.toString("base64") !== data) {
    throw new BeamAttachmentInputError(`Encode the ${kind} as canonical base64 and resubmit.`);
  }
  const digest =
    "sha256:" + createHash("sha256").update(name).update(Buffer.of(0)).update(bytes).digest("hex");
  return { name, data, bytes, digest };
}

export function readScreenshotEnvelope(
  raw: Buffer,
  withDocument = false,
): { packet: Buffer; image: BeamScreenshot } {
  const value: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw));
  if (
    !isRecord(value) ||
    Object.keys(value).length !== (withDocument ? 4 : 3) ||
    typeof value.packet !== "string"
  ) {
    throw new Error("Invalid screenshot envelope");
  }
  const png = readFile(value.name, value.png, MAX_SCREENSHOT_BYTES, "PNG");
  const { bytes } = png;
  if (
    bytes.length < 45 ||
    bytes.subarray(0, 16).toString("hex") !== "89504e470d0a1a0a0000000d49484452" ||
    bytes.subarray(-12).toString("hex") !== "0000000049454e44ae426082"
  ) {
    throw new BeamAttachmentInputError("Select a valid PNG screenshot.");
  }
  const pixels = bytes.readUInt32BE(16) * bytes.readUInt32BE(20);
  if (pixels < 1 || pixels > 16_777_216) {
    throw new BeamAttachmentInputError("Select a PNG between 1 and 16,777,216 pixels.");
  }
  const image: BeamScreenshot = { name: png.name, png: png.data, digest: png.digest };
  if (withDocument) {
    if (!isRecord(value.document) || Object.keys(value.document).length !== 2) {
      throw new BeamAttachmentInputError(
        "Supply one PDF with its reviewed filename and base64 data.",
      );
    }
    const doc = readFile(value.document.name, value.document.pdf, MAX_DOCUMENT_BYTES, "PDF");
    if (!doc.bytes.subarray(0, 5).equals(Buffer.from("%PDF-"))) {
      throw new BeamAttachmentInputError("Select a PDF document with a valid PDF header.");
    }
    if (bytes.length + doc.bytes.length > MAX_ATTACHMENT_BYTES) {
      throw new BeamAttachmentInputError(
        `Reduce the PNG and PDF to ${MAX_ATTACHMENT_BYTES / 1024} KiB combined or less.`,
        true,
      );
    }
    image.document = {
      name: doc.name,
      pdf: doc.data,
      sizeBytes: doc.bytes.length,
      digest: doc.digest,
    };
    // The write receipt binds both names and files even when the transcript bytes are identical.
    image.digest =
      "sha256:" +
      createHash("sha256")
        .update(["beam-attachments-v1", png.digest, doc.digest].join("\0"))
        .digest("hex");
  }
  return { packet: Buffer.from(value.packet), image };
}
