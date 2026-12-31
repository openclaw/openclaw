import { detectChangedLanes, hasProtocolEventCoverageInput } from "../changed-lanes.mts";
import { isCiDocumentationPath } from "../ci-changed-scope.mjs";
import {
  getChangedPathFacts,
  isConfigurableTimeoutSource,
  isTestFileTarget,
  isTestSupportFileTarget,
  normalizeChangedPath,
} from "./changed-path-facts.mjs";

const CHECK_TASKS = ["guards", "npm-lock", "bundled-channel-config-metadata", "dependencies"];
const ADDITIONAL_GROUPS = [
  "boundaries",
  "source-contracts",
  "extension-package-boundary",
  "runtime-topology-architecture",
];
const CODE_PATH_RE = /\.[cm]?[jt]sx?$/u;
const SOURCE_PATH_RE = /^(?:src|extensions|packages)\//u;
const PROTOCOL_OUTPUT_PATH_RE =
  /^(?:apps\/shared\/OpenClawKit\/Sources\/OpenClawProtocol\/GatewayModels\.swift|apps\/android\/app\/src\/main\/java\/ai\/openclaw\/app\/(?:gateway\/GatewayProtocol|protocol\/OpenClawProtocolConstants)\.kt)$/u;

type CiCheckFamilyScope = {
  mode: "full" | "scoped";
  checkTasks: string[];
  fastTasks: string[];
  additionalGroups: string[];
  baselineRatchets: boolean;
  madgeImportCycles: boolean;
  kyselyGuardrails: boolean;
  lint: boolean;
  types: boolean;
};

export function hasProtocolGenerationInput(paths: string[]) {
  return (
    paths.some((file) => PROTOCOL_OUTPUT_PATH_RE.test(file)) ||
    paths.some(
      (file) => !isCiDocumentationPath(file) && file.startsWith("packages/gateway-protocol/"),
    ) ||
    paths.includes("src/gateway/methods/core-descriptors.ts") ||
    paths.includes("src/gateway/methods/core-descriptors.appended.ts") ||
    hasProtocolEventCoverageInput(paths)
  );
}

export function resolveCiCheckFamilyScope(changedPaths: readonly string[]): CiCheckFamilyScope {
  const facts = changedPaths.map((path) => getChangedPathFacts(normalizeChangedPath(path)));
  const bunLauncher = changedPaths.some(
    (file) =>
      file === "openclaw.mjs" ||
      file === "cli-invocation.mjs" ||
      file === "test/openclaw-launcher.e2e.test.ts" ||
      /^src\/plugins\/plugin-module-generation(?:\.|-)/u.test(file) ||
      file.startsWith("src/infra/sqlite-existing-database.") ||
      file.startsWith("src/infra/process-clock.") ||
      file === "src/infra/update-managed-service-handoff.ts" ||
      file === "src/infra/update-managed-service-handoff-engine.test.ts",
  );
  const full =
    facts.length === 0 ||
    changedPaths.some((path) => path !== path.trim() || path.startsWith("/")) ||
    facts.some(
      ({ path, surface, isTestOnly }) =>
        !path ||
        /(?:^|\/)\.\.(?:\/|$)/u.test(path) ||
        ["rootGlobal", "rootTooling", "unknown"].includes(surface) ||
        /(?:^|\/)(?:package\.json|tsconfig[^/]*\.json)$/u.test(path) ||
        isTestSupportFileTarget(path) ||
        (isTestOnly && !isTestFileTarget(path)) ||
        surface === "testFixture",
    );
  if (full) {
    return {
      mode: "full",
      checkTasks: [...CHECK_TASKS],
      fastTasks: ["bundled-protocol", ...(bunLauncher ? ["bun-launcher"] : [])],
      additionalGroups: [...ADDITIONAL_GROUPS],
      baselineRatchets: true,
      madgeImportCycles: true,
      kyselyGuardrails: true,
      lint: true,
      types: true,
    };
  }

  const paths = facts.map(({ path }) => path);
  const matches = (pattern: RegExp) => paths.some((path) => pattern.test(path));
  const code = matches(CODE_PATH_RE);
  const source = facts.some(({ path, surface }) => surface !== "docs" && SOURCE_PATH_RE.test(path));
  const runtimeSource = facts.some(
    ({ path, surface }) =>
      surface !== "docs" && SOURCE_PATH_RE.test(path) && !isTestFileTarget(path),
  );
  const nativeSchema = paths.includes(
    "apps/shared/OpenClawKit/Sources/OpenClawNativeState/OpenClawNativeStateSQLite.swift",
  );
  const toolDisplaySnapshot = paths.includes(
    "apps/shared/OpenClawKit/Sources/OpenClawKit/Resources/tool-display.json",
  );
  const nativeStorage = matches(/^apps\/macos\/Sources\/OpenClaw\/.*\.swift$/u);
  const schemaBaseline = paths.includes(
    "docs/.generated/sqlite-session-transcript-schema-baseline.sha256",
  );
  const inventoryDocs = matches(/^docs\/(?:channels|providers|plugins|\.generated)\//u);
  const { lanes } = detectChangedLanes(paths);
  const protocolInput = hasProtocolGenerationInput(paths);
  const types =
    code || (matches(/\.json$/u) && (source || facts.some(({ surface }) => surface === "ui")));

  return {
    mode: "scoped",
    checkTasks: CHECK_TASKS.filter(
      (task) =>
        (task === "guards" &&
          (code || runtimeSource || matches(/\.swift$/u) || toolDisplaySnapshot)) ||
        (task === "npm-lock" && matches(/^packages\/normalization-core\//u)) ||
        (task === "bundled-channel-config-metadata" && lanes.bundledChannelConfigMetadata) ||
        (task === "dependencies" && code),
    ),
    fastTasks: [
      ...(protocolInput ? ["bundled-protocol"] : []),
      ...(bunLauncher ? ["bun-launcher"] : []),
    ],
    additionalGroups: ADDITIONAL_GROUPS.filter(
      (group) =>
        (group === "boundaries" && (code || nativeSchema)) ||
        (group === "source-contracts" && (source || schemaBaseline)) ||
        (group === "extension-package-boundary" && runtimeSource) ||
        (group === "runtime-topology-architecture" && (source || code || nativeStorage)),
    ),
    baselineRatchets:
      code || runtimeSource || inventoryDocs || paths.some(isConfigurableTimeoutSource),
    madgeImportCycles: matches(/\.(?:[cm]?ts|tsx)$/u),
    kyselyGuardrails: paths.some(
      (path) => SOURCE_PATH_RE.test(path) && /\.(?:[cm]?ts|tsx)$/u.test(path),
    ),
    lint: true,
    types,
  };
}
