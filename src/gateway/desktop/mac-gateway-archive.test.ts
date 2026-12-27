import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { verifyMacGatewayArchive } from "./mac-gateway-archive.js";

const vector = {
  publicKey: Buffer.from(
    "3d4017c3e843895a92b70aa74d1b7ebc9c982ccf2ec4968cc0cd55f12af4660c",
    "hex",
  ).toString("base64"),
  signatureBase64Url: Buffer.from(
    "92a009a9f0d4cab8720e820b5f642540a2b27b5416503f8fb3762223ebdb69da085ac1e43e15996e458f3613d0f11d8c387b2eaeb4302aeeb00d291612bb0c00",
    "hex",
  ).toString("base64"),
  size: 1,
};

it("accepts RFC 8032 test 2 and rejects modified bytes and mismatched lengths in the release worker", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "archive-fixture-"));
  const input = { ...vector, path: path.join(dir, "release.zip") };
  const signal = new AbortController().signal;
  try {
    await fs.writeFile(input.path, "r");
    expect(await verifyMacGatewayArchive(input, signal)).toBe(true);
    expect(await verifyMacGatewayArchive({ ...input, size: 2 }, signal)).toBe(false);
    await fs.writeFile(input.path, "s");
    expect(await verifyMacGatewayArchive(input, signal)).toBe(false);
    const controller = new AbortController();
    const pending = verifyMacGatewayArchive(input, controller.signal);
    controller.abort();
    await expect(pending).rejects.toThrow();
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
