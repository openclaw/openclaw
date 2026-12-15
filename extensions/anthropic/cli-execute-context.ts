import type { CliBackendExecuteContext } from "openclaw/plugin-sdk/cli-backend";

/**
 * Host-internal, like the forwarded auth credential and not part of the plugin SDK: a host
 * whose history owner can change while the run lasts (a native login) passes a check for
 * where saved turn context leaves after startup, the prompt send and the prompt hook answer.
 */
export type ClaudeCliExecuteContext = CliBackendExecuteContext & {
  assertPrivateInputCurrent?: () => void;
  prepareCredentialUse?: () => Promise<void>;
};
