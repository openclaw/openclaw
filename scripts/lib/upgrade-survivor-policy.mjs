import { compareReleaseVersions, parseReleaseVersion } from "./release-version.mjs";
import catalog from "./upgrade-survivor-scenarios.json" with { type: "json" };

const UPGRADE_SURVIVOR_SCENARIOS = Object.freeze(catalog.scenarios);
export const UPGRADE_SURVIVOR_ASSERTION_SCENARIOS = Object.freeze([
  ...UPGRADE_SURVIVOR_SCENARIOS,
  ...catalog.assertionOnlyScenarios,
]);

export const MINIMUM_UPGRADE_SURVIVOR_BASELINE = "2026.6.1";
export const CUSTOM_PLUGIN_SIBLINGS_BASELINE = "openclaw@2026.9.4";

export const FAILURE_HISTORY_SOURCES = {
  "2026.9.37": "81da850122080b7187816ab70f145f3bc9e5efff",
  "2026.10.35": "eff307fab400f14a0021b55edf63401d748cd5a7",
  "2026.12.14": "2b74bd89eaeb454340f892c909d8c50dba9dff15",
};

const PACKAGE_RECOVERY_BASELINES = ["openclaw@2026.9.8", "openclaw@2026.9.9"];
export function isPackageRecoveryScenario(scenario) {
  return (
    scenario === "package-publication-recovery" ||
    scenario === "package-verification-recovery" ||
    scenario === "package-stranded-first-hop"
  );
}
export function packageRecoveryBaselines(scenario) {
  return scenario === "package-stranded-first-hop"
    ? ["openclaw@2026.9.7"]
    : PACKAGE_RECOVERY_BASELINES;
}

export function usesStructuredToolSearchAtBaseline(baselineVersion) {
  const comparison = compareReleaseVersions(baselineVersion ?? "", "2026.9.7");
  return comparison !== null && comparison >= 0;
}

export function usesCronOwnerAtBaseline(baselineVersion) {
  const comparison = compareReleaseVersions(baselineVersion ?? "", "2026.7.1");
  return comparison !== null && comparison >= 0;
}

const scenarioMinimumBaselines = new Map([
  ["custom-plugin-siblings", CUSTOM_PLUGIN_SIBLINGS_BASELINE],
  ["legacy-operator-state", "openclaw@2026.6.34"],
  ["mobile-pairing-reconnect", "openclaw@2026.7.1"],
  ["watchos-direct-node", "openclaw@2026.8.1"],
]);

const TRUSTED_HARNESS_OWNED_SCENARIOS = new Set([
  "saved-notice-history",
  "git-release",
  "pnpm-first-hop",
  "release-update",
  "mobile-pairing-reconnect",
  "abandoned-update",
  "boot-plugin-convergence",
  "projects-doctor",
  "channel-owner-policy",
  "projects-startup-migration",
  "workshop-doctor-recovery",
  "update-report-recovery",
  "cron-owner-doctor",
  "cron-requester-admission",
]);

export function isTrustedHarnessOwnedUpgradeSurvivorScenario(scenario) {
  return TRUSTED_HARNESS_OWNED_SCENARIOS.has(scenario);
}

const aggregateScenarios = UPGRADE_SURVIVOR_SCENARIOS.filter(
  (scenario) =>
    scenario !== "saved-notice-history" &&
    scenario !== "abandoned-update" &&
    scenario !== "boot-plugin-convergence" &&
    scenario !== "git-release" &&
    scenario !== "pnpm-first-hop" &&
    scenario !== "release-update" &&
    scenario !== "backup-schedule" &&
    scenario !== "session-share" &&
    scenario !== "missing-configured-plugin-migration" &&
    scenario !== "missing-load-path" &&
    scenario !== "projects-doctor" &&
    scenario !== "channel-owner-policy" &&
    scenario !== "projects-startup-migration" &&
    scenario !== "workshop-doctor-recovery" &&
    scenario !== "update-report-recovery" &&
    scenario !== "cron-owner-doctor" &&
    scenario !== "cron-requester-admission" &&
    scenario !== "mobile-pairing-reconnect" &&
    scenario !== "watchos-direct-node" &&
    scenario !== "prerelease-plugin-registry" &&
    scenario !== "auth-profile-v2026-7-2-beta-5" &&
    scenario !== "recovery-cleanup",
);
const scenarioAliases = new Map([
  ["reported-issues", aggregateScenarios.filter((scenario) => scenario !== "sqlite-volume")],
  ["far-reaching", aggregateScenarios],
]);

export function readUpgradeSurvivorScenarioCatalog(text, { includeAssertionOnly = true } = {}) {
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  const hasBaseline = Object.hasOwn(value, "oldestSupportedBaseline");
  if (
    Object.keys(value).length !== (hasBaseline ? 3 : 2) ||
    !Array.isArray(value.scenarios) ||
    value.scenarios.length === 0 ||
    !Array.isArray(value.assertionOnlyScenarios)
  ) {
    return undefined;
  }
  if (hasBaseline && value.oldestSupportedBaseline !== null) {
    if (typeof value.oldestSupportedBaseline !== "string") {
      return undefined;
    }
    const baseline = parseReleaseVersion(value.oldestSupportedBaseline);
    if (
      !baseline ||
      baseline.channel !== "stable" ||
      baseline.version !== value.oldestSupportedBaseline
    ) {
      return undefined;
    }
  }
  const scenarios = [...value.scenarios, ...value.assertionOnlyScenarios];
  if (
    !scenarios.every(
      (scenario) => typeof scenario === "string" && /^[a-z0-9][a-z0-9-]*$/u.test(scenario),
    ) ||
    new Set(scenarios).size !== scenarios.length
  ) {
    return undefined;
  }
  return includeAssertionOnly ? scenarios : value.scenarios;
}

export function normalizeUpgradeSurvivorBaselineSpec(raw) {
  const value = raw?.trim() ?? "";
  if (!value) {
    return undefined;
  }
  const spec = value.startsWith("openclaw@") ? value : `openclaw@${value}`;
  if (
    !/^openclaw@(?:alpha|beta|latest|[0-9]{4}\.[0-9]+\.[0-9]+(?:-(?:[0-9]+|alpha\.[0-9]+|beta\.[0-9]+))?)$/u.test(
      spec,
    )
  ) {
    throw new Error(
      `invalid published upgrade survivor baseline: ${JSON.stringify(
        value,
      )}. Expected openclaw@latest, openclaw@beta, openclaw@alpha, or openclaw@YYYY.M.PATCH.`,
    );
  }
  return spec;
}

export function parseUpgradeSurvivorBaselineSpecs(raw) {
  if (!raw) {
    return [];
  }
  return [
    ...new Set(
      raw
        .split(/[,\s]+/u)
        .map(normalizeUpgradeSurvivorBaselineSpec)
        .filter((spec) => spec !== undefined),
    ),
  ];
}

export function assertSupportedUpgradeSurvivorBaselineSpec(spec) {
  if (!spec || /^openclaw@(alpha|beta|latest)$/u.test(spec)) {
    return;
  }
  const version = parseReleaseVersion(spec.replace(/^openclaw@/u, ""));
  if (!version) {
    throw new Error(`invalid published upgrade survivor baseline: ${spec}`);
  }
  if (compareReleaseVersions(version.baseVersion, MINIMUM_UPGRADE_SURVIVOR_BASELINE) === -1) {
    throw new Error(
      `Published upgrade survivor baselines must be ${MINIMUM_UPGRADE_SURVIVOR_BASELINE} or newer; got ${spec}. Upgrade pre-June installs through OpenClaw 2026.9.5 and run Doctor first.`,
    );
  }
}

function normalizeUpgradeSurvivorScenario(raw) {
  const value = raw?.trim() ?? "";
  if (!value) {
    return undefined;
  }
  if (!UPGRADE_SURVIVOR_SCENARIOS.includes(value)) {
    throw new Error(
      `invalid published upgrade survivor scenario: ${JSON.stringify(
        value,
      )}. Expected one of: ${UPGRADE_SURVIVOR_SCENARIOS.join(", ")}, reported-issues, or far-reaching.`,
    );
  }
  return value;
}

export function parseUpgradeSurvivorScenarios(raw) {
  if (!raw) {
    return [];
  }
  return [
    ...new Set(
      raw
        .split(/[,\s]+/u)
        .map((token) => token.trim())
        .filter(Boolean)
        .flatMap((token) => scenarioAliases.get(token) ?? [token])
        .map(normalizeUpgradeSurvivorScenario)
        .filter((scenario) => scenario !== undefined),
    ),
  ];
}

function parsePublishedReleaseVersion(spec) {
  const match = /^openclaw@([0-9]{4})\.([0-9]+)\.([0-9]+)/u.exec(spec ?? "");
  if (!match) {
    return null;
  }
  return {
    year: Number(match[1]),
    month: Number(match[2]),
    patch: Number(match[3]),
  };
}

function comparePublishedReleaseVersion(a, b) {
  return a.year - b.year || a.month - b.month || a.patch - b.patch;
}

export function supportsUpgradeSurvivorScenarioAtBaseline(scenario, baselineSpec) {
  if (scenario === "saved-notice-history") {
    return Object.hasOwn(FAILURE_HISTORY_SOURCES, (baselineSpec ?? "").replace(/^openclaw@/u, ""));
  }
  if (scenario === "git-release") {
    return ["openclaw@2026.11.12", "openclaw@2026.11.13", "openclaw@2026.12.1-beta.2"].includes(
      baselineSpec,
    );
  }
  if (scenario === "pnpm-first-hop") {
    return [
      "openclaw@2026.11.5",
      "openclaw@2026.11.12",
      "openclaw@2026.11.13",
      "openclaw@2026.12.1-beta.2",
    ].includes(baselineSpec);
  }
  if (isPackageRecoveryScenario(scenario)) {
    return packageRecoveryBaselines(scenario).includes(baselineSpec);
  }
  if (scenario === "backup-schedule") {
    return baselineSpec === "openclaw@2026.9.7";
  }
  if (scenario === "session-share") {
    return baselineSpec === "openclaw@2026.10.7";
  }
  if (scenario === "missing-load-path") {
    const release = parseReleaseVersion((baselineSpec ?? "").replace(/^openclaw@/u, ""));
    if (!release) {
      return true;
    }
    const comparison = compareReleaseVersions(release.version, "2026.7.2-beta.5");
    return comparison !== null && comparison >= 0;
  }
  const version = parsePublishedReleaseVersion(baselineSpec);
  if (scenario === "cron-requester-admission") {
    return (
      baselineSpec === "openclaw@2026.11.5" ||
      baselineSpec === "openclaw@2026.12.7" ||
      baselineSpec === "openclaw@2026.12.8"
    );
  }
  if (scenario === "cron-owner-doctor") {
    return baselineSpec === "openclaw@2026.9.4" || baselineSpec === "openclaw@2026.9.7";
  }
  if (
    scenario === "projects-doctor" ||
    scenario === "channel-owner-policy" ||
    scenario === "projects-startup-migration"
  ) {
    return baselineSpec === "openclaw@2026.9.4";
  }
  if (scenario === "abandoned-update") {
    return baselineSpec === "openclaw@2026.9.4" || baselineSpec === "openclaw@2026.9.3";
  }
  if (scenario === "missing-configured-plugin-migration") {
    return baselineSpec === "openclaw@2026.9.2";
  }
  if (scenario === "workshop-doctor-recovery") {
    return baselineSpec === "openclaw@2026.9.4";
  }
  if (scenario === "update-report-recovery") {
    return baselineSpec === "openclaw@2026.9.6";
  }
  const minimumBaseline = scenarioMinimumBaselines.get(scenario);
  return (
    !minimumBaseline ||
    !version ||
    comparePublishedReleaseVersion(version, parsePublishedReleaseVersion(minimumBaseline)) >= 0
  );
}
