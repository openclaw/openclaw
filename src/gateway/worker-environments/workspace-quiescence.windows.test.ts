import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import { runtimeProcessEntrypoints } from "../../infra/runtime-process-entrypoints.js";
import {
  resolveRuntimeWorkerArgv,
  resolveRuntimeWorkerUrl,
} from "../../infra/runtime-worker-url.js";
import { runCommandWithTimeout } from "../../process/exec.js";
import {
  legacyWindowsWorkspaceQuiescenceAcquireArgv,
  workspaceQuiescenceArguments,
  workspaceQuiescenceArgv,
} from "./workspace-quiescence-scripts.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);

async function fixture(controls: "inline" | "worker" = "inline") {
  const root = tempDirs.make("openclaw-windows-quiescence-test-");
  const home = path.join(root, "home");
  const directory = path.join(root, "shared workspace");
  await Promise.all([fs.mkdir(home), fs.mkdir(directory)]);
  const workspace = await fs.realpath(directory);
  const execute = (args: string[]) =>
    runCommandWithTimeout([process.execPath, ...args], {
      timeoutMs: 10_000,
      baseEnv: { ...process.env, HOME: home, USERPROFILE: home },
    });
  const run = (
    input: Parameters<typeof workspaceQuiescenceArgv>[1],
    mode: Parameters<typeof workspaceQuiescenceArgv>[2] = "shared-host",
  ) => {
    if (input.action === "acquire") {
      return execute(legacyWindowsWorkspaceQuiescenceAcquireArgv(workspace, input, mode).slice(1));
    }
    if (controls === "inline") {
      return execute(workspaceQuiescenceArgv(workspace, input, mode).slice(1));
    }
    const entry =
      input.action === "renew"
        ? runtimeProcessEntrypoints.workspaceQuiescenceRenew
        : runtimeProcessEntrypoints.workspaceQuiescenceRelease;
    return execute([
      ...resolveRuntimeWorkerArgv(resolveRuntimeWorkerUrl(entry)),
      ...workspaceQuiescenceArguments(workspace, input, mode, "owned"),
    ]);
  };
  return {
    home,
    workspace,
    run,
    acquire: () => run({ action: "acquire", nonce: "", timeoutMs: 20_000 }),
    renew: (nonce: string) =>
      run({ action: "renew", nonce, timeoutMs: 20_000, validationMode: "final" }),
    release: (nonce: string) => run({ action: "release", nonce }, "dedicated"),
  };
}

function leaseDatabase(home: string) {
  return path.join(home, ".openclaw-worker", "quiescence", "windows-shared-host.sqlite");
}

function readLease(home: string, workspace: string) {
  using database = new DatabaseSync(leaseDatabase(home), { readOnly: true });
  return database
    .prepare("SELECT lease_json FROM workspace_leases WHERE workspace_key = ?")
    .get(createHash("sha256").update(workspace).digest("hex")) as
    | { lease_json: string }
    | undefined;
}

async function expectLeaseRoundTrip(lease: Awaited<ReturnType<typeof fixture>>) {
  const { home, workspace, acquire, renew, release } = lease;
  const quiesced = await acquire();
  expect(quiesced.code, quiesced.stderr).toBe(0);
  const nonce = /^quiesced ([a-f0-9]{32})\n$/u.exec(quiesced.stdout)?.[1];
  expect(nonce).toBeDefined();
  const before = JSON.parse(readLease(home, workspace)!.lease_json);
  expect(before).toMatchObject({ nonce, sharedHost: true });

  const renewed = await renew(nonce!);
  expect(renewed, renewed.stderr).toMatchObject({ code: 0, stdout: `renewed ${nonce}\n` });
  const after = JSON.parse(readLease(home, workspace)!.lease_json);
  expect(after).toEqual({ ...before, expiresAtMs: expect.any(Number) });
  expect(after.expiresAtMs).toBeGreaterThan(before.expiresAtMs);

  await expect(release(nonce!)).resolves.toMatchObject({ code: 0, stdout: "" });
  expect(readLease(home, workspace)).toBeUndefined();
}

describe.runIf(process.platform === "win32")("Windows workspace quiescence", () => {
  it("renews and releases a shared-host lease through the standalone worker entries", async () => {
    await expectLeaseRoundTrip(await fixture("worker"));
  });

  it("serializes file-backed shared-host lease acquisition, renewal, and release", async () => {
    const lease = await fixture();
    await expectLeaseRoundTrip(lease);
    const { home, workspace: realWorkspace, acquire, release, run } = lease;

    const database = new DatabaseSync(leaseDatabase(home));
    const insert = database.prepare(
      "INSERT INTO workspace_leases (workspace_key, lease_json) VALUES (?, ?)",
    );
    for (const [leaseWorkspace, expiresAtMs] of [
      [realWorkspace, 1],
      ["abandoned-workspace", 1],
      ["active-workspace", Date.now() + 60_000],
    ] as const) {
      insert.run(
        createHash("sha256").update(leaseWorkspace).digest("hex"),
        JSON.stringify({ expiresAtMs }),
      );
    }
    database.close();
    const simultaneous = await Promise.all([acquire(), acquire()]);
    expect(simultaneous.filter((result) => result.code === 0)).toHaveLength(1);
    expect(simultaneous.find((result) => result.code !== 0)?.stderr).toContain(
      "workspace quiescence lease is already active",
    );
    expect(readLease(home, "abandoned-workspace")).toBeUndefined();
    expect(readLease(home, "active-workspace")).toBeDefined();
    const winner = simultaneous.find((result) => result.code === 0)!;
    const winnerNonce = /^quiesced ([a-f0-9]{32})\n$/u.exec(winner.stdout)?.[1];
    expect(winnerNonce).toBeDefined();
    await expect(release(winnerNonce!)).resolves.toMatchObject({ code: 0 });
    expect(readLease(home, realWorkspace)).toBeUndefined();

    const dedicated = await run({ action: "acquire", nonce: "", timeoutMs: 20_000 }, "dedicated");
    expect(dedicated.code).not.toBe(0);
    expect(dedicated.stderr).toContain("workspace quiescence requires POSIX");
  });

  it("retains the active lease when a transactional renewal is interrupted", async () => {
    const { home, workspace: realWorkspace, acquire, renew, release } = await fixture();
    const quiesced = await acquire();
    const nonce = /^quiesced ([a-f0-9]{32})\n$/u.exec(quiesced.stdout)?.[1];
    expect(nonce).toBeDefined();
    const before = readLease(home, realWorkspace)?.lease_json;

    const interrupted = spawn(
      process.execPath,
      [
        "-e",
        String.raw`const { DatabaseSync } = require("node:sqlite");
const database = new DatabaseSync(process.argv[1]);
database.exec("BEGIN IMMEDIATE");
database.prepare("UPDATE workspace_leases SET lease_json = ? WHERE workspace_key = ?").run(process.argv[3], process.argv[2]);
process.stdout.write("updated\n");
setInterval(() => {}, 1000);`,
        leaseDatabase(home),
        createHash("sha256").update(realWorkspace).digest("hex"),
        JSON.stringify({ ...JSON.parse(before!), expiresAtMs: Date.now() + 60_000 }),
      ],
      { stdio: ["ignore", "pipe", "pipe"] },
    );
    const [updated] = (await once(interrupted.stdout, "data")) as [Buffer];
    expect(updated.toString("utf8")).toBe("updated\n");
    expect(interrupted.kill()).toBe(true);
    await once(interrupted, "exit");
    expect(readLease(home, realWorkspace)?.lease_json).toBe(before);

    await expect(renew(nonce!)).resolves.toMatchObject({ code: 0, stdout: `renewed ${nonce}\n` });
    await expect(release(nonce!)).resolves.toMatchObject({ code: 0 });
    expect(readLease(home, realWorkspace)).toBeUndefined();
  });
});
