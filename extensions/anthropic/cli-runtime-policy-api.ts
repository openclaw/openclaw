import type { CliBackendPlugin } from "openclaw/plugin-sdk/cli-backend";

export const CLAUDE_MANAGED_INPUT_ENV = {
  CLAUDE_CODE_DISABLE_FILE_MENTIONS: "1",
};

export const assertClaudeManagedRuntimeSupported: NonNullable<
  CliBackendPlugin["validateExecution"]
> = async (input) => {
  const runtime = await import("./cli-managed-runtime.js");
  await runtime.assertClaudeManagedRuntimeSupported(input);
};
