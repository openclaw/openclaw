export {
  createAccountPolicyInheritanceCases,
  validateTestChannelConfig,
} from "./test-helpers/channel-config.js";
export { createDirectoryTestRuntime, expectDirectorySurface } from "./test-helpers/directory.js";
export { expectDirectoryIds, type DirectoryListFn } from "./test-helpers/directory-ids.js";
export {
  expectChannelPluginContract,
  installChannelActionsContractSuite,
  installChannelDmPolicyContractSuite,
  installChannelSetupContractSuite,
  installChannelStatusContractSuite,
} from "./test-helpers/channel-contract-suites.js";
export {
  addTestHook,
  createEmptyPluginRegistry,
  createOutboundTestPlugin,
  createTestRegistry,
  initializeGlobalHookRunner,
  resetPluginRuntimeStateForTest,
  resetGlobalHookRunner,
  setActivePluginRegistry,
  withPluginRuntimeRegistryScope,
  type PluginHookRegistration,
} from "./test-helpers/outbound-delivery.js";
export {
  createTestInboundDebounceFlush,
  createPluginRuntimeMediaMock,
  createPluginRuntimeMock,
  type PluginRuntimeMediaMock,
} from "./test-helpers/plugin-runtime-mock.js";
export { createStartAccountContext } from "./test-helpers/start-account-context.js";
export {
  abortStartedAccount,
  expectLifecyclePatch,
  expectPendingUntilAbort,
  expectStopPendingUntilAbort,
  startAccountAndTrackLifecycle,
  waitForStartedMocks,
} from "./test-helpers/start-account-lifecycle.js";
export { expectOpenDmPolicyConfigIssue } from "./test-helpers/status-issues.js";
export {
  getRequiredHookHandler,
  registerHookHandlersForTest,
} from "./test-helpers/subagent-hooks.js";
export { escapeRegExp, formatEnvelopeTimestamp } from "./test-helpers/envelope-timestamp.js";
export { expectPairingReplyText, extractPairingCode } from "./test-helpers/pairing-reply.js";
export { stripAnsi } from "../../packages/terminal-core/src/ansi.js";
export {
  createNativeApprovalTestFixture,
  createLocalApprovalPromptTestFixture,
} from "./test-helpers/native-approval.js";
// A test that mocks the reply dispatcher marks the replay source the same way
// the host dispatcher does once a turn has had effects.
export { markChannelSourceCommitted } from "./channel-replay-guard.js";
