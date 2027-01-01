import path from "node:path";
import { collectNestedErrorCandidates } from "@openclaw/normalization-core/error-coercion";
import { afterEach, beforeEach, expect, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import { clearRuntimeConfigSnapshot } from "../../config/runtime-snapshot.js";
import { formatErrorMessageWithCode } from "../../infra/errors.js";
import { readGatewayLockProcessNamespace } from "../../infra/gateway-lock-payload.js";
import { acquireGatewayStateOwner } from "../../infra/gateway-state-owner.js";
import {
  closeOpenClawAgentDatabasesAsync,
  closeOpenClawAgentDatabasesForTest,
} from "../../state/openclaw-agent-db.js";
import { resolveOpenClawStateSqlitePath } from "../../state/openclaw-state-db.paths.js";
import { closeStateDatabaseForTest } from "../../test-utils/database-cleanup.js";
import {
  formatSandboxProvisioningMessage,
  SandboxWorkspaceRecoveryError,
} from "./provisioning-error.js";

export async function expectSandboxWorkspaceRecovery(operation: Promise<unknown>, detail: RegExp) {
  const error = await operation.then(
    () => undefined,
    (failure: unknown) => failure,
  );
  const recovery = collectNestedErrorCandidates(error).find(
    (candidate) => candidate instanceof SandboxWorkspaceRecoveryError,
  );
  expect(recovery).toBeInstanceOf(SandboxWorkspaceRecoveryError);
  expect(error).toMatchObject({
    message:
      "This sandbox workspace needs attention. Ask a Gateway administrator to check Files or the Gateway log for recovery details.",
  });
  expect(formatErrorMessageWithCode(error)).not.toMatch(detail);
  expect(formatSandboxProvisioningMessage(recovery?.administratorError)).toMatch(detail);
  return error;
}

export function acquireSandboxGatewayOwner(configRoot: string) {
  const owner = acquireGatewayStateOwner({
    databasePath: resolveOpenClawStateSqlitePath(),
    payload: {
      pid: process.pid,
      processNamespace: readGatewayLockProcessNamespace(),
      createdAt: new Date().toISOString(),
      configPath: path.join(configRoot, "openclaw.json"),
      role: "gateway",
    },
  });
  return { ...owner, [Symbol.dispose]: () => owner.release() };
}

export function useSandboxRegistryState(prefix: string, dispose = () => {}) {
  const dirs = useAutoCleanupTempDirTracker((cleanup) =>
    afterEach(async () => {
      dispose();
      vi.restoreAllMocks();
      await closeOpenClawAgentDatabasesAsync();
      closeOpenClawAgentDatabasesForTest();
      await closeStateDatabaseForTest();
      clearRuntimeConfigSnapshot();
      vi.unstubAllEnvs();
      cleanup();
    }),
  );
  const state = { root: "", make: (...args: Parameters<typeof dirs.make>) => dirs.make(...args) };
  beforeEach(() => {
    state.root = dirs.make(prefix);
    vi.stubEnv("OPENCLAW_STATE_DIR", state.root);
  });
  return state;
}
