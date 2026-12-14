import { describe, expect, it } from "vitest";
import { renderQrTerminal } from "../media/qr-terminal.ts";
import { encodePairingSetupCode } from "../pairing/setup-code.js";
import { serializeFileLogRecord } from "./logger-file-message.js";
import { redactSensitiveLines, redactSensitiveText, resolveRedactOptions } from "./redact.js";

describe("pairing credential log egress", () => {
  const code = encodePairingSetupCode({
    url: "wss://gateway.example.test/ws",
    bootstrapToken: "synthetic-pairing-bootstrap",
  });
  const joinCode = "abcdefghijklmnopqrstuv";

  it("redacts setup payloads and bearer links while preserving ordinary data", () => {
    const innocent = Buffer.from(
      JSON.stringify({ url: "https://example.test", message: "hello" }),
    ).toString("base64url");
    const text = `before ${code} https://gateway.example.test/proxy/j/${joinCode} http://localhost/#bootstrapToken=synthetic-browser-bootstrap&gatewayUrl=ws%3A%2F%2Flocalhost after ${innocent}`;
    const output = redactSensitiveText(text);
    for (const secret of [code, joinCode, "synthetic-browser-bootstrap"]) {
      expect(output).not.toContain(secret);
    }
    expect(output).toContain("before ");
    expect(output).toContain("&gatewayUrl=ws%3A%2F%2Flocalhost after");
    expect(output).toContain(innocent);
    expect(redactSensitiveText("https://example.test/j/docs")).toBe("https://example.test/j/docs");
    const reordered = Buffer.from(
      JSON.stringify({ bootstrapToken: "synthetic-reordered-bootstrap", url: "ws://localhost" }),
    ).toString("base64url");
    expect(redactSensitiveText(reordered)).toBe("***");
    for (const payload of [
      { url: "https://example.test", bootstrapToken: "ordinary-data" },
      { url: "ws://localhost", bootstrapToken: "" },
      { url: "ws://localhost", bootstrapToken: 123 },
    ]) {
      const ordinary = Buffer.from(JSON.stringify(payload)).toString("base64url");
      expect(redactSensitiveText(ordinary)).toBe(ordinary);
    }
  });

  it("redacts retained join links surrounded by prose punctuation", () => {
    const url = `https://gateway.example.test/proxy/j/${joinCode}`;
    const text = `(${url}). ${url}, ${url}! ${url}?view=qr ${url}#help`;
    const record = serializeFileLogRecord({ "0": text }, [{ key: "0", json: false }]);
    const output = redactSensitiveLines([record], resolveRedactOptions()).join("\n");
    expect(output).not.toContain(joinCode);
    expect(JSON.parse(output)["0"]).toBe(
      "(https://gateway.example.test/proxy/j/***). https://gateway.example.test/proxy/j/***, https://gateway.example.test/proxy/j/***! https://gateway.example.test/proxy/j/***?view=qr https://gateway.example.test/proxy/j/***#help",
    );
    for (const path of ["docs", `${joinCode}x`, `${joinCode}/child`, `${joinCode}.json`]) {
      const ordinary = `https://example.test/j/${path}`;
      expect(redactSensitiveText(ordinary)).toBe(ordinary);
    }
    expect(redactSensitiveText(`http:///j/${joinCode}`)).toBe(`http:///j/${joinCode}`);
    expect(redactSensitiveText(`https://example.test/j/context/j/${joinCode}).`)).toBe(
      "https://example.test/j/context/j/***).",
    );
  });

  it("removes retained QR blocks and their truncated display copies", async () => {
    const longCode = encodePairingSetupCode({
      url: `wss://gateway.example.test/${"path/".repeat(100)}`,
      bootstrapToken: "synthetic-retained-bootstrap",
    });
    const qr = await renderQrTerminal(longCode, { small: true });
    const message = `Pairing QR\nScan this with the OpenClaw mobile app (Onboarding -> Scan QR).\n\n${qr}\n\nSetup code: ${longCode}\nGateway: wss://gateway.example.test/`;
    const record = serializeFileLogRecord({ "0": message }, [{ key: "0", json: false }]);
    expect(JSON.parse(record).message).toContain("...(truncated)");
    const output = redactSensitiveLines([record], resolveRedactOptions()).join("\n");
    expect(output).not.toContain(longCode);
    expect(output).not.toMatch(/[▀▄█]/u);
    expect(output).toContain("[redacted pairing QR]");
    expect(JSON.parse(output)).toBeTypeOf("object");
  });
});
