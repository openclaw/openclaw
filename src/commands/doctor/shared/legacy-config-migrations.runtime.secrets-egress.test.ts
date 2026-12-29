import { expect, it } from "vitest";
import { findLegacyConfigIssues } from "../../../config/legacy.js";
import { validateConfigObjectRaw } from "../../../config/validation.js";
import { LEGACY_CONFIG_MIGRATION_RUNTIME_SECRETS_EGRESS as migration } from "./legacy-config-migrations.runtime.secrets-egress.js";

function expectLegacyHostIssue(raw: unknown, key: string) {
  expect(findLegacyConfigIssues(raw).map((issue) => issue.path)).toContain(
    `secrets.egressProxy.${key}`,
  );
}

it("repairs unusable hostname entries even for a disabled proxy", () => {
  const raw = {
    secrets: { egressProxy: { enabled: false, bypassHosts: [123, "api.example.com:443"] } },
  };
  expect(validateConfigObjectRaw(raw).ok).toBe(false);
  expectLegacyHostIssue(raw, "bypassHosts");
  const changes: string[] = [];
  migration.apply(raw, changes);
  expect(raw).toEqual({ secrets: { egressProxy: { enabled: false } } });
  expect(changes).toEqual([
    "Removed unusable secrets.egressProxy.bypassHosts entries: entry 1, entry 2.",
  ]);
  expect(validateConfigObjectRaw(raw).ok).toBe(true);
});

it.each([{ retained: [] }, { retained: ["good.example.com"] }])(
  "keeps allowedHosts restrictive when dropping unusable entries ($retained)",
  ({ retained }) => {
    const raw = {
      secrets: { egressProxy: { allowedHosts: [...retained, "https://bad.example.com"] } },
    };
    expectLegacyHostIssue(raw, "allowedHosts");
    migration.apply(raw, []);
    expect(raw).toEqual({ secrets: { egressProxy: { allowedHosts: retained } } });
    expect(validateConfigObjectRaw(raw).ok).toBe(true);
  },
);

it("names unusable entries only by their position", () => {
  const allowedHosts = [
    "good.example.com",
    "https://synthuser:synthpass@proxy.example.com",
    "synthuser:synthpass@proxy.example.com",
    "//synthuser:synthpass@proxy.example.com",
    "https://hooks.example.com/services/synthpass?token=synthpass",
    "http://tok_SECRET/x@proxy.example:8080",
    { url: "synthpass" },
  ];
  const changes: string[] = [];
  migration.apply({ secrets: { egressProxy: { allowedHosts } } }, changes);
  expect(changes).toEqual([
    "Removed unusable secrets.egressProxy.allowedHosts entries: entry 2, entry 3, entry 4, entry 5, entry 6, entry 7.",
  ]);
});

it("leaves valid host arrays unchanged without reporting issues", () => {
  const raw = {
    secrets: {
      egressProxy: {
        enabled: false,
        allowedHosts: ["API.example.com.", "127.0.0.1", "API.example.com."],
        bypassHosts: ["good.example.com"],
      },
    },
  };
  const original = structuredClone(raw);
  const changes: string[] = [];
  expect(findLegacyConfigIssues(raw)).toEqual([]);
  migration.apply(raw, changes);
  expect(raw).toEqual(original);
  expect(changes).toEqual([]);
});
