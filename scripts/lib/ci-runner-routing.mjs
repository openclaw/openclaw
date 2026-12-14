const HOSTED = "ubuntu-24.04";
const ELASTIC = new Set(["hybrid", "runson"]);
const COMPACT_LARGE_ROWS = new Set(["checks-node-compact-large-9", "checks-node-compact-large-5"]);
const SHARD_TASKS = new Set(["lint", "test-types", "dependencies"]);
const PLANNED_ADDITIONAL_GROUPS = new Set([
  "extension-package-boundary",
  "runtime-topology-architecture",
  "plugin-sdk-api-diff",
  "dependencies",
]);
const LIGHT_JOBS = [
  "control-ui-performance",
  "native-i18n",
  "control-ui-i18n",
  "checks-fast-plugin-contracts-shard",
  "checks-fast-channel-contracts-shard",
  "checks-node-compat",
  "schema-reader-floor",
  "skills-python",
];
const HOSTED_JOBS = [
  "check-lint-hosted-extension-shard",
  "postgres-conformance",
  "check-docs",
  "ios-screenshot-evidence",
  "android-screenshots",
  "android-access-native",
];
const XCODE_JOBS = ["macos-node", "macos-swift", "macos-swift-packages", "ios-build"];

function createRouting(context, runAttempt) {
  const p = context.outputs;
  const first = runAttempt === 1;
  const upstream = context.repository === "openclaw/openclaw";
  const dispatch = context.eventName === "workflow_dispatch";
  const pullRequest = context.eventName === "pull_request";
  const fork = pullRequest && context.headRepository !== context.repository;
  const releaseDispatch = dispatch && context.dispatchId.startsWith("full-release-validation-");
  const releaseGroup = releaseDispatch ? context.releaseRunnerGroup : "";
  const boat = p.effective_runner_backend === "boat";
  const qualification = p.ci_qualification === "true";
  const backend = !first && (qualification || boat) ? "github" : p.placement_runner_backend;
  const requestedBackend = (qualification && p.qualification_runner_backend) || backend;
  const elastic = ELASTIC.has(backend);
  const dispatchFallback =
    dispatch && ((p.node_runner_backend !== "runson" && !qualification) || !first);
  const forkRetry = fork && !first;
  const hostedFallback =
    backend === "github" || (elastic && !first) || dispatchFallback || forkRetry;
  const boatOr = (boatLabel, blacksmithLabel) => (boat && first ? boatLabel : blacksmithLabel);
  const small = boatOr("boat", "blacksmith-2vcpu-ubuntu-2404");
  const large = boatOr("boat-large", "blacksmith-4vcpu-ubuntu-2404");
  const upstreamOr = (label) => (upstream ? label : HOSTED);
  const plannedLabel = (label = "", boatProbe = label) =>
    (boatProbe.startsWith("boat") && !first ? HOSTED : label) || small;
  const grouped = (labels) => (releaseGroup ? { group: releaseGroup, labels } : labels);

  const light = () => {
    const lightBackend = qualification
      ? (first && p.qualification_runner_backend) || "github"
      : backend;
    if (lightBackend === "github" || ELASTIC.has(lightBackend)) {
      return HOSTED;
    }
    return dispatchFallback || forkRetry ? HOSTED : upstreamOr(small);
  };
  const standard = (label) => (hostedFallback ? HOSTED : upstreamOr(label));

  const uiE2e = (task) => {
    if (elastic && p.hybrid_hosted_offload === "true" && task === "browser-extension") {
      return HOSTED;
    }
    if (
      backend === "github" ||
      (elastic && !first) ||
      dispatchFallback ||
      (pullRequest && !first)
    ) {
      return HOSTED;
    }
    return upstreamOr(task === "control-ui" ? large : small);
  };

  const realGateway = () => {
    if (
      backend === "github" ||
      (elastic && !first) ||
      dispatchFallback ||
      (pullRequest && !first)
    ) {
      return HOSTED;
    }
    return upstreamOr(
      p.frozen_target === "false" ? large : boatOr("boat-xlarge", "blacksmith-8vcpu-ubuntu-2404"),
    );
  };

  const baselineRatchets = () => {
    if (
      backend === "github" ||
      backend === "runson" ||
      (backend === "hybrid" &&
        (!first ||
          fork ||
          p.node_runner_backend === "runson" ||
          (dispatch && !qualification) ||
          p.frozen_target === "true"))
    ) {
      return HOSTED;
    }
    return dispatchFallback || forkRetry ? HOSTED : upstreamOr(large);
  };

  const fastCore = (row) => {
    if (backend === "github" || elastic || dispatchFallback || forkRetry) {
      return HOSTED;
    }
    return upstreamOr(plannedLabel(row.runner));
  };

  const qaSmokeEligible = (row) =>
    upstream &&
    context.ref === "refs/heads/main" &&
    (context.eventName === "push" || context.eventName === "schedule") &&
    first &&
    backend === "hybrid" &&
    p.runner_profile === "hybrid" &&
    p.frozen_target === "false" &&
    p.compatibility_target === "false" &&
    row.part_count === 4;

  const nodeShard = (row) => {
    const runner = row.runner ?? "";
    const label =
      (runner === "blacksmith-8vcpu-ubuntu-2404" &&
        COMPACT_LARGE_ROWS.has(row.base_check_name || row.check_name) &&
        "blacksmith-4vcpu-ubuntu-2404") ||
      plannedLabel(row.runner_label || runner, runner);
    if (p.node_runner_backend === "runson" && runner === "runson-c8i-8xlarge" && first) {
      return `runs-on=${context.runId}-${row.check_name}/family=c8i.8xlarge/cpu=32/ram=64/spot=true/retry=false/image=ubuntu24-full-x64/volume=80gb`;
    }
    if (runner === "runson-c8i-8xlarge") {
      return HOSTED;
    }
    if ((p.node_runner_backend === "runson" || qualification) && first) {
      return label;
    }
    if (
      upstream &&
      !fork &&
      p.node_runner_backend === "github" &&
      first &&
      p.boat_node_job_limit !== "" &&
      Number(p.boat_node_job_limit) > 0 &&
      (runner === "boat-large" || runner === "boat-xlarge")
    ) {
      return runner;
    }
    return hostedFallback ? HOSTED : upstreamOr(label);
  };

  const checkPlan = () =>
    ["", "blacksmith", "hybrid"].includes(backend) &&
    !(pullRequest && backend === "hybrid" && !fork) &&
    p.node_runner_backend !== "runson" &&
    first &&
    (!dispatch || qualification) &&
    p.frozen_target !== "true" &&
    upstream
      ? large
      : HOSTED;

  const checkShard = (task, label) => {
    if (
      elastic &&
      first &&
      ((p.hybrid_hosted_checks === "true" && task === "dependencies") ||
        (p.hybrid_hosted_main_checks === "true" && (task === "lint" || task === "test-types")))
    ) {
      return HOSTED;
    }
    if (backend === "github") {
      return HOSTED;
    }
    if (
      elastic &&
      upstream &&
      dispatchFallback &&
      !context.releaseGate &&
      releaseDispatch &&
      p.frozen_target === "true" &&
      task === "lint"
    ) {
      return plannedLabel(label);
    }
    if (elastic && (dispatchFallback || !first || !SHARD_TASKS.has(task))) {
      return HOSTED;
    }
    if ((dispatchFallback && context.releaseGate) || forkRetry) {
      return HOSTED;
    }
    return upstreamOr(plannedLabel(label));
  };

  const lintCore = (firstStripe) =>
    (ELASTIC.has(requestedBackend) ||
      (["", "blacksmith"].includes(requestedBackend) && !dispatch)) &&
    first &&
    upstream &&
    (!dispatch || qualification || p.node_runner_backend === "runson") &&
    p.frozen_target !== "true"
      ? requestedBackend !== "runson" || (p.runner_profile === "hybrid" && firstStripe)
        ? large
        : small
      : HOSTED;

  const coreTypes = () => {
    if (elastic && first && p.hybrid_hosted_checks === "true") {
      return HOSTED;
    }
    if (backend === "github" || (elastic && !first) || dispatchFallback) {
      return HOSTED;
    }
    if (
      (elastic ||
        (["", "blacksmith"].includes(backend) &&
          first &&
          !dispatch &&
          p.frozen_target !== "true")) &&
      upstream
    ) {
      return boat && first
        ? "boat-large"
        : !dispatch && p.frozen_target === "false" && p.compatibility_target !== "true"
          ? "blacksmith-2vcpu-ubuntu-2404"
          : "blacksmith-4vcpu-ubuntu-2404";
    }
    return HOSTED;
  };

  const additional = (row) => {
    const group = row.group;
    if (
      elastic &&
      first &&
      p.hybrid_hosted_checks === "true" &&
      (group === "runtime-topology-architecture" || group === "dependencies")
    ) {
      return HOSTED;
    }
    if (backend === "github" || (elastic && (!first || !PLANNED_ADDITIONAL_GROUPS.has(group)))) {
      return HOSTED;
    }
    if (
      (dispatch &&
        ((p.node_runner_backend !== "runson" &&
          !qualification &&
          group !== "plugin-sdk-api-diff") ||
          !first)) ||
      forkRetry
    ) {
      return HOSTED;
    }
    return upstreamOr(plannedLabel(row.runner_label || row.runner, row.runner ?? ""));
  };

  const dockerSeed = () => {
    if (
      releaseDispatch &&
      upstream &&
      first &&
      requestedBackend !== "github" &&
      context.releaseRunnerGroup === ""
    ) {
      return large;
    }
    if (
      backend === "github" ||
      (elastic && !first) ||
      dispatchFallback ||
      (pullRequest && (!first || fork))
    ) {
      return grouped(HOSTED);
    }
    return grouped(upstreamOr(large));
  };

  return {
    grouped,
    light,
    standard,
    uiE2e,
    realGateway: () => (boat ? HOSTED : grouped(realGateway())),
    baselineRatchets,
    fastCore,
    qaSmoke: (row) => (qaSmokeEligible(row) ? small : grouped(standard(large))),
    nodeShard: (row) => (boat && row.runner === HOSTED ? HOSTED : grouped(nodeShard(row))),
    checkPlan,
    checkShard,
    lintCore,
    coreTypes,
    additional,
    extensionPackageBoundary: () => (first && backend !== "github" ? large : HOSTED),
    android: () => standard(boatOr("boat-large", "blacksmith-2vcpu-ubuntu-2404")),
    dockerSeed,
    small,
    large,
  };
}

const matrixRows = (matrix) => matrix?.include ?? [];

function resolveCiRunners(context, manifest, runAttempt) {
  const route = createRouting(context, runAttempt);
  const { grouped } = route;
  const byCheckName = (matrix, resolve) =>
    Object.fromEntries(matrixRows(matrix).map((row) => [row.check_name, resolve(row)]));
  const checkPlanInput = manifest.check_plan_input_json
    ? JSON.parse(manifest.check_plan_input_json)
    : {};
  const checkRows = [
    ...matrixRows(manifest.check_matrix),
    ...matrixRows(checkPlanInput.checkMatrix),
  ];
  const checkLabels = new Set([
    "blacksmith-2vcpu-ubuntu-2404",
    ...checkRows.map((row) => row.runner_label || row.runner),
  ]);
  const checkShard = {};
  for (const task of new Set(checkRows.map((row) => row.task))) {
    for (const label of checkLabels) {
      checkShard[`${task}/${label}`] = grouped(route.checkShard(task, label));
    }
  }
  const buildArtifacts = grouped(route.standard(route.large));
  const qaSmoke = {
    four: route.qaSmoke({ part_count: 4 }),
    other: route.qaSmoke({}),
  };
  const dockerSeed = route.dockerSeed();
  return {
    "build-artifacts": buildArtifacts,
    "verify-built-artifacts": buildArtifacts,
    ...Object.fromEntries(LIGHT_JOBS.map((jobId) => [jobId, grouped(route.light())])),
    "checks-ui": grouped(route.standard(route.small)),
    "checks-ui-e2e": Object.fromEntries(
      [
        ...new Set([
          "control-ui",
          "browser-extension",
          ...matrixRows(manifest.ui_e2e_matrix).map((row) => row.task),
        ]),
      ].map((task) => [task, grouped(route.uiE2e(task))]),
    ),
    "checks-ui-e2e-real-gateway": route.realGateway(),
    "checks-baseline-ratchets": grouped(route.baselineRatchets()),
    "checks-fast-core": byCheckName(manifest.checks_fast_core_matrix, (row) =>
      grouped(route.fastCore(row)),
    ),
    "qa-smoke-runtime": qaSmoke,
    "qa-smoke-ci-profile": qaSmoke,
    "node-worker-seed": matrixRows(manifest.node_worker_seed_matrix).map(route.nodeShard),
    "checks-node-core-test-nondist-shard": matrixRows(manifest.checks_node_core_nondist_matrix).map(
      route.nodeShard,
    ),
    "checks-node-core-test-shared-shard": matrixRows(manifest.node_shared_matrix).map(
      route.nodeShard,
    ),
    "check-plan": grouped(route.checkPlan()),
    "check-shard": checkShard,
    "check-lint-hosted-core-shard": {
      first: grouped(route.lintCore(true)),
      other: grouped(route.lintCore(false)),
    },
    "check-test-types-hosted-core-shard": grouped(route.coreTypes()),
    "check-additional-shard": byCheckName(manifest.check_additional_matrix, (row) =>
      grouped(route.additional(row)),
    ),
    "check-extension-package-boundary": route.extensionPackageBoundary(),
    "checks-windows": grouped("windows-2025"),
    ...Object.fromEntries(XCODE_JOBS.map((jobId) => [jobId, grouped("xcode-27")])),
    "ios-screenshot-capture": grouped("xcode-27-xlarge"),
    ...Object.fromEntries(HOSTED_JOBS.map((jobId) => [jobId, grouped(HOSTED)])),
    android: grouped(route.android()),
    "docker-seed-e2e": dockerSeed,
    "docker-seed-e2e-shared": dockerSeed,
  };
}

const PREFLIGHT_OUTPUTS = [
  "ci_qualification",
  "qualification_runner_backend",
  "node_runner_backend",
  "runner_profile",
  "effective_runner_backend",
  "placement_runner_backend",
  "boat_node_job_limit",
  "frozen_target",
  "compatibility_target",
  "hybrid_hosted_offload",
  "hybrid_hosted_checks",
  "hybrid_hosted_main_checks",
];

export function createCiRunnerMap(context, manifest) {
  const outputs = Object.fromEntries(
    PREFLIGHT_OUTPUTS.map((key) => [key, String(context.outputs[key] ?? "")]),
  );
  const normalized = { ...context, outputs };
  const labels = [];
  const indexes = new Map();
  const index = (label) => {
    const key = JSON.stringify(label);
    if (!indexes.has(key)) {
      indexes.set(key, labels.length);
      labels.push(label);
    }
    return indexes.get(key);
  };
  const pair = (first, retry) =>
    typeof first === "string" || "group" in first
      ? [index(first), index(retry)]
      : Array.isArray(first)
        ? first.map((label, row) => pair(label, retry[row]))
        : Object.fromEntries(Object.keys(first).map((key) => [key, pair(first[key], retry[key])]));
  const jobs = pair(
    resolveCiRunners(normalized, manifest, 1),
    resolveCiRunners(normalized, manifest, 2),
  );
  return { labels, jobs };
}
