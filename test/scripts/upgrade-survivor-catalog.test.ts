import { describe, expect, it } from "vitest";
import {
  isTrustedHarnessOwnedUpgradeSurvivorScenario,
  parseUpgradeSurvivorScenarios,
  readUpgradeSurvivorScenarioCatalog,
  supportsUpgradeSurvivorScenarioAtBaseline,
} from "../../scripts/lib/upgrade-survivor-policy.mjs";

const scenarios = { scenarios: ["base"], assertionOnlyScenarios: ["codex-allowlist-survival"] };
describe("inert upgrade-survivor catalog", () => {
  it("runs manual boot plugin convergence against resolved published baselines when selected", () => {
    const scenario = "boot-plugin-convergence";
    expect(parseUpgradeSurvivorScenarios(scenario)).toEqual([scenario]);
    expect(isTrustedHarnessOwnedUpgradeSurvivorScenario(scenario)).toBe(true);
    for (const aggregate of ["far-reaching", "reported-issues"]) {
      expect(parseUpgradeSurvivorScenarios(aggregate)).not.toContain(scenario);
    }
    for (const baseline of ["openclaw@latest", "openclaw@2026.11.10", "openclaw@2026.11.9"]) {
      expect(supportsUpgradeSurvivorScenarioAtBaseline(scenario, baseline)).toBe(true);
    }
  });
  it("keeps late plugin failure explicit on the existing trusted harness", () => {
    expect(parseUpgradeSurvivorScenarios("late-plugin-failure")).toEqual(["late-plugin-failure"]);
    expect(isTrustedHarnessOwnedUpgradeSurvivorScenario("late-plugin-failure")).toBe(true);
    for (const aggregate of ["far-reaching", "reported-issues"]) {
      expect(parseUpgradeSurvivorScenarios(aggregate)).not.toContain("late-plugin-failure");
    }
  });
  it("keeps the shipped group-only fixture explicit and pinned to its audited baseline", () => {
    expect(parseUpgradeSurvivorScenarios("session-share")).toEqual(["session-share"]);
    expect(parseUpgradeSurvivorScenarios("far-reaching")).not.toContain("session-share");
    expect(parseUpgradeSurvivorScenarios("reported-issues")).not.toContain("session-share");
    expect(supportsUpgradeSurvivorScenarioAtBaseline("session-share", "openclaw@2026.10.7")).toBe(
      true,
    );
    for (const baseline of ["openclaw@latest", "openclaw@2026.9.7", "openclaw@2026.10.6"]) {
      expect(supportsUpgradeSurvivorScenarioAtBaseline("session-share", baseline)).toBe(false);
    }
  });
  it.each([{}, { oldestSupportedBaseline: "2026.6.34" }, { oldestSupportedBaseline: null }])(
    "reads historical and candidate-owned catalog data: %j",
    (extra) => {
      expect(
        readUpgradeSurvivorScenarioCatalog(JSON.stringify({ ...scenarios, ...extra })),
      ).toEqual(["base", "codex-allowlist-survival"]);
    },
  );
  it.each([
    { oldestSupportedBaseline: "latest" },
    { oldestSupportedBaseline: "2026.9.7-beta.1" },
    { oldestSupportedBaseline: " 2026.6.34" },
    { oldestSupportedBaseline: 2026 },
    { oldestSupportedBaseline: {} },
    { oldestSupportedBaseline: "2026.6.34", extra: true },
    { extra: true },
    { scenarios: [] },
    { scenarios: ["base", "base"] },
    { assertionOnlyScenarios: ["base"] },
    { scenarios: ["process.exit(0)"] },
  ])("refuses undeclared or malformed catalog data: %j", (extra) => {
    expect(
      readUpgradeSurvivorScenarioCatalog(JSON.stringify({ ...scenarios, ...extra })),
    ).toBeUndefined();
  });
});
