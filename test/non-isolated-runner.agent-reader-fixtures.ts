import path from "node:path";

export function agentReaderFixtureFiles(
  repoRoot: string,
  fixtureRoot: string,
): Record<string, string> {
  const source = (name: string) => JSON.stringify(path.join(repoRoot, "src", name));
  const imports = `import type { DatabaseSync } from "node:sqlite";
import { afterAll, expect, it, vi } from "vitest";
import { resolveGlobalSingleton } from ${source("shared/global-singleton.ts")};
import { hasOpenClawAgentDatabaseAsyncResources } from ${source("state/openclaw-agent-db-resources.ts")};
const root = ${JSON.stringify(path.join(fixtureRoot, "agent-reader-state"))};
const probeKey = Symbol.for("fixture.agentReader");
const probe = resolveGlobalSingleton<{
  reader?: DatabaseSync;
  authReader?: DatabaseSync;
  afterAllReached: boolean;
}>(
  probeKey,
  () => ({ afterAllReached: false }),
);
`;
  return {
    "11-a-agent-reader.test.ts": `${imports}
import { openOpenClawAgentDatabase } from ${source("state/openclaw-agent-db.ts")};
import { closeOpenClawAgentDatabaseByPathAsync } from ${source("state/openclaw-agent-db-lifecycle.ts")};
import { withOpenClawAgentDatabaseReadOnly } from ${source("state/openclaw-agent-db-readonly.ts")};
import { acquireAuthProfileReadDatabase } from ${source("agents/auth-profiles/sqlite-read-pool.ts")};
import { openNodeSqliteDatabase } from ${source("infra/node-sqlite.ts")};
vi.mock(${source("state/openclaw-agent-db-lifecycle.ts")}, async (importOriginal) => ({
  ...await importOriginal<typeof import(${source("state/openclaw-agent-db-lifecycle.ts")})>(),
  closeOpenClawAgentDatabasesAsync: async () => {},
}));
it("retains an ordinary agent reader through file completion", async () => {
  const options = { agentId: "main", env: { OPENCLAW_STATE_DIR: root } };
  const writer = openOpenClawAgentDatabase(options);
  await closeOpenClawAgentDatabaseByPathAsync(writer.path);
  expect(writer.db.isOpen).toBe(false);
  const read = withOpenClawAgentDatabaseReadOnly(({ db }) => db, options);
  expect(read.found).toBe(true);
  if (!read.found) {
    throw new Error("Missing synthetic agent database");
  }
  probe.reader = read.value;
  expect(probe.reader.isOpen).toBe(true);
  expect(hasOpenClawAgentDatabaseAsyncResources()).toBe(true);
  const auth = acquireAuthProfileReadDatabase(writer.path, (pathname, { timeout }) =>
    openNodeSqliteDatabase(pathname, { readOnly: true, timeout }),
  );
  probe.authReader = auth.status === "readable" ? auth.db : undefined;
  expect(probe.authReader?.isOpen).toBe(true);
});
afterAll(() => {
  expect(probe.reader?.isOpen, "cached reader must remain open through afterAll").toBe(true);
  probe.afterAllReached = true;
});
`,
    "11-b-agent-reader.test.ts": `${imports}
it("retires the prior file's cached agent readers and resources", async () => {
  try {
    expect(probe.afterAllReached, "producer afterAll must precede B in the same worker").toBe(true);
    expect(probe.reader?.isOpen, "prior cached reader must close during runner drain").toBe(false);
    expect(probe.authReader?.isOpen, "prior auth profile reader must close with its file").toBe(false);
    expect(hasOpenClawAgentDatabaseAsyncResources(), "prior agent resources must retire before B").toBe(false);
  } finally {
    const lifecycle = await vi.importActual<typeof import(${source("state/openclaw-agent-db-lifecycle.ts")})>(${source("state/openclaw-agent-db-lifecycle.ts")});
    await lifecycle.closeOpenClawAgentDatabasesAsync(root);
    Reflect.deleteProperty(globalThis, probeKey);
  }
});
`,
    "11-c-removed-reader.test.ts": `import fs from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { afterAll, afterEach, expect, it, vi } from "vitest";
import { openNodeSqliteDatabase } from ${source("infra/node-sqlite.ts")};
import { captureSqliteDatabaseAdmissions } from ${source("infra/sqlite-database-admission.ts")};
import { agentDatabaseLifecycle } from ${source("state/openclaw-agent-db-lifecycle.ts")};
import { useRemovedDatabaseCleanup } from ${JSON.stringify(path.join(repoRoot, "test/setup-removed-databases.ts"))};
vi.mock(${source("state/openclaw-agent-db-resources.ts")}, () => ({
  registerAgentDatabaseResourceReleaseHandler: () => {},
}));
const root = ${JSON.stringify(path.join(fixtureRoot, "removed-reader-state"))};
let reader: DatabaseSync | undefined;
let releaseOther: (() => void) | undefined;
useRemovedDatabaseCleanup();
afterEach(() => fs.rmSync(root, { recursive: true }));
afterAll(() => {
  releaseOther?.();
  reader?.close();
});
it.skipIf(process.platform === "win32")("ignores a removed database without an agent owner when agent resources are mocked", async () => {
  const resources = await vi.importActual<typeof import(${source("state/openclaw-agent-db-resources.ts")})>(${source("state/openclaw-agent-db-resources.ts")});
  releaseOther = resources.registerOpenClawAgentDatabaseAsyncResource({
    agentId: "other",
    path: path.join(path.dirname(root), "other-agent.sqlite"),
    revoke: () => {},
    close: async () => {},
  });
  fs.mkdirSync(root);
  const pathname = path.join(fs.realpathSync(root), "reader.sqlite");
  reader = openNodeSqliteDatabase(pathname);
  expect(captureSqliteDatabaseAdmissions().map(({ location }) => location)).toContain(pathname);
  expect(agentDatabaseLifecycle.databases.size).toBe(0);
});
`,
  };
}
