import { expect, it } from "vitest";
import {
  type ProviderRequestCredentialCheck,
  reportProviderRequestCredential,
  withProviderRequestCredentialCheck,
} from "./provider-request-credential.js";

function check(...reports: Parameters<typeof reportProviderRequestCredential>[]) {
  const result: ProviderRequestCredentialCheck = { secret: "saved" };
  withProviderRequestCredentialCheck(result, () => {
    for (const report of reports) {
      reportProviderRequestCredential(...report);
    }
  });
  return result.sent;
}

it.each([
  ["authorization", "Bearer saved", true],
  ["authorization", "bearer saved", true],
  ["authorization", "saved", false],
  ["cf-aig-authorization", "Bearer saved", true],
  ["x-api-key", "saved", true],
  ["x-api-key", "Bearer saved", false],
  ["api-key", "Bearer saved", false],
  ["x-goog-api-key", "Bearer saved", false],
])("compares %s: %s in its own format", (header, value, sent) => {
  expect(check([{ [header]: value }, header])).toBe(sent);
});

it.each([
  ["no evidence", [undefined, "x-api-key"], undefined],
  ["no credential header", [{ "x-api-key": "saved" }, undefined], undefined],
  ["another key", [{ "x-api-key": "other" }, "x-api-key"], false],
] as const)("keeps only the last request's evidence: %s", (_name, last, sent) => {
  const saved = [{ "x-api-key": "saved" }, "x-api-key"] as const;
  expect(check([...saved], [...last])).toBe(sent);
  expect(check([...last], [...saved])).toBe(true);
});
