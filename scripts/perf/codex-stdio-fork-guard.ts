import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { parseStrictIntegerOption } from "../lib/strict-integer-option.ts";

const { values } = parseArgs({
  options: {
    codex: { type: "string" },
    git: { type: "boolean" },
    "sqlite-snapshots": { type: "boolean" },
    "state-dir": { type: "string" },
    strace: { type: "string", default: "strace" },
    launches: { type: "string", default: "6" },
    measured: { type: "boolean" },
    direct: { type: "boolean" },
  },
});
assert.equal(process.platform, "linux");
assert(
  values["state-dir"] && (values.codex || values.git || values["sqlite-snapshots"]),
  "--state-dir and at least one of --codex, --git, or --sqlite-snapshots are required",
);
const command = values.codex ? path.resolve(values.codex) : undefined;
const stateDir = path.resolve(values["state-dir"]);
const launches = parseStrictIntegerOption({
  raw: values.launches,
  label: "--launches",
  min: 1,
  fallback: 6,
});
const startMarker = "fork-proof-on";
const stopMarker = "fork-proof-off";

async function createSnapshotSweepWorkload() {
  const { resolvePrivateSqliteSnapshotStagingRoot } =
    await import("../../src/infra/sqlite-private-directory.ts");
  const { createSqliteSnapshotStagingTokenSync } =
    await import("../../src/infra/sqlite-snapshot-staging.ts");
  const { reclaimAbandonedSqliteSnapshots } =
    await import("../../src/infra/sqlite-readonly-worker.ts");
  const root = resolvePrivateSqliteSnapshotStagingRoot();
  return async () => {
    const token = createSqliteSnapshotStagingTokenSync(root);
    const payload = path.join(token.directory, "database.sqlite");
    const contents = Buffer.from("abandoned snapshot");
    writeFileSync(payload, contents);
    token.release();
    const old = new Date(Date.now() - 60 * 60_000);
    utimesSync(payload, old, old);
    utimesSync(token.directory, old, old);
    assert.deepEqual(await reclaimAbandonedSqliteSnapshots(new AbortController().signal), {
      removed: 1,
      bytes: contents.length,
      skipped: 0,
    });
    assert.equal(existsSync(token.directory), false);
  };
}

if (values.measured) {
  const codexHome = path.join(stateDir, "codex-home");
  mkdirSync(codexHome, { recursive: true });
  process.env.OPENCLAW_STATE_DIR = path.join(stateDir, "openclaw");
  process.env.CODEX_HOME = codexHome;
  process.env.XDG_CACHE_HOME = path.join(stateDir, "cache");
  delete process.env.OPENCLAW_GATEWAY_HOST_LIFELINE;
  const { createSpawnBrokerHost } = await import("../../src/process/spawn-broker/host.ts");
  const { runWithSpawnBroker } = await import("../../src/process/spawn-broker/context.ts");
  const { drainGlobalSingletonLifecycleState } =
    await import("../../src/shared/global-singleton.ts");
  const broker = createSpawnBrokerHost();
  try {
    await broker.ready();
    const git = values.git
      ? await (
          await import("./git-workspace-fork-workload.ts")
        ).createGitWorkspaceForkWorkload(stateDir)
      : undefined;
    const codex = command
      ? (await import("../../extensions/codex/src/app-server/client.ts")).CodexAppServerClient
      : undefined;
    const sweep = values["sqlite-snapshots"] ? await createSnapshotSweepWorkload() : undefined;
    const launch = () =>
      runWithSpawnBroker(values.direct ? undefined : broker, async () => {
        await git?.reconcile();
        await sweep?.();
        if (!codex || !command) {
          return;
        }
        const child = await codex.start(
          {
            transport: "stdio",
            commandSource: "config",
            command,
            args: ["app-server", "--listen", "stdio://"],
            cwd: stateDir,
          },
          () => {},
        );
        try {
          await child.initialize();
        } finally {
          assert.deepEqual(await child.closeAndWait(), { exited: true, cleanup: "closed" });
        }
      });
    await launch();
    process.title = startMarker;
    try {
      for (let index = 0; index < launches; index++) {
        await launch();
      }
    } finally {
      process.title = stopMarker;
    }
  } finally {
    await drainGlobalSingletonLifecycleState();
    await broker.close();
  }
} else {
  mkdirSync(stateDir);
  const tracePath = path.join(stateDir, "launches.strace");
  const result = spawnSync(
    values.strace,
    [
      "-f",
      "-qq",
      "-e",
      "trace=clone,clone3,fork,vfork,prctl",
      "-e",
      "signal=none",
      "-o",
      tracePath,
      process.execPath,
      ...process.execArgv,
      fileURLToPath(import.meta.url),
      ...process.argv.slice(2),
      "--measured",
    ],
    { stdio: "inherit", timeout: 120_000 },
  );
  if (result.error) {
    throw result.error;
  }
  assert.equal(result.status, 0, "Gateway launch workload failed");

  const threadParents = new Map<number, number>();
  const pending = new Map<number, { call: string; duringLaunches: boolean }>();
  const launchCallers: number[] = [];
  let gateway: number | undefined;
  let duringLaunches = false;
  let finished = false;
  for (const line of readFileSync(tracePath, "utf8").split("\n")) {
    const match = /^(\d+)\s+(.+)$/u.exec(line);
    if (!match) {
      continue;
    }
    const caller = Number(match[1]);
    const call = match[2]!;
    if (call.startsWith(`prctl(PR_SET_NAME, "${startMarker}"`)) {
      gateway = caller;
      duringLaunches = true;
    } else if (caller === gateway && call.startsWith(`prctl(PR_SET_NAME, "${stopMarker}"`)) {
      duringLaunches = false;
      finished = true;
    }
    if (call.endsWith("<unfinished ...>")) {
      pending.set(caller, { call, duringLaunches });
      continue;
    }
    const resumed = /^<\.\.\. (\w+) resumed>/u.test(call);
    const original = resumed ? pending.get(caller) : undefined;
    pending.delete(caller);
    const invocation = original?.call ?? call;
    const child = / = ([1-9]\d*)$/u.exec(call);
    if (!child || !/^(?:clone3?|fork|vfork)\(/u.test(invocation)) {
      continue;
    }
    if (invocation.includes("CLONE_THREAD")) {
      threadParents.set(Number(child[1]), caller);
    } else if (original?.duringLaunches ?? duringLaunches) {
      launchCallers.push(caller);
    }
  }
  assert(gateway && finished, "Trace did not contain both workload markers");
  const directLaunches = launchCallers.filter((caller) => {
    let group = caller;
    while (threadParents.has(group)) {
      group = threadParents.get(group)!;
    }
    return group === gateway;
  });
  console.log(JSON.stringify({ gateway, launches, gatewayLaunches: directLaunches.length }));
  assert.deepEqual(directLaunches, [], "Gateway threads launched processes during the workload");
}
