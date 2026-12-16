import { fileURLToPath } from "node:url";
import { parsePositiveInt } from "./lib/numeric-options.mjs";
import { compareReleaseVersions, parseReleaseVersion } from "./lib/release-version.mjs";
import {
  expandUpdateFirstHopCompatLanes,
  isUpdateFirstHopCompatLane,
  updateFirstHopCompatLaneName,
  UPDATE_FIRST_HOP_MISSING_LOAD_PATH_LANE,
} from "./lib/update-first-hop-lanes.mjs";
import {
  assertSupportedUpgradeSurvivorBaselineSpec,
  CUSTOM_PLUGIN_SIBLINGS_BASELINE,
  isPackageRecoveryScenario,
  normalizeUpgradeSurvivorBaselineSpec,
  packageRecoveryBaselines,
  parseUpgradeSurvivorBaselineSpecs,
  parseUpgradeSurvivorScenarios,
  supportsUpgradeSurvivorScenarioAtBaseline,
} from "./lib/upgrade-survivor-policy.mjs";

const BASELINE_SHARDED_LANES = new Set(["published-upgrade-survivor", "update-migration"]);
const LONG_LANE_JOB_TIMEOUT_MINUTES = new Map([["update-restart-auth", 75]]);
const LONG_LANE_ORDER = [
  "package-verification-recovery",
  "package-publication-recovery",
  "update-first-hop-compat",
  "update-restart-auth",
  "plugin-update",
  "acpx-openclaw-tools-bridge",
  "legacy-operator-state",
  "root-managed-vps-upgrade",
];

function splitTokens(raw) {
  return [
    ...new Set(
      String(raw ?? "")
        .split(/[,\s]+/u)
        .filter(Boolean),
    ),
  ];
}

function sanitizeLabel(value) {
  return (
    String(value)
      .replace(/^openclaw@/u, "")
      .replace(/[^A-Za-z0-9._-]+/g, "-")
      .replace(/^-+|-+$/g, "") || "targeted"
  );
}

/**
 * @param {{
 *   groupSize?: number | string;
 *   maxParallel?: number | string;
 *   lanes?: string;
 *   upgradeSurvivorBaseline?: string;
 *   upgradeSurvivorBaselineScope?: "all-scenarios" | "legacy-operator-state";
 *   upgradeSurvivorBaselines?: string;
 *   upgradeSurvivorScenarios?: string;
 * }} [options]
 * @returns {{
 *   docker_lanes: string;
 *   label: string;
 *   published_upgrade_survivor_baselines?: string;
 *   published_upgrade_survivor_scenarios?: string;
 *   timeout_minutes?: number;
 * }[]}
 */
export function planTargetedDockerLaneGroups({
  groupSize = 1,
  maxParallel = 32,
  lanes,
  upgradeSurvivorBaseline,
  upgradeSurvivorBaselineScope = "all-scenarios",
  upgradeSurvivorBaselines = "",
  upgradeSurvivorScenarios = "",
} = {}) {
  const selectedLanes = expandUpdateFirstHopCompatLanes(splitTokens(lanes));
  if (selectedLanes.length === 0) {
    throw new Error("docker_lanes is required when planning targeted Docker lane groups.");
  }

  const parsedGroupSize = parsePositiveInt(groupSize, "groupSize");
  const capacity = parsePositiveInt(maxParallel, "maxParallel");
  if (!["all-scenarios", "legacy-operator-state"].includes(upgradeSurvivorBaselineScope)) {
    throw new Error("Unknown upgrade survivor baseline scope.");
  }
  const baselineSpecs = parseUpgradeSurvivorBaselineSpecs(upgradeSurvivorBaselines);
  const predecessor = normalizeUpgradeSurvivorBaselineSpec(upgradeSurvivorBaseline);
  baselineSpecs.forEach(assertSupportedUpgradeSurvivorBaselineSpec);
  assertSupportedUpgradeSurvivorBaselineSpec(predecessor);
  const hasExpandedSurvivorScenarios = splitTokens(upgradeSurvivorScenarios).length > 0;
  if (
    hasExpandedSurvivorScenarios &&
    baselineSpecs.every((baseline) => parseReleaseVersion(baseline.replace(/^openclaw@/u, "")))
  ) {
    baselineSpecs.sort(
      (left, right) =>
        compareReleaseVersions(right.replace(/^openclaw@/u, ""), left.replace(/^openclaw@/u, "")) ??
        0,
    );
  }
  const requestedScenarios = selectedLanes.some((lane) => BASELINE_SHARDED_LANES.has(lane))
    ? parseUpgradeSurvivorScenarios(upgradeSurvivorScenarios)
    : [];
  const recoveryScenarios = requestedScenarios.filter(isPackageRecoveryScenario);
  const survivorScenarios = requestedScenarios.filter(
    (scenario) => !isPackageRecoveryScenario(scenario),
  );
  let pairedScenarios;
  if (
    upgradeSurvivorBaselineScope === "legacy-operator-state" &&
    selectedLanes.some((lane) => BASELINE_SHARDED_LANES.has(lane))
  ) {
    if (!predecessor || !/^openclaw@\d{4}\.\d+\.\d+(?:-\d+)?$/u.test(predecessor)) {
      throw new Error("Supported-line pairing requires an exact published predecessor.");
    }
    if (baselineSpecs.length === 0) {
      throw new Error("Supported-line pairing requires resolved baselines.");
    }
    const requested = requestedScenarios.length > 0 ? survivorScenarios : ["base"];
    pairedScenarios = new Map(baselineSpecs.map((baseline) => [baseline, []]));
    for (const scenario of requested) {
      const baselines =
        scenario === "custom-plugin-siblings"
          ? [CUSTOM_PLUGIN_SIBLINGS_BASELINE]
          : scenario === "legacy-operator-state"
            ? baselineSpecs
            : [predecessor];
      for (const baseline of baselines) {
        if (!supportsUpgradeSurvivorScenarioAtBaseline(scenario, baseline)) {
          continue;
        }
        const scenarios = pairedScenarios.get(baseline) ?? [];
        scenarios.push(scenario);
        pairedScenarios.set(baseline, scenarios);
      }
    }
  }
  const groups = [];
  let pendingLanes = [];

  const addGroup = (group) => {
    const groupLanes = splitTokens(group.docker_lanes);
    if (
      hasExpandedSurvivorScenarios &&
      groupLanes.some((lane) => BASELINE_SHARDED_LANES.has(lane))
    ) {
      group.timeout_minutes = 90;
    }
    for (const lane of groupLanes) {
      const minutes = LONG_LANE_JOB_TIMEOUT_MINUTES.get(lane);
      if (minutes !== undefined && (group.timeout_minutes ?? 60) < minutes) {
        group.timeout_minutes = minutes;
      }
    }
    groups.push(group);
  };

  const flushPending = () => {
    if (pendingLanes.length === 0) {
      return;
    }
    const first = sanitizeLabel(pendingLanes[0]);
    const last = sanitizeLabel(pendingLanes[pendingLanes.length - 1]);
    const label = pendingLanes.length === 1 ? first : `${first}--${last}`;
    addGroup({ docker_lanes: pendingLanes.join(" "), label });
    pendingLanes = [];
  };

  const addRecoveryGroups = (lane) => {
    for (const scenario of recoveryScenarios) {
      for (const baseline of packageRecoveryBaselines(scenario)) {
        const name = `${lane}-${sanitizeLabel(baseline)}-${scenario}`;
        addGroup({
          docker_lanes: name,
          label: name,
          published_upgrade_survivor_baselines: baseline,
          published_upgrade_survivor_scenarios: scenario,
          timeout_minutes: 90,
        });
      }
    }
  };

  for (const lane of selectedLanes) {
    if (
      BASELINE_SHARDED_LANES.has(lane) &&
      recoveryScenarios.length > 0 &&
      survivorScenarios.length === 0
    ) {
      flushPending();
      addRecoveryGroups(lane);
      continue;
    }
    if (BASELINE_SHARDED_LANES.has(lane) && pairedScenarios) {
      flushPending();
      for (const [baseline, scenarios] of pairedScenarios) {
        const label = `${sanitizeLabel(lane)}-${sanitizeLabel(baseline)}`;
        for (const [index, scenario] of scenarios.entries()) {
          addGroup({
            docker_lanes: lane,
            label: scenarios.length > 1 ? `${label}-scenarios-${index + 1}` : label,
            published_upgrade_survivor_baselines: baseline,
            published_upgrade_survivor_scenarios: scenario,
          });
        }
      }
      addRecoveryGroups(lane);
      continue;
    }
    if (BASELINE_SHARDED_LANES.has(lane) && requestedScenarios.length > 1) {
      flushPending();
      for (const baselineSpec of baselineSpecs.length > 0 ? baselineSpecs : [undefined]) {
        const label = [lane, baselineSpec].filter(Boolean).map(sanitizeLabel).join("-");
        for (const [index, scenario] of survivorScenarios.entries()) {
          addGroup({
            docker_lanes: lane,
            label: `${label}-scenarios-${index + 1}`,
            ...(baselineSpec ? { published_upgrade_survivor_baselines: baselineSpec } : {}),
            published_upgrade_survivor_scenarios: scenario,
          });
        }
      }
      addRecoveryGroups(lane);
      continue;
    }
    if (BASELINE_SHARDED_LANES.has(lane) && baselineSpecs.length > 1) {
      flushPending();
      for (const baselineSpec of baselineSpecs) {
        addGroup({
          docker_lanes: lane,
          label: `${sanitizeLabel(lane)}-${sanitizeLabel(baselineSpec)}`,
          published_upgrade_survivor_baselines: baselineSpec,
        });
      }
      addRecoveryGroups(lane);
      continue;
    }

    pendingLanes.push(lane);
    if (pendingLanes.length >= parsedGroupSize) {
      flushPending();
    }
  }

  flushPending();
  if (groups.length > 256) {
    throw new Error(
      `Targeted Docker coverage requires ${groups.length} jobs, exceeding the GitHub Actions matrix limit of 256. Split the requested baselines or scenarios across workflow runs; no coverage was dropped.`,
    );
  }
  if (hasExpandedSurvivorScenarios) {
    const priority = (group) =>
      Math.min(
        ...splitTokens(
          `${group.docker_lanes} ${group.published_upgrade_survivor_scenarios ?? ""}`,
        ).map((lane) => {
          const family = lane.startsWith("update-first-hop-compat-")
            ? "update-first-hop-compat"
            : lane;
          const index =
            family === "acpx-openclaw-tools-bridge" && capacity !== 64
              ? -1
              : LONG_LANE_ORDER.indexOf(family);
          return index < 0 ? LONG_LANE_ORDER.length : index;
        }),
      );
    groups.sort((left, right) => priority(left) - priority(right));
    if (
      capacity === 64 &&
      parsedGroupSize === 1 &&
      groups.length > capacity &&
      upgradeSurvivorBaselineScope === "all-scenarios" &&
      requestedScenarios.length === 3 &&
      requestedScenarios.includes("base") &&
      requestedScenarios.includes("legacy-operator-state") &&
      requestedScenarios.includes("custom-plugin-siblings")
    ) {
      const overflow = groups.findLastIndex(
        (group, index) =>
          index >= capacity &&
          group.docker_lanes === "published-upgrade-survivor" &&
          group.published_upgrade_survivor_scenarios === "base",
      );
      const ordinary = groups.findLastIndex(
        (group, index) =>
          index < capacity &&
          !group.published_upgrade_survivor_baselines &&
          !group.published_upgrade_survivor_scenarios &&
          priority(group) === LONG_LANE_ORDER.length,
      );
      if (overflow >= 0 && ordinary >= 0) {
        [groups[ordinary], groups[overflow]] = [groups[overflow], groups[ordinary]];
      }
    }
  }
  return groups;
}

const isMain = process.argv[1] ? fileURLToPath(import.meta.url) === process.argv[1] : false;

// Admission enumerates the full request before acquiring C. Only the execution
// matrix can narrow it, using the schema pair bound to that exact selected SHA.
async function executionLanes() {
  const lanes = expandUpdateFirstHopCompatLanes(splitTokens(process.env.LANES));
  const isSource = (lane) =>
    isUpdateFirstHopCompatLane(lane) && lane !== UPDATE_FIRST_HOP_MISSING_LOAD_PATH_LANE;
  if (!lanes.some(isSource)) {
    return lanes;
  }
  const target = JSON.parse(process.env.FIRST_HOP_TARGET || "null");
  if (
    !/^[0-9a-f]{40}$/u.test(target?.sha) ||
    target.sha !== process.env.SELECTED_SHA ||
    ![target.state, target.agent].every((value) => Number.isSafeInteger(value) && value >= 0)
  ) {
    throw new Error("missing or inconsistent admitted first-hop target");
  }
  const { supportsUpdateSchemas } = await import("./lib/update-compat-contract.mjs");
  const { default: inventory } = await import("./lib/update-compat-inventory.json", {
    with: { type: "json" },
  });
  const releases = new Map(
    inventory.releases.map((release) => [
      updateFirstHopCompatLaneName(release.version),
      release.schemaVersions,
    ]),
  );
  if (!releases.size || releases.size !== inventory.releases.length) {
    throw new Error("invalid first-hop inventory");
  }
  const unsupported = [];
  const supported = lanes.filter((lane) => {
    if (!isSource(lane)) {
      return true;
    }
    const source = releases.get(lane);
    if (!source || !supportsUpdateSchemas(source, source)) {
      throw new Error("invalid first-hop source schemas");
    }
    if (supportsUpdateSchemas(source, target)) {
      return true;
    }
    unsupported.push(lane);
    return false;
  });
  if (unsupported.length) {
    console.error(
      JSON.stringify({
        firstHop: "unsupported",
        target,
        count: unsupported.length,
        lanes: unsupported.slice(0, 32),
      }),
    );
  }
  return supported;
}

if (isMain) {
  const options = {
    groupSize: process.env.GROUP_SIZE,
    maxParallel: process.env.MAX_PARALLEL,
    lanes: (await executionLanes()).join(" "),
    upgradeSurvivorBaseline: process.env.OPENCLAW_UPGRADE_SURVIVOR_BASELINE_SPEC,
    upgradeSurvivorBaselineScope: process.env.OPENCLAW_UPGRADE_SURVIVOR_BASELINE_SCOPE,
    upgradeSurvivorBaselines: process.env.OPENCLAW_UPGRADE_SURVIVOR_BASELINE_SPECS,
    upgradeSurvivorScenarios: process.env.OPENCLAW_UPGRADE_SURVIVOR_SCENARIOS,
  };
  let groups = planTargetedDockerLaneGroups(options);
  if (process.argv.length > 2) {
    if (process.argv[2] !== "--check-baselines" || !process.argv[3] || process.argv.length !== 4) {
      throw new Error(
        "Usage: plan-targeted-docker-lane-groups.mjs [--check-baselines <evidence-dir>]",
      );
    }
    const { checkUpgradeSurvivorBaselines } =
      await import("./lib/upgrade-survivor-baseline-check.mjs");
    groups = await checkUpgradeSurvivorBaselines(groups, {
      evidenceDir: process.argv[3],
      baseline: options.upgradeSurvivorBaseline,
      baselines: options.upgradeSurvivorBaselines,
      scenarios: options.upgradeSurvivorScenarios,
    });
  }
  process.stdout.write(JSON.stringify(groups));
}
