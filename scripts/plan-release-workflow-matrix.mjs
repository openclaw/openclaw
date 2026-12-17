import { isDirectRunUrl } from "./lib/direct-run.mjs";
import { parseLaneSelection } from "./lib/docker-e2e-plan.mts";
import { allReleasePathLanes, releasePathChunkLanes } from "./lib/docker-e2e-scenarios.mts";
import { createPluginPrereleaseTestPlan } from "./lib/plugin-prerelease-test-plan.mts";
import { parseUpgradeSurvivorBaselineSpecs } from "./lib/upgrade-survivor-policy.mjs";
import { planTargetedDockerLaneGroups } from "./plan-targeted-docker-lane-groups.mjs";
import { selectFrozenCodexLiveSuites } from "./resolve-frozen-codex-live-suite.mjs";

export const RELEASE_PACKAGE_ACCEPTANCE_LANES =
  "release-typed-onboarding doctor-switch update-channel-switch skill-install update-corrupt-plugin upgrade-survivor update-first-hop-compat published-upgrade-survivor root-managed-vps-upgrade update-restart-auth plugins-offline plugin-update";
const QUALIFIED_PACKAGE_SMOKE_LANES =
  "npm-onboard-channel-agent published-upgrade-survivor plugins-offline plugin-update";

const DOCKER_E2E_CHUNKS = [
  ["core", "stable full"],
  ["package-update-openai", "beta minimum stable full"],
  ["package-update-onboarding", "beta minimum stable full"],
  ["package-update-migrations", "beta minimum stable full"],
  ["plugins-runtime-plugins", "stable full"],
  ["plugins-runtime-services", "stable full"],
  ...["a", "b", "c", "d", "e", "f", "g", "h"].map((shard) => [
    `plugins-runtime-install-${shard}`,
    "stable full",
  ]),
].map(([label, profiles]) => ({ label, timeout_minutes: 60, profiles }));
const OPEN_WEBUI_GROUP = {
  label: "openwebui",
  timeout_minutes: 60,
  profiles: "stable full",
  docker_lanes: "openwebui",
};

function isEnabled(value) {
  return value === true || value === "true";
}

function isBlank(value) {
  return String(value ?? "").trim() === "";
}

function profileIncludes(entry, profile) {
  return entry.profiles.split(/\s+/u).includes(profile);
}

export function createReleaseCheckSelection(options = {}) {
  const phase = options.phase ?? "all";
  if (!["all", "independent", "candidate"].includes(phase)) {
    throw new Error("phase must be one of: all, independent, candidate");
  }
  const group = options.rerunGroup ?? "all";
  let groups;
  if (group === "all") {
    groups = ["install-smoke", "cross-os", "windows-node", "package", "qa-parity"];
    if (isEnabled(options.runReleaseSoak)) {
      groups.push("live-e2e");
    }
    if (isEnabled(options.runReleaseSoak) || isEnabled(options.qaFilterSeen)) {
      groups.push("qa-live");
    }
  } else if (group === "qa") {
    groups = ["qa-parity", "qa-live"];
  } else if (
    [
      "install-smoke",
      "cross-os",
      "windows-node",
      "live-e2e",
      "package",
      "qualified-package",
      "qa-parity",
      "qa-live",
    ].includes(group)
  ) {
    groups = [group];
  } else {
    throw new Error("invalid release-check rerun group");
  }
  const selected = (name) => groups.includes(name);
  const independent = phase !== "candidate";
  const candidate = phase !== "independent";
  const result = {
    release_check_groups_json: JSON.stringify(groups),
    install_smoke_scheduled: independent && selected("install-smoke"),
    cross_os_scheduled: candidate && selected("cross-os"),
    windows_node_scheduled: candidate && selected("windows-node"),
    live_e2e_scheduled: independent && selected("live-e2e"),
    package_acceptance_scheduled:
      candidate && (selected("package") || selected("qualified-package")),
    qa_parity_scheduled: independent && selected("qa-parity"),
    qa_live_scheduled: independent && selected("qa-live"),
    docker_required: candidate && selected("live-e2e") && isBlank(options.repoLiveSuiteFilter),
  };
  return {
    ...result,
    package_acceptance_lanes: selected("qualified-package")
      ? QUALIFIED_PACKAGE_SMOKE_LANES
      : RELEASE_PACKAGE_ACCEPTANCE_LANES,
    package_required:
      result.cross_os_scheduled ||
      result.windows_node_scheduled ||
      result.package_acceptance_scheduled ||
      result.docker_required,
  };
}

export function createPackageAcceptanceSelection(options = {}) {
  const profile = options.suiteProfile ?? "package";
  let lanes = "";
  let releasePath = false;
  let openwebui = false;
  let scenarios = options.telegramScenarios ?? "";
  const telegramMode = options.telegramMode ?? "none";
  switch (profile) {
    case "smoke":
      lanes = "npm-onboard-channel-agent gateway-network config-reload";
      break;
    case "package":
      lanes =
        "npm-onboard-channel-agent doctor-switch update-channel-switch skill-install update-corrupt-plugin upgrade-survivor update-first-hop-compat published-upgrade-survivor root-managed-vps-upgrade update-restart-auth plugins-offline plugin-update";
      break;
    case "product":
      lanes =
        "npm-onboard-channel-agent doctor-switch update-channel-switch skill-install update-corrupt-plugin upgrade-survivor update-first-hop-compat published-upgrade-survivor root-managed-vps-upgrade update-restart-auth plugins plugin-update mcp-channels cron-mcp-cleanup openai-web-search-minimal openwebui";
      openwebui = true;
      break;
    case "full":
      releasePath = true;
      openwebui = true;
      break;
    case "custom":
      lanes = options.dockerLanes ?? "";
      if (isBlank(lanes)) {
        throw new Error("docker_lanes is required when suite_profile=custom.");
      }
      openwebui = lanes.includes("openwebui");
      break;
    case "telegram": {
      if (telegramMode === "none") {
        throw new Error("telegram_mode must not be none when suite_profile=telegram.");
      }
      const selected = scenarios
        .split(/[,\n]/u)
        .map((value) => value.trim())
        .filter(Boolean);
      if (selected.length !== 1) {
        throw new Error(
          "telegram_scenarios must contain exactly one scenario when suite_profile=telegram.",
        );
      }
      scenarios = selected[0];
      break;
    }
    default:
      throw new Error(`Unknown suite_profile: ${profile}`);
  }
  return {
    docker_lanes: lanes,
    include_release_path_suites: releasePath,
    include_openwebui: openwebui,
    include_live_suites: false,
    telegram_enabled: telegramMode !== "none",
    telegram_mode: telegramMode,
    telegram_scenarios: scenarios,
  };
}

export function createReleaseSourceSelection(options = {}) {
  const matrices = createReleaseWorkflowMatrixPlan(options);
  const releaseProfile = options.releaseProfile ?? "stable";
  const includeOpenWebUI = isEnabled(options.includeOpenWebUI);
  const prepareOnly = isEnabled(options.prepareOnly);
  const codexSuites = [];
  const docker = [];
  const baseline = options.upgradeSurvivorBaseline ?? "";
  const baselines = options.upgradeSurvivorBaselines ?? "";
  const scenarios = options.upgradeSurvivorScenarios ?? "";
  const preparationLanes = prepareOnly
    ? [
        ...new Set([
          ...allReleasePathLanes({ releaseProfile, includeOpenWebUI }).map(({ name }) => name),
          ...createPluginPrereleaseTestPlan().dockerLanes,
        ]),
      ]
    : [];
  if (!prepareOnly) {
    for (const row of matrices.dockerE2e.matrix.include) {
      docker.push({
        lanes: parseLaneSelection(row.docker_lanes),
        releaseProfile,
        includeOpenWebUI,
        baselines: row.published_upgrade_survivor_baselines ?? baselines,
        scenarios,
      });
    }
    if (!isBlank(options.dockerLanes)) {
      const groups = planTargetedDockerLaneGroups({
        lanes: options.dockerLanes,
        groupSize: options.targetedDockerLaneGroupSize ?? 1,
        upgradeSurvivorBaseline: baseline,
        upgradeSurvivorBaselines: baselines,
        upgradeSurvivorBaselineScope: options.upgradeSurvivorBaselineScope ?? "all-scenarios",
        upgradeSurvivorScenarios: scenarios,
      });
      for (const group of groups) {
        docker.push({
          lanes: parseLaneSelection(group.docker_lanes),
          releaseProfile,
          includeOpenWebUI,
          baselines: group.published_upgrade_survivor_baselines ?? baselines,
          scenarios: group.published_upgrade_survivor_scenarios ?? scenarios,
        });
      }
    }
    if (isEnabled(options.includeLiveSuites) && !isEnabled(options.liveModelsOnly)) {
      codexSuites.push(
        ...selectFrozenCodexLiveSuites({
          filter: String(options.liveSuiteFilter ?? "").trim(),
          releaseProfile,
        }),
      );
    }
  }
  return {
    docker,
    consumers: [],
    codexSuites,
    fsSafeNative: prepareOnly || docker.length > 0,
    preparationLanes,
  };
}

function planProfileMatrix(entries, profile, enabled, disabledReason, labelForEntry) {
  const selected = enabled ? entries.filter((entry) => profileIncludes(entry, profile)) : [];
  const omitted = entries
    .filter((entry) => !selected.includes(entry))
    .map((entry) => ({
      id: labelForEntry(entry),
      label: entry.label ?? entry.provider_label ?? labelForEntry(entry),
      reason: enabled ? `requires one of: ${entry.profiles}` : disabledReason,
    }));

  return {
    count: selected.length,
    matrix: { include: selected },
    omitted,
  };
}

export function createReleaseWorkflowMatrixPlan(options = {}) {
  const releaseProfile = options.releaseProfile ?? "stable";
  if (!["beta", "minimum", "stable", "full"].includes(releaseProfile)) {
    throw new Error("unknown release profile");
  }
  const execution = !isEnabled(options.prepareOnly);
  const dockerE2eEnabled =
    execution && isEnabled(options.includeReleasePathSuites) && isBlank(options.dockerLanes);
  const baselines = parseUpgradeSurvivorBaselineSpecs(options.upgradeSurvivorBaselines);
  const dockerChunks = DOCKER_E2E_CHUNKS.flatMap((entry) => {
    if (entry.label !== "package-update-migrations" || baselines.length < 2) {
      const lanes = releasePathChunkLanes(entry.label, { releaseProfile });
      return [Object.assign({}, entry, { docker_lanes: lanes.map(({ name }) => name).join(" ") })];
    }
    return baselines.map((baseline, index) =>
      Object.assign({}, entry, {
        label: `${entry.label}-baseline-${index + 1}`,
        docker_lanes: "published-upgrade-survivor",
        published_upgrade_survivor_baselines: baseline,
      }),
    );
  });

  const dockerE2e = planProfileMatrix(
    dockerChunks,
    releaseProfile,
    dockerE2eEnabled,
    "release-path Docker E2E chunks disabled by input selection",
    (entry) => entry.label,
  );
  if (
    execution &&
    isEnabled(options.includeOpenWebUI) &&
    isBlank(options.dockerLanes) &&
    profileIncludes(OPEN_WEBUI_GROUP, releaseProfile)
  ) {
    dockerE2e.matrix.include.push(OPEN_WEBUI_GROUP);
    dockerE2e.count += 1;
  }

  return {
    dockerE2e,
    releaseProfile,
  };
}

function markdownForPlan(plan) {
  const sections = [["Docker E2E release chunks", plan.dockerE2e]];
  const lines = [
    `## Release workflow matrix plan`,
    "",
    `Release profile: \`${plan.releaseProfile}\``,
  ];

  for (const [title, section] of sections) {
    lines.push("", `### ${title}`, "", `Selected lanes: ${section.count}`);
    if (section.omitted.length === 0) {
      lines.push("", "No lanes omitted.");
      continue;
    }
    lines.push("", "| Omitted lane | Reason |", "| --- | --- |");
    for (const omitted of section.omitted) {
      lines.push(`| \`${omitted.id}\` | ${omitted.reason} |`);
    }
  }

  return `${lines.join("\n")}\n`;
}

function writeOutputs(plan) {
  const outputs = {
    docker_e2e_count: String(plan.dockerE2e.count),
    docker_e2e_groups: JSON.stringify(plan.dockerE2e.matrix.include),
    docker_e2e_omitted_json: JSON.stringify(plan.dockerE2e.omitted),
  };

  for (const [key, value] of Object.entries(outputs)) {
    console.log(`${key}=${value}`);
  }
}

if (isDirectRunUrl(process.argv[1], import.meta.url)) {
  const plan = createReleaseWorkflowMatrixPlan({
    dockerLanes: process.env.DOCKER_LANES,
    includeOpenWebUI: process.env.INCLUDE_OPENWEBUI,
    includeReleasePathSuites: process.env.INCLUDE_RELEASE_PATH_SUITES,
    prepareOnly: process.env.PREPARE_ONLY,
    releaseProfile: process.env.RELEASE_TEST_PROFILE || undefined,
    upgradeSurvivorBaselines: process.env.PUBLISHED_UPGRADE_SURVIVOR_BASELINES,
  });

  writeOutputs(plan);
  const summary = markdownForPlan(plan);
  if (process.env.GITHUB_STEP_SUMMARY) {
    const { appendFileSync } = await import("node:fs");
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary);
  }
}
