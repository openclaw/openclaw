import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";

const [source, expectedCommit, originalName] = process.argv.slice(2);
assert(path.isAbsolute(source));
assert.match(expectedCommit ?? "", /^[a-f0-9]{40}$/u);
assert.equal(
  execFileSync("git", ["-C", source, "rev-parse", "HEAD"], { encoding: "utf8" }).trim(),
  expectedCommit,
);
const load = (relative) => import(pathToFileURL(path.join(source, relative)).href);
const [
  { acquireGatewayStateOwner },
  { readGatewayLockProcessNamespace },
  { resolveOpenClawStateSqlitePath },
  { setRuntimeConfigSnapshot },
  { resolveSandboxConfigForAgent },
  { ensureSandboxContainer },
  { bindPodmanSandboxEngine },
  { readRegistry },
  { resolveMaterializedSandboxSkillsWorkspaceDir },
  { closeOpenClawStateDatabaseAsync },
  { drainGlobalSingletonLifecycleState },
] = await Promise.all([
  load("src/infra/gateway-state-owner.ts"),
  load("src/infra/gateway-lock-payload.ts"),
  load("src/state/openclaw-state-db.paths.ts"),
  load("src/config/runtime-snapshot.ts"),
  load("src/agents/sandbox/config.ts"),
  load("src/agents/sandbox/docker.ts"),
  load("src/agents/sandbox/podman-runtime.ts"),
  load("src/agents/sandbox/registry.ts"),
  load("src/agents/sandbox/workspace-mounts.ts"),
  load("src/state/openclaw-state-db.ts"),
  load("src/shared/global-singleton.ts"),
]);
const config = JSON.parse(await fs.readFile(process.env.OPENCLAW_CONFIG_PATH, "utf8"));
setRuntimeConfigSnapshot(config);
const owner = acquireGatewayStateOwner({
  databasePath: resolveOpenClawStateSqlitePath(),
  payload: {
    pid: process.pid,
    processNamespace: readGatewayLockProcessNamespace(),
    createdAt: new Date().toISOString(),
    configPath: process.env.OPENCLAW_CONFIG_PATH,
    role: "gateway",
  },
});
try {
  const original = (await readRegistry()).entries.find((row) => row.containerName === originalName);
  assert(original?.workspaceDir && original.workspaceSource === "managed-worktree");
  assert.deepEqual(original.backendTarget, { key: "local", globalArgs: [] });
  const cfg = resolveSandboxConfigForAgent(config, "main");
  const subject = createHash("sha256")
    .update(`${original.sessionKey}:previous-selection`)
    .digest("hex")
    .slice(0, 32);
  const scopeKey = original.sessionKey.replace(
    /:required-session:[a-f0-9]{32}:/u,
    `:required-session:${subject}:`,
  );
  assert.notEqual(scopeKey, original.sessionKey);
  const allocation = await ensureSandboxContainer({
    engine: bindPodmanSandboxEngine(original.backendTarget),
    podmanTarget: original.backendTarget,
    scopeKey,
    workspaceDir: original.workspaceDir,
    agentWorkspaceDir: original.workspaceDir,
    skillsWorkspaceDir: resolveMaterializedSandboxSkillsWorkspaceDir(original.workspaceDir),
    workspaceSource: "managed-worktree",
    cfg: {
      ...cfg,
      scope: "session",
      workspaceAccess: "rw",
      docker: {
        ...cfg.docker,
        readOnlyRoot: false,
        user: "0:0",
        env: { ...cfg.docker.env, OPENCLAW_NATIVE_ADMISSION_GENERATION: "previous" },
      },
    },
    assertCurrent: owner.assertCurrent,
  });
  const created = (await readRegistry()).entries.find(
    (row) => row.containerName === allocation.containerName,
  );
  assert(
    created &&
      created.workspaceDir === original.workspaceDir &&
      created.sessionKey !== original.sessionKey,
  );
  assert.notEqual(created.configHash, original.configHash);
  console.log(
    JSON.stringify({ sourceCommit: expectedCommit, original, created, id: allocation.containerId }),
  );
} finally {
  await closeOpenClawStateDatabaseAsync();
  owner.release();
  await drainGlobalSingletonLifecycleState();
}
