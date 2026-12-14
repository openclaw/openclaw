import fs from "node:fs";
import { beforeAll, beforeEach, expect, it } from "vitest";
import {
  collectPluginSdkSurfaceReport,
  evaluatePluginSdkSurfaceReport,
  readPluginSdkSurfaceBudgets,
} from "../../scripts/plugin-sdk-surface-report.mts";

type SurfaceReport = Awaited<ReturnType<typeof collectPluginSdkSurfaceReport>>;
let baseReport: SurfaceReport;
let surfaceReport: SurfaceReport;
function failures(budget?: string, value: number | Record<string, number> = 0) {
  const env = budget ? { [`OPENCLAW_PLUGIN_SDK_MAX_${budget}`]: JSON.stringify(value) } : {};
  return evaluatePluginSdkSurfaceReport(surfaceReport, readPluginSdkSurfaceBudgets(env));
}

beforeAll(async () => {
  baseReport = await collectPluginSdkSurfaceReport();
});
beforeEach(() => {
  surfaceReport = structuredClone(baseReport);
});

it("accepts frozen named facades while rejecting missing deprecated reexports", () => {
  expect(surfaceReport.deprecatedBarrelWithoutReexports).toEqual([]);
  surfaceReport.deprecatedBarrelWithoutReexports = ["fixture-facade"];
  expect(failures()).toContain("deprecated barrel entrypoints without reexports: fixture-facade");
});

it("keeps approval store internals out of public approval helpers", () => {
  const source = fs.readFileSync("src/plugin-sdk/exec-approvals-runtime.ts", "utf8");
  expect(source).not.toMatch(/export\s+(?:type\s+)?\*\s+from\s+["'][^"']*exec-approvals/u);

  expect(source).not.toMatch(
    /ensureExecApprovalsSnapshot|persistAllowAlwaysDecisionLocked|recordAllowlistMatchesUseLocked|resolveExecApprovalsLocked|restoreExecApprovalsSnapshotLocked|updateExecApprovals/u,
  );
});
