export { resetHeartbeatEventsForTest } from "../infra/heartbeat-events.js";

export {
  createCliRuntimeCapture,
  firstWrittenJsonArg,
  spyRuntimeErrors,
  spyRuntimeJson,
  spyRuntimeLogs,
} from "../cli/test-runtime-capture.js";
export type { CliMockOutputRuntime, CliRuntimeCapture } from "../cli/test-runtime-capture.js";
export { createSandboxTestContext } from "../agents/sandbox/test-fixtures.js";
export {
  createSandboxBrowserConfig,
  createSandboxPruneConfig,
  createSandboxSshConfig,
} from "./test-helpers/sandbox-fixtures.js";
export { writeSkill } from "../skills/test-support/e2e-test-helpers.js";
export {
  castAgentMessage,
  makeAgentAssistantMessage,
  makeAgentUserMessage,
} from "../agents/test-helpers/agent-message-fixtures.js";
export { createZeroUsageFixture } from "../agents/test-helpers/usage-fixtures.js";
export {
  peekSystemEventsFromSdk as peekSystemEvents,
  resetSystemEventsForTest,
} from "../plugins/runtime/system-events.js";
export { sanitizeTerminalText } from "../../packages/terminal-core/src/safe-text.js";
export { countLines, hasBalancedFences } from "../test-utils/chunk-test-helpers.js";
export { expectGeneratedTokenPersistedToGatewayAuth } from "../test-utils/auth-token-assertions.js";
/** Preserves inferred literal case types while returning a plain array. */
export function typedCases<T>(cases: T[]): T[] {
  return cases;
}
export { resolveTestNodeExecPath } from "../test-utils/node-process.js";
export { awaitGateBeforeSettlement, withinTest } from "../../test/helpers/promise.js";
export {
  fixtureReceiptClientSource,
  openFixtureReceiptChannel,
} from "../../test/helpers/fixture-receipts.js";
export type { FixtureReceiptChannel } from "../../test/helpers/fixture-receipts.js";
export { createRequireRecord } from "../../test/helpers/record.js";
export type { RecordRequirementKind, RecordRequirementMessage } from "../../test/helpers/record.js";
export {
  bufferedOversizedJsonResponse,
  oversizedJsonResponse,
  requireFirstPostJsonRecordRequest,
  requireFirstPostJsonRequest,
  streamedJsonResponse,
} from "../../test/helpers/provider-http.js";
export {
  BUNDLED_PLUGIN_PATH_PREFIX,
  BUNDLED_PLUGIN_ROOT_DIR,
  BUNDLED_PLUGIN_TEST_GLOB,
  bundledDistPluginFile,
  bundledDistPluginRoot,
  bundledDistPluginRootAt,
  bundledPluginFile,
  bundledPluginFileAt,
  bundledPluginRoot,
  bundledPluginRootAt,
  installedPluginRoot,
  repoInstallSpec,
} from "./test-helpers/bundled-plugin-paths.js";
export { importFreshModule } from "./test-helpers/import-fresh.js";
export { runDirectImportSmoke } from "./test-helpers/direct-smoke.js";

export async function findSourceImportBackedges(
  entry: string,
  forbidden: readonly string[],
): Promise<string[]> {
  const inspector = await import("../../test/helpers/source-import-closure.js");
  return inspector.findSourceImportBackedges(entry, forbidden);
}

export {
  createGrayscaleAlphaPngBuffer,
  createNoisyPngBuffer,
  createNoisyRgbaBuffer,
  createSolidPngBuffer,
} from "./test-helpers/image-fixtures.js";
export {
  createMeetingBrowserFixture,
  createMeetingNodeBrowserFixture,
} from "./test-helpers/meeting-browser.js";
export {
  createMeetingPluginFixture,
  defineMeetingPluginSurfaceTests,
} from "./test-helpers/meeting-plugin-contract.js";
export { defineMeetingChromeCleanupTests } from "./test-helpers/meeting-chrome-contract.js";
export { defineMeetingSessionFlowTests } from "./test-helpers/meeting-session-contract.js";
export { useMeetingTestState } from "./test-helpers/meeting-state.js";
export {
  makeMigrationConfigRuntime,
  makeMigrationContext,
  writeMigrationTestFile,
} from "./migration.test-support.js";
