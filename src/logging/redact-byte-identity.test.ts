import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import {
  redactLogRecordForTransport,
  redactSensitiveFieldValue,
  redactSensitiveText,
  redactToolPayloadText,
  redactToolPayloadTextWithConfig,
} from "./redact.js";

type Fixture = {
  samples: string[];
  outputs: [string, string, string][];
};

const fixture = JSON.parse(
  readFileSync(new URL("./redact-byte-identity-fixture.json", import.meta.url), "utf8"),
) as Fixture;

const restoreSchemes = (text: string): string => text.replace(/@@S/g, ":");

it("fixture is present and bounded by the old slicing threshold", () => {
  expect(fixture.samples.length).toBeGreaterThan(200);
  for (const sample of fixture.samples) {
    expect(sample.length).toBeLessThanOrEqual(32_768);
  }
});

// A trailing `key=value` carried its mask past the message: in the serialized record the
// value ran through the closing quote into the next field, and `"level":"info"` came back
// as `"***":"***"`, losing the severity every log consumer reads. `token` and
// `client_secret` reached that boundary before spelling variants did.
it("keeps the following log field when masking a trailing assignment", () => {
  for (const key of ["token", "client_secret", "jclient%5Fsecret"]) {
    expect(
      redactLogRecordForTransport({
        message: `visit https://example.test/x?${key}=opaquevalue12345`,
        level: "info",
      }),
    ).toStrictEqual({ message: `visit https://example.test/x?${key}=***`, level: "info" });
  }
});

it("redacts short texts byte-identically to the pre-fix implementation", () => {
  for (let index = 0; index < fixture.samples.length; index++) {
    const sample = restoreSchemes(fixture.samples[index]!);
    const [sensitive, toolPayload, logRecord] = fixture.outputs[index]!.map(restoreSchemes);
    expect(redactSensitiveText(sample, { mode: "tools" })).toBe(sensitive);
    expect(redactToolPayloadText(sample)).toBe(toolPayload);
    expect(JSON.stringify(redactLogRecordForTransport({ message: sample, level: "info" }))).toBe(
      logRecord,
    );
  }
});

it("preserves baseline bytes across secret families, near misses, and ordered compositions", () => {
  const corpus = JSON.parse(
    readFileSync(new URL("./redact-prefilter-fixture.json", import.meta.url), "utf8"),
  ) as { cases: [name: string, input: string, sha256: string][] };
  for (const [name, input, sha256] of corpus.cases) {
    const text = restoreSchemes(input);
    const outputs = [
      redactSensitiveText(text),
      redactSensitiveText(text, { mode: "tools" }),
      redactSensitiveText(text, { mode: "off" }),
      redactSensitiveFieldValue("content", text, { mode: "tools" }),
      redactSensitiveFieldValue("token", text, { mode: "tools" }),
      redactToolPayloadTextWithConfig(text, {}),
    ];
    expect(createHash("sha256").update(JSON.stringify(outputs)).digest("hex"), name).toBe(sha256);
  }
});
