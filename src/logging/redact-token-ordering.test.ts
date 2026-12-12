// Redaction ordering tests cover generic credential patterns around whole-token redaction.
import { describe, expect, it, onTestFinished } from "vitest";
import { redactSensitiveText, redactToolPayloadText } from "./redact.js";
import { registerSecretValueForRedaction } from "./secret-redaction-registry.js";
import { resetSecretRedactionRegistryForTest } from "./secret-redaction-registry.test-support.js";

function fakeJwtCredentialShapedSegment(): string {
  return fakeRepeatedToken(["A", "b", "9", "C"]);
}

function fakeAwsCredentialWithPadding(): string {
  return fakeRepeatedToken(["A", "b", "9", "="]);
}

function fakeLowercaseBase36Identifier(): string {
  return `${"z".repeat(39)}1`;
}

function fakeFlyTokenWithAwsShapedBody(): string {
  return `FlyV1 fm123_${fakeAwsCredentialWithPadding()}_${"tail".repeat(20)}`;
}

function fakeRepeatedToken(chars: readonly string[], length = 40): string {
  return Array.from({ length }, (_entry, index) => chars[index % chars.length] ?? "A").join("");
}

function fakeBase64LikePayload(length: number): string {
  return fakeRepeatedToken(["A", "b", "9", "+"], length);
}

describe("redactSensitiveText token ordering", () => {
  it("masks AWS secret access keys containing padding characters", () => {
    const secret = fakeAwsCredentialWithPadding();
    const output = redactSensitiveText(`aws_secret_access_key = ${secret}\nbare ${secret}`, {
      mode: "tools",
    });

    expect(output).not.toContain(secret);
    expect(output).toContain("aws_secret_access_key = ");
    expect(output).toContain("bare ");
  });

  it("masks a full JWT before generic bare credential matching", () => {
    const jwtSegment = fakeJwtCredentialShapedSegment();
    const jwt = `eyJheaderabcd.${jwtSegment}.signatureabcd123456`;
    const output = redactSensitiveText(`jwt ${jwt}`, { mode: "tools" });

    expect(output).not.toContain(jwtSegment);
    expect(output).not.toContain("signatureabcd123456");
    expect(output).toBe("jwt eyJhea…3456");
  });

  it("does not mask ordinary lowercase 40-character alphanumeric identifiers", () => {
    const identifier = fakeLowercaseBase36Identifier();
    expect(redactSensitiveText(`id ${identifier}`, { mode: "tools" })).toBe(`id ${identifier}`);
  });

  it("preserves UUIDs containing Firecrawl-shaped fragments without exposing Firecrawl tokens", () => {
    const artifactId = "artifact_managed_image_3ac53ce7-a6d6-4229-b1fc-0123456789ab";
    expect(redactSensitiveText(artifactId, { mode: "tools" })).toBe(artifactId);

    const token = "fc-0123456789abcdef";
    for (const prefix of ["", " ", "/", "="]) {
      expect(redactSensitiveText(`${prefix}${token}`, { mode: "tools" })).not.toContain(token);
    }
  });

  it("masks full provider tokens before generic AWS-shaped chunks", () => {
    const token = fakeFlyTokenWithAwsShapedBody();
    const output = redactSensitiveText(`provider ${token}`, { mode: "tools" });

    expect(output).toBe("provider FlyV1 …tail");
    expect(output).not.toContain(token);
    expect(output).not.toContain("_tailtail");
  });

  it("does not mask AWS-shaped chunks inside longer base64-like payloads", () => {
    const payload = fakeBase64LikePayload(2048);
    expect(redactSensitiveText(`payload ${payload}`, { mode: "tools" })).toBe(`payload ${payload}`);
  });

  it("does not mask AWS-shaped chunks inside data URLs", () => {
    const dataUrl = `data:application/octet-stream;base64,${fakeBase64LikePayload(40)}`;
    expect(redactSensitiveText(dataUrl, { mode: "tools" })).toBe(dataUrl);
  });

  it("masks encoded AWS secret access key aliases", () => {
    const secret = fakeAwsCredentialWithPadding();
    const output = redactSensitiveText(
      [
        `https://x.test/?Secret%41ccessKey=${secret}`,
        `body=ok&aws%53ecretAccessKey=${secret}`,
      ].join("\n"),
      { mode: "tools" },
    );

    expect(output).not.toContain(secret);
    expect(output).toContain("Secret%41ccessKey=");
    expect(output).toContain("aws%53ecretAccessKey=");
  });
});

describe("Telegram token rule and UUID account IDs", () => {
  const uuid = "0a1b2c3d-4e5f-6071-8293-a4b5c6d7e8f9";
  const accountDigits = ["12345", "6"].join("");
  const accountId = `${accountDigits}:${uuid}`;
  const assigneeJson = `{"accountId":"557058:${uuid}","displayName":"Synthetic User"}`;
  const issueJson = `{"accountId":"${accountId}"}`;
  const bareDigits = ["23456", "7"].join("");
  const botDigits = ["65432", "1"].join("");
  const bareToken = `${bareDigits}:${"Q".repeat(28)}WXYZ`;
  const botToken = `bot${botDigits}:${"R".repeat(28)}MNOP`;
  const bareMask = "234567…WXYZ";
  const botMask = "bot654321…MNOP";
  const redactWithTools = (text: string) => redactSensitiveText(text, { mode: "tools" });

  describe.each([
    { name: "redactSensitiveText (tools)", redact: redactWithTools },
    { name: "redactToolPayloadText", redact: redactToolPayloadText },
  ])("$name", ({ redact }) => {
    it.each([
      ["a bare Atlassian Cloud account ID", `assignee ${accountId}`],
      ["the accountId in Jira assignee JSON", assigneeJson],
      ["an account ID with an uppercase UUID", `assignee ${accountDigits}:${uuid.toUpperCase()}`],
      ["the issue reproduction JSON", issueJson],
    ])("preserves %s", (_label, input) => {
      expect(redact(input)).toBe(input);
    });
  });

  it("preserves the issue reproduction JSON with default options", () => {
    expect(redactSensitiveText(issueJson)).toBe(issueJson);
  });

  it("masks a UUID-shaped value and retains a lone trailing hyphen", () => {
    expect(redactWithTools(`assignee ${accountId}- next`)).toBe("assignee 123456…e8f9- next");
  });

  it.each([
    ["-extra", "123456…xtra"],
    ["_x", "123456…f9_x"],
    ["x", "123456…8f9x"],
    ["A", "123456…8f9A"],
  ])("masks a UUID-shaped value followed by %s", (suffix, expected) => {
    expect(redactWithTools(`${accountId}${suffix}`)).toBe(expected);
  });

  it.each(['"', ",", " ", "/", ".", ")", ""])("preserves an account ID before %j", (suffix) => {
    const input = `${accountId}${suffix}`;
    expect(redactWithTools(input)).toBe(input);
  });

  it.each([
    ["a non-hex character", uuid.replace("0a1b2c3d", "0g1b2c3d")],
    ["a missing hyphen", uuid.replace("-", "")],
    ["a short group", uuid.replace("-4e5f-", "-4e5-")],
    ["a long group", uuid.replace("-4e5f-", "-4e5f0-")],
  ])("masks a near-UUID with %s", (_label, suffix) => {
    expect(redactWithTools(`${accountDigits}:${suffix}`)).toBe("123456…e8f9");
  });

  it("masks a UUID-shaped value with a bot prefix", () => {
    expect(redactWithTools(`bot${accountId}`)).toBe("bot123456…e8f9");
  });

  it("masks a bot-prefixed token", () => {
    expect(redactWithTools(botToken)).toBe(botMask);
  });

  it("masks a bot-prefixed token in a Telegram URL", () => {
    expect(redactWithTools(`https://api.telegram.org/${botToken}/getMe`)).toBe(
      `https://api.telegram.org/${botMask}/getMe`,
    );
  });

  it.each(["", " ", "/", "="])(
    "masks a bare token with prefix %j in tools mode and with default options",
    (prefix) => {
      const input = `${prefix}${bareToken}`;
      const expected = `${prefix}${bareMask}`;
      expect(redactWithTools(input)).toBe(expected);
      expect(redactSensitiveText(input)).toBe(expected);
    },
  );

  it("masks a 36-character base64url secret", () => {
    expect(redactWithTools(`${accountDigits}:${"q7_-".repeat(8)}WXYZ`)).toBe("123456…WXYZ");
  });

  it("masks a 20-character secret and preserves a 19-character value", () => {
    const secret = `${"Q".repeat(16)}WXYZ`;
    expect(redactWithTools(`${accountDigits}:${secret}`)).toBe("123456…WXYZ");

    const input = `${accountDigits}:${secret.slice(1)}`;
    expect(redactWithTools(input)).toBe(input);
  });

  it.each([
    ["a JSON token field", `{"token":"${accountId}"}`, '{"token":"123456…e8f9"}'],
    ["a password assignment", `password=${accountId}`, "password=123456…e8f9"],
  ])("masks a UUID-shaped value in %s", (_label, input, expected) => {
    expect(redactWithTools(input)).toBe(expected);
  });

  it("masks a UUID-shaped password in URL userinfo", () => {
    expect(redactWithTools(`https://${accountId}@host/x`)).toBe(
      "https://123456:0a1b2c…e8f9@host/x",
    );
  });

  it("masks an account ID registered as an exact secret value", () => {
    onTestFinished(resetSecretRedactionRegistryForTest);
    registerSecretValueForRedaction(accountId);

    expect(redactWithTools(`assignee ${accountId}`)).toBe("assignee 123456…e8f9");
  });

  it.each([
    { label: "bot-prefixed", separator: " via ", token: botToken, masked: botMask },
    { label: "bare", separator: " and ", token: bareToken, masked: bareMask },
  ])("preserves the account ID alongside a $label token", ({ separator, token, masked }) => {
    const assignee = `assignee ${accountId}`;
    const [head, ...rest] = redactWithTools(`${assignee}${separator}${token}`).split(separator);
    expect.soft(head, "preserves the account ID").toBe(assignee);
    expect.soft(rest.join(separator), "masks the token in place").toBe(masked);
  });

  describe("former chunk boundaries", () => {
    const chunkSize = 16_384;
    const prefixEndingAt = (offset: number) => `${"x".repeat(offset - 1)} `;
    const suffix = ` ${"y".repeat(chunkSize * 2)}`;

    it.each([
      ["in its numeric prefix", 4],
      ["inside its UUID", 25],
    ])("preserves an account ID with the boundary %s", (_label, splitIndex) => {
      const input = `${prefixEndingAt(chunkSize - splitIndex)}${accountId}${suffix}`;
      expect(redactWithTools(input)).toBe(input);
    });

    it("preserves an account ID and masks a bare token across successive boundaries", () => {
      const prefix = prefixEndingAt(chunkSize - 12);
      const between = ` ${"z".repeat(chunkSize - accountId.length - 2)} `;
      const input = `${prefix}${accountId}${between}${bareToken}${suffix}`;
      const [head, ...rest] = redactWithTools(input).split(between);
      expect.soft(head, "preserves the account ID").toBe(`${prefix}${accountId}`);
      expect.soft(rest.join(between), "masks the token in place").toBe(`${bareMask}${suffix}`);
    });

    it.each([
      ["-extra", "123456…xtra"],
      ["A", "123456…8f9A"],
    ])("masks a UUID-shaped value continued with %s across the boundary", (extra, expected) => {
      const prefix = prefixEndingAt(chunkSize - accountId.length);
      expect(redactWithTools(`${prefix}${accountId}${extra}${suffix}`)).toBe(
        `${prefix}${expected}${suffix}`,
      );
    });
  });
});
