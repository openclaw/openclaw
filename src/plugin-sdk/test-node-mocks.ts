export {
  mockNodeBuiltinModule,
  mockNodeChildProcessExecFile,
  mockNodeChildProcessSpawnSync,
} from "./test-helpers/node-builtin-mocks.js";
export {
  withMockedPlatform,
  withMockedWindowsPlatform,
  withRestoredMocks,
} from "../test-utils/vitest-spies.js";
