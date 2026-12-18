import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { checkRequiredFinalAttachment } from "./required-final-attachment.js";

const bytes = Buffer.from("reviewed video bytes");
const sha256 = createHash("sha256").update(bytes).digest("hex");
const required = { path: "/staged/reviewed.mp4", sha256 };
const readFileImpl = async (filePath: string) => {
  if (filePath !== required.path) {
    throw new Error("missing");
  }
  return bytes;
};
const check = (payloads: Parameters<typeof checkRequiredFinalAttachment>[0]["payloads"]) =>
  checkRequiredFinalAttachment({ payloads, required, captionLimit: 4000, readFileImpl });

describe("checkRequiredFinalAttachment", () => {
  it("accepts one captioned payload with the required file, as a path or file URL", async () => {
    await expect(check([{ text: "Walkthrough", mediaUrls: [required.path] }])).resolves.toBe(
      undefined,
    );
    await expect(
      check([{ text: "Walkthrough", mediaUrls: ["file:///staged/reviewed.mp4"] }]),
    ).resolves.toBe(undefined);
  });

  it("rejects a malformed requirement before reading the batch", async () => {
    await expect(
      checkRequiredFinalAttachment({
        payloads: [],
        required: { path: "relative.mp4", sha256 },
        readFileImpl,
      }),
    ).resolves.toContain("must be absolute");
    await expect(
      checkRequiredFinalAttachment({
        payloads: [],
        required: { path: required.path, sha256: "ABC" },
        readFileImpl,
      }),
    ).resolves.toContain("64 lowercase hex");
  });

  it("rejects extra content beside the captioned file", async () => {
    await expect(
      check([{ text: "Walkthrough", mediaUrls: [required.path], audioAsVoice: true }]),
    ).resolves.toContain("other than one captioned attachment");
  });

  it("rejects an unreadable file", async () => {
    await expect(
      checkRequiredFinalAttachment({
        payloads: [{ text: "Walkthrough", mediaUrls: [required.path] }],
        required,
        readFileImpl: async () => {
          throw new Error("gone");
        },
      }),
    ).resolves.toBe("required attachment is not readable");
  });
});
