import { expect, it } from "vitest";
import { createNormalizedSecretRedactor } from "./request-header-secrets.js";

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
    Buffer.from(bytes.toString("base64")).toString("base64"),
    bytes.toString("base64").replace(/.{5}(?=.)/gu, "$&\n"),
    secret.replace("proof", "pr\u200boof"),
    secret.replace("proof", "pr oof"),
    secret.replace("proof", "pr\noof"),
    secret.replace("proof", 'pr","oof'),
    secret.replaceAll("/", "\\/"),
    Array.from(secret, (c) => "&#" + c.codePointAt(0) + ";").join(""),
    Array.from(secret, (c) => "&#x" + c.codePointAt(0)!.toString(16) + ";").join(""),
  ]) {
    expect(redact(around + " | " + value + " | " + around)).toBe(around + " | *** | " + around);
  }
});

it("keeps encoded short credentials inside ordinary IDs and timing text intact", () => {
  const redact = createNormalizedSecretRedactor(["abcd", "1"]);
  const encoded = Buffer.from("abcd").toString("base64");
  const ordinary = `traceX${encoded}Y wait31ms`;
  expect(redact(`${ordinary}: ${encoded} 31`)).toBe(`${ordinary}: *** ***`);
});
