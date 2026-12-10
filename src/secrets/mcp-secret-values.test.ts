import { createCipheriv } from "node:crypto";
import { expect, it } from "vitest";
import { isMcpSecretPath, readMcpSecretValue, sealMcpSecretValue } from "./mcp-secret-values.js";
import { looksLikeSecretSentinel } from "./sentinel.js";

const pathSegments = ["mcp", "servers", "docs.internal", "headers", "Authorization"];

it("seals credential bytes stably without expanding or parsing them", () => {
  const value = "Bearer ${UNEXPANDED} $ALSO_UNEXPANDED $${ESCAPED}";
  const sealed = sealMcpSecretValue({ pathSegments, value });
  expect(typeof sealed === "string" && looksLikeSecretSentinel(sealed)).toBe(true);
  expect(sealed).not.toContain(value);
  expect(readMcpSecretValue(sealed)).toBe(value);
  expect(sealMcpSecretValue({ pathSegments, value })).toBe(sealed);
  expect(
    sealMcpSecretValue({ pathSegments: [...pathSegments.slice(0, 4), "X-Key"], value }),
  ).not.toBe(sealed);
});

it("recognizes only the registered core credential path and retains unavailable refs", () => {
  const ref = { source: "env", provider: "default", id: "MCP_HEADER" };
  expect(isMcpSecretPath(pathSegments)).toBe(true);
  for (const path of [
    pathSegments.slice(1),
    ["nodeHost", ...pathSegments],
    [...pathSegments, "id"],
    ["mcp", "servers", "docs", "args", "KEY"],
  ]) {
    expect(isMcpSecretPath(path)).toBe(false);
    expect(sealMcpSecretValue({ pathSegments: path, value: "literal" })).toBe("literal");
  }
  expect(sealMcpSecretValue({ pathSegments, value: ref })).toBe(ref);
  expect(readMcpSecretValue(ref)).toBeUndefined();
});

it("rejects invalid HTTP values without including the credential in the error", () => {
  const value = "synthetic-secret\r\nInjected: true";
  expect(() => sealMcpSecretValue({ pathSegments, value })).toThrow(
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
  expect(readMcpSecretValue(foreign)).toBeUndefined();
  expect(readMcpSecretValue(sealMcpSecretValue({ pathSegments, value: foreign }))).toBe(foreign);
});

it("seals env bytes including newlines, but rejects NUL before launch", () => {
  const envPath = ["mcp", "servers", "local", "env", "API_KEY"];
  const value = "synthetic\n${TERMINAL} $UNCHANGED";
  expect(readMcpSecretValue(sealMcpSecretValue({ pathSegments: envPath, value }))).toBe(value);
  expect(() => sealMcpSecretValue({ pathSegments: envPath, value: "synthetic\0invalid" })).toThrow(
    "mcp.servers.local.env.API_KEY resolved to an invalid environment value.",
  );
});
