import { describe, it } from "vitest";
import {
  DevicePairSetupCodeResultSchema,
  DevicePairSetupCompletedEventSchema,
  DevicePairSetupStatusParamsSchema,
  DevicePairSetupStatusResultSchema,
} from "./devices.js";
import { accepts, rejects } from "./schema.test-support.js";

describe("device pairing setup schemas", () => {
  it("accepts current and older-v4 setup results without exposing the bootstrap credential", () => {
    const result = {
      setupId: "setup-123",
      expiresAtMs: 1_800_000_000_000,
      setupCode: "opaque-code",
      gatewayUrl: "wss://gateway.example",
      auth: "token",
      urlSource: "gateway.remote.url",
      access: "full",
    };

    accepts(DevicePairSetupCodeResultSchema, result);
    rejects(DevicePairSetupCodeResultSchema, { ...result, bootstrapToken: "secret" });
    const { setupId: _setupId, expiresAtMs: _expiresAtMs, ...legacyResult } = result;
    accepts(DevicePairSetupCodeResultSchema, legacyResult);
    rejects(DevicePairSetupCodeResultSchema, { ...result, setupId: "" });
    rejects(DevicePairSetupCodeResultSchema, { ...result, expiresAtMs: -1 });
  });

  it.each(["full", "limited", "node"] as const)(
    "accepts a closed %s setup completion event",
    (access) => {
      const event = {
        setupId: "setup-123",
        deviceId: "device-123",
        deviceName: "Phone",
        access,
        ts: 1_800_000_000_001,
      };
      accepts(DevicePairSetupCompletedEventSchema, event);
      rejects(DevicePairSetupCompletedEventSchema, { ...event, bootstrapToken: "secret" });
    },
  );

  it("requires an exact setup id on the reconcile request", () => {
    accepts(DevicePairSetupStatusParamsSchema, { setupId: "setup-123" });
    rejects(DevicePairSetupStatusParamsSchema, { setupId: "" });
    rejects(DevicePairSetupStatusParamsSchema, {});
    rejects(DevicePairSetupStatusParamsSchema, {
      setupId: "setup-123",
      bootstrapToken: "secret",
    });
  });

  it("carries the same completion payload as the broadcast, or none at all", () => {
    const completion = {
      setupId: "setup-123",
      deviceId: "device-123",
      access: "limited",
      ts: 1_800_000_000_001,
    };

    accepts(DevicePairSetupStatusResultSchema, {});
    accepts(DevicePairSetupStatusResultSchema, { completion });
    accepts(DevicePairSetupStatusResultSchema, { deliveryUncertain: completion });
    rejects(DevicePairSetupStatusResultSchema, {
      completion: { ...completion, retainUntilMs: 1_800_000_600_000 },
    });
    rejects(DevicePairSetupStatusResultSchema, { completion: { setupId: "a" } });
  });
});
