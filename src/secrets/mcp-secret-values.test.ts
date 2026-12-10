import { createCipheriv } from "node:crypto";
import { expect, it } from "vitest";
import {
  isMcpHeaderSecretPath,
  readMcpHeaderSecretValue,
  sealMcpHeaderSecretValue,
} from "./mcp-secret-values.js";
import { looksLikeSecretSentinel } from "./sentinel.js";

const pathSegments = ["mcp", "servers", "docs.internal", "headers", "Authorization"];

it("seals credential bytes stably without expanding or parsing them", () => {
  const value = "Bearer ${UNEXPANDED} $ALSO_UNEXPANDED $${ESCAPED}";
  const sealed = sealMcpHeaderSecretValue({ pathSegments, value });
  expect(typeof sealed === "string" && looksLikeSecretSentinel(sealed)).toBe(true);
  expect(sealed).not.toContain(value);
  expect(readMcpHeaderSecretValue(sealed)).toBe(value);
  expect(sealMcpHeaderSecretValue({ pathSegments, value })).toBe(sealed);
  expect(
    sealMcpHeaderSecretValue({ pathSegments: [...pathSegments.slice(0, 4), "X-Key"], value }),
  ).not.toBe(sealed);
});

it("recognizes only the registered core header path and retains unavailable refs", () => {
  const ref = { source: "env", provider: "default", id: "MCP_HEADER" };
  expect(isMcpHeaderSecretPath(pathSegments)).toBe(true);
  for (const path of [
    pathSegments.slice(1),
    ["nodeHost", ...pathSegments],
    [...pathSegments, "id"],
    ["mcp", "servers", "docs", "env", "KEY"],
  ]) {
    expect(isMcpHeaderSecretPath(path)).toBe(false);
    expect(sealMcpHeaderSecretValue({ pathSegments: path, value: "literal" })).toBe("literal");
  }
  expect(sealMcpHeaderSecretValue({ pathSegments, value: ref })).toBe(ref);
  expect(readMcpHeaderSecretValue(ref)).toBeUndefined();
});

it("rejects invalid HTTP values without including the credential in the error", () => {
  const value = "synthetic-secret\r\nInjected: true";
  expect(() => sealMcpHeaderSecretValue({ pathSegments, value })).toThrow(
    'mcp.servers["docs.internal"].headers.Authorization resolved to an invalid HTTP header value.',
  );
});

it("cannot turn another process key's token into a usable command credential", () => {
  const scope = Buffer.alloc(8, 1);
  const nonce = Buffer.alloc(12, 2);
  const cipher = createCipheriv("aes-256-gcm", Buffer.alloc(32, 3), nonce);
  cipher.setAAD(scope);
  const ciphertext = Buffer.concat([
    cipher.update("synthetic-foreign-secret", "utf8"),
    cipher.final(),
  ]);
  const foreign = `oc-sent-v2.${Buffer.concat([scope, nonce, cipher.getAuthTag(), ciphertext]).toString("base64url")}.end`;
  expect(looksLikeSecretSentinel(foreign)).toBe(true);
  expect(readMcpHeaderSecretValue(foreign)).toBeUndefined();
  expect(readMcpHeaderSecretValue(sealMcpHeaderSecretValue({ pathSegments, value: foreign }))).toBe(
    foreign,
  );
});
