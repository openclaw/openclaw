import { expect, it } from "vitest";
import { createNormalizedSecretRedactor } from "./normalized-secret-redaction.js";

it("masks source spans across encodings without re-encoding unrelated text", () => {
  const secret = "Bearer proof/+é";
  const redact = createNormalizedSecretRedactor([secret, "1"]);
  const bytes = Buffer.from(secret);
  const percent = (n: number) => "%" + n.toString(16).padStart(2, "0");
  const escaped = encodeURIComponent(secret);
  const around = String.raw`🦞 Document a12f76cf0f2140cd985e00de056656f5; %61%2f \\u0041 2e312e api2versioncontroller 401`;
  for (const value of [
    secret,
    encodeURIComponent(encodeURIComponent(escaped)),
    [...bytes].map(percent).join(""),
    "Bear" + [...bytes.subarray(4)].map(percent).join(""),
    bytes.toString("hex").toUpperCase(),
    Array.from(secret, (c) => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0")).join(""),
    bytes.toString("base64"),
    bytes.toString("base64url"),
  ]) {
    expect(redact(around + " | " + value + " | " + around)).toBe(around + " | *** | " + around);
  }
});
