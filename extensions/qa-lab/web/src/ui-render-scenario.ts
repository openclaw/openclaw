import type { QaLabScenarioOutcome } from "../../api.js";
import type { SeedScenario } from "./ui-types.js";

export type ScenarioOutcomeLookup = (scenario: SeedScenario) => QaLabScenarioOutcome | null;

export function createScenarioOutcomeLookup(
  outcomes: QaLabScenarioOutcome[] | undefined,
): ScenarioOutcomeLookup {
  if (!outcomes?.length) {
    return () => null;
  }
  const byId = new Map<string, QaLabScenarioOutcome>();
  const byName = new Map<string, QaLabScenarioOutcome>();
  return (scenario) => {
    if (byId.size === 0) {
      for (const outcome of outcomes) {
        const { id, name } = outcome;
        if (!byId.has(id)) {
          byId.set(id, outcome);
        }
        if (!byName.has(name)) {
          byName.set(name, outcome);
        }
      }
    }
    return byId.get(scenario.id) ?? byName.get(scenario.title) ?? null;
  };
}
