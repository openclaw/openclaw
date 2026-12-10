import { execFile } from "node:child_process";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import {
  createApiKeyCredential as keyCredential,
  createAuthProfileStoreFixture as authStore,
} from "../agents/auth-profiles/credential-fixtures.test-support.js";
import { prepareSharedAuthStoreOwnership } from "../agents/auth-profiles/path-resolve.async.js";
import { clearRuntimeAuthProfileStoreSnapshots } from "../agents/auth-profiles/runtime-snapshots.js";
import { resolveAuthProfileDatabasePath } from "../agents/auth-profiles/sqlite.js";
import { saveAuthProfileStore } from "../agents/auth-profiles/store-runtime.js";
import { resolveApiKeyForProviderCore as resolveAuth } from "../agents/model-auth.js";
import { acquireStateDatabaseSchemaLease } from "../infra/gateway-state-owner.js";
import { closeOpenClawAgentDatabasesForTest } from "../state/openclaw-agent-db.js";
import { closeOpenClawStateDatabaseAsync } from "../state/openclaw-state-db.js";
import { resolveOpenClawStateSqlitePath } from "../state/openclaw-state-db.paths.js";

// These cases exercise Gateway publication even when Vitest hosts them in a worker thread.
vi.mock("node:worker_threads", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:worker_threads")>()),
  isMainThread: true,
}));

const temporary = useAutoCleanupTempDirTracker(afterEach);
const provider = "runtime-key-provider";
const profileId = `${provider}:default`;

function withSchemaLease<T>(run: () => T): T {
  const lease = acquireStateDatabaseSchemaLease(resolveOpenClawStateSqlitePath());
  try {
    return lease.run(run);
  } finally {
    lease.release();
  }
}

function fixture() {
  const root = temporary.make("runtime-key-write-");
  vi.stubEnv("OPENCLAW_STATE_DIR", root);
  return { root, agentDir: path.join(root, "agents", "main", "agent") };
}

beforeEach(() => {
  clearRuntimeAuthProfileStoreSnapshots();
});

afterEach(async () => {
  clearRuntimeAuthProfileStoreSnapshots();
  closeOpenClawAgentDatabasesForTest();
  await closeOpenClawStateDatabaseAsync();
  vi.unstubAllEnvs();
});

it("resolves a key another process writes while the Gateway holds cached auth facts", async () => {
  const { agentDir } = fixture();
  await prepareSharedAuthStoreOwnership();
  withSchemaLease(() =>
    saveAuthProfileStore(authStore({}), agentDir, {
      filterExternalAuthProfiles: false,
      syncExternalCli: false,
    }),
  );
  // A running Gateway resolves the provider before the key exists.
  await expect(resolveAuth({ provider, cfg: {}, agentDir })).rejects.toMatchObject({
    code: "missing-provider-auth",
  });

  await promisify(execFile)(process.execPath, [
    "-e",
    'const { DatabaseSync } = require("node:sqlite"); const db = new DatabaseSync(process.argv[1]); try { db.prepare("UPDATE auth_profile_store SET store_json = ? WHERE store_key = ?").run(process.argv[2], "primary"); } finally { db.close(); }',
    resolveAuthProfileDatabasePath(agentDir),
    JSON.stringify(authStore({ [profileId]: keyCredential(provider, "synthetic-external-key") })),
  ]);

  await expect(resolveAuth({ provider, cfg: {}, agentDir })).resolves.toMatchObject({
    apiKey: "synthetic-external-key",
    source: `profile:${profileId}`,
  });
});
