import { Value } from "typebox/value";
import { describe, expect, it } from "vitest";
import { NonEmptyString } from "./primitives.js";
import {
  SecretsResolveParamsSchema,
  SecretsStoreAllowedHostsParamsSchema,
  SecretsStoreDeleteParamsSchema,
  SecretsStoreImportParamsSchema,
  SecretsStoreListResultSchema,
  SecretsStoreMutationResultSchema,
  SecretsStoreSetParamsSchema,
} from "./secrets.js";

const metadata = {
  name: "SERVICE_API_KEY",
  scopeKind: "team",
  scopeId: "",
  createdAtMs: 1,
  updatedAtMs: 2,
  updatedBy: "Operator",
};

describe("secret store protocol schemas", () => {
  it("makes secret values structurally unrepresentable while requiring env values", () => {
    expect(
      Value.Check(SecretsStoreListResultSchema, {
        entries: [
          { ...metadata, kind: "secret", allowedHosts: ["api.example.com"] },
          { ...metadata, name: "SERVICE_URL", kind: "env", value: "https://service.test" },
        ],
      }),
    ).toBe(true);
    expect(
      Value.Check(SecretsStoreListResultSchema, {
        entries: [{ ...metadata, kind: "secret", value: "must-not-cross-boundary" }],
      }),
    ).toBe(false);
    expect(
      Value.Check(SecretsStoreListResultSchema, {
        entries: [{ ...metadata, name: "SERVICE_URL", kind: "env" }],
      }),
    ).toBe(false);
  });

  it("validates store mutations and their reload status", () => {
    expect(
      Value.Check(SecretsStoreSetParamsSchema, {
        name: "SERVICE_API_KEY",
        value: "value",
        kind: "secret",
        allowedHosts: ["api.example.com"],
      }),
    ).toBe(true);
    expect(
      Value.Check(SecretsStoreSetParamsSchema, {
        name: "SERVICE_API_KEY",
        value: "value",
        kind: "secret",
        allowedHosts: ["api.example.com", "api.example.com"],
      }),
    ).toBe(false);
    expect(
      Value.Check(SecretsStoreSetParamsSchema, {
        name: "github-setup-11111111111111111111111111111111",
        value: "value",
        kind: "secret",
      }),
    ).toBe(true);
    expect(
      Value.Check(SecretsStoreDeleteParamsSchema, {
        name: "github-setup-11111111111111111111111111111111",
      }),
    ).toBe(true);
    expect(
      Value.Check(SecretsStoreSetParamsSchema, {
        name: "lowercase",
        value: "value",
        kind: "secret",
      }),
    ).toBe(false);
    expect(Value.Check(SecretsStoreDeleteParamsSchema, { name: "github-setup-token" })).toBe(false);
    expect(
      Value.Check(SecretsStoreListResultSchema, {
        entries: [
          { ...metadata, kind: "secret", allowedHosts: ["api.example.com"] },
          { ...metadata, name: "SERVICE_URL", kind: "env", value: "https://service.test" },
        ],
        ownerId: "owner-123",
      }),
    ).toBe(true);
    expect(
      Value.Check(SecretsStoreListResultSchema, {
        entries: [],
        ownerId: "",
      }),
    ).toBe(false);
    expect(
      Value.Check(SecretsStoreImportParamsSchema, {
        expectedOwnerId: "owner-123",
        inheritExistingKind: true,
        entries: [{ name: "SERVICE_URL", value: "https://service.test", kind: "env" }],
      }),
    ).toBe(true);
    expect(
      Value.Check(SecretsStoreImportParamsSchema, {
        inheritExistingKind: true,
        entries: [{ name: "SERVICE_URL", value: "https://service.test", kind: "env" }],
      }),
    ).toBe(false);
    expect(
      Value.Check(SecretsStoreAllowedHostsParamsSchema, {
        expectedOwnerId: "owner-123",
        name: "SERVICE_API_KEY",
        allowedHosts: ["api.example.com"],
      }),
    ).toBe(true);
    expect(
      Value.Check(SecretsStoreAllowedHostsParamsSchema, {
        name: "SERVICE_API_KEY",
        allowedHosts: ["api.example.com"],
      }),
    ).toBe(false);
    expect(
      Value.Check(SecretsStoreMutationResultSchema, {
        ok: true,
        reloaded: true,
        warningCount: 1,
      }),
    ).toBe(true);
  });

  it("keeps ownerId protocol-vintage metadata field-local without mutating NonEmptyString", () => {
    expect("x-openclaw-since" in NonEmptyString).toBe(false);
    expect("x-openclaw-since" in SecretsResolveParamsSchema.properties.commandName).toBe(false);
    expect("x-openclaw-since" in SecretsResolveParamsSchema.properties.targetIds.items).toBe(false);
    expect(SecretsStoreListResultSchema.properties.ownerId).toMatchObject({
      "x-openclaw-since": "2026.11",
    });
  });
});
