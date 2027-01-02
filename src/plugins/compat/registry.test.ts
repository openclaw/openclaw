import { describe, expect, it } from "vitest";
import { listPluginCompatRecords, type PluginCompatCode } from "./registry.js";

const datePattern = /^\d{4}-\d{2}-\d{2}$/u;
const removalDatePendingCompatCodes = new Set<PluginCompatCode>([
  "plugin-sdk-tool-plugin-public-demotion",
  "agent-harness-sdk-alias",
  "plugin-sdk-shipped-channel-setup-exports",
]);
function expectNonEmptyStringList(values: readonly string[], label: string) {
  expect(values, label).toEqual([expect.stringMatching(/\S/u), ...values.slice(1)]);
  for (const value of values) {
    expect(value, label).toMatch(/\S/u);
  }
}

describe("plugin compatibility registry", () => {
  it("assigns each GitHub publication method to one compatibility record", () => {
    const prefix = "GatewayRequestHandlerOptions.context.githubPublicationService.";
    const actual = listPluginCompatRecords().flatMap(({ code, surfaces }) =>
      surfaces
        .filter((surface) => surface.startsWith(prefix))
        .map((surface) => `${code}:${surface.slice(prefix.length)}`),
    );
    const methods = [
      "requestForSession",
      "requestForClaim",
      "requestPersonalForSession",
      "confirmPersonal",
      "deferClaimPreparation",
      "deferOrphanedRequests",
      "listUnreportedResults",
      "markReported",
      "read",
      "personalStatus",
    ];
    expect(actual.toSorted()).toEqual(
      methods.map((method) => `github-publication-native-callbacks:${method}`).toSorted(),
    );
  });

  it("keeps every record actionable", () => {
    for (const record of listPluginCompatRecords()) {
      expect(record.docsPath, record.code).toMatch(/^\//u);
      if (record.status === "deprecated") {
        expect(record.deprecated, record.code).toMatch(datePattern);
        expect(record.warningStarts, record.code).toMatch(datePattern);
        if (record.removalGate !== undefined) {
          expect(record.removalGate, record.code).toBe("stable-deprecation-period");
          expect(record.removeAfter, record.code).toBeUndefined();
        } else if (removalDatePendingCompatCodes.has(record.code)) {
          expect(record.removeAfter, record.code).toBeUndefined();
        } else {
          expect(record.removeAfter, record.code).toMatch(datePattern);
        }
        expect(record.replacement, record.code).toMatch(/\S/u);
      }
      expectNonEmptyStringList(record.surfaces, `${record.code}: surfaces`);
      expectNonEmptyStringList(record.diagnostics, `${record.code}: diagnostics`);
    }
  });

  it("tracks synchronous placement reads under one stable release condition", () => {
    const records = listPluginCompatRecords();
    const prefix = "GatewayRequestHandlerOptions.context.workerSessionPlacementService.";
    for (const method of ["get", "getMany", "list", "listForReconcile"]) {
      const owners = records.filter(({ surfaces }) =>
        surfaces.some((surface) => surface === prefix + method),
      );
      expect(owners, method).toMatchObject([
        { code: "gateway-placement-sync-results", removalGate: "stable-deprecation-period" },
      ]);
      expect(owners[0]?.removeAfter, method).toBeUndefined();
    }
  });
});
