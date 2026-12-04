import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { waitForDead } from "../../../test/helpers/process-wait.js";
import { withinTest } from "../../../test/helpers/promise.js";
import * as gatewayService from "../../daemon/service.js";
import { createMockGatewayService } from "../../daemon/service.test-helpers.js";
import { listDirectoryTreeStrictSync } from "../../infra/directory-walk.js";
import { acquireGatewayStateOwner } from "../../infra/gateway-state-owner.js";
import {
  resolvePackageActivationControl,
  resolvePackageActivationHelper,
} from "../../infra/package-update-activation-journal.js";
import { createPackageActivationLifetimeFixture } from "../../infra/package-update-activation-lifetime.test-support.js";
import {
  readPackageActivationReceipt,
  runPackageActivationRecovery,
} from "../../infra/package-update-activation.js";
import {
  publicationActivation,
  withPublicationFence,
} from "../../infra/package-update-publication.test-support.js";
import { createPackageSwapFixture } from "../../infra/package-update-swap.test-support.js";
import { resolveRuntimeWorkerUrl } from "../../infra/runtime-worker-url.js";
import * as packageTarget from "../../infra/update-check-package-target.js";
import * as updateCheck from "../../infra/update-check.js";
import * as updateGlobal from "../../infra/update-global.js";
import { assertManagedUpdateLeaseDatabaseIdentity } from "../../infra/update-managed-service-handoff-database.js";
import * as handoffLease from "../../infra/update-managed-service-handoff-lease.js";
import { POST_CORE_UPDATE_ENV } from "../../infra/update-post-core-context.js";
import type { UpdateRecoveryFence } from "../../infra/update-run-recovery.js";
import { defaultRuntime } from "../../runtime.js";
import { stateNativeProcessEntrypoints } from "../../state/native-process-runtime.test-support.js";
import {
  createOpenClawTestState,
  type OpenClawTestState,
} from "../../test-utils/openclaw-test-state.js";
import { killPidIfAlive } from "../../test-utils/process-tree.js";
import { writeFixtureJsonSync } from "../cli-fixtures.test-support.js";
import * as shared from "./shared.js";
import { updateExecutorNativeEntrypoints } from "./update-command-executor-native-runtime.test-support.js";
import { prepareUpdateCommand } from "./update-command-run.js";
import { updateCommand } from "./update-command.js";
import {
  createInterruptedPackagePublication,
  preparePackagePublication,
} from "./update-package-publication.test-support.js";

const mocks = vi.hoisted(() => ({ root: vi.fn() }));
// Activation previews select explicit package targets from a stable installation.
vi.mock("../../version.js", async (original) => ({
  ...(await original<typeof import("../../version.js")>()),
  VERSION: "2026.11.13",
}));
vi.mock("./shared.js", async (original) => ({
  ...(await original<typeof import("./shared.js")>()),
  resolveUpdateRoot: mocks.root,
}));
const fixtures = createPackageActivationLifetimeFixture();
const createHandoffStore = handoffLease.createManagedHandoffLeaseStore;
let state: OpenClawTestState;
let fixtureRoot: string;
beforeEach(async () => {
  fixtureRoot = fixtures.setup().root;
  state = await createOpenClawTestState({
    label: "package-admission",
    env: { OPENCLAW_UPDATE_RUN_ID: undefined },
  });
  await state.writeConfig({ plugins: { enabled: false } });
  vi.spyOn(defaultRuntime, "error").mockImplementation(() => undefined);
});
afterEach(async () => {
  await state.cleanup();
  await fixtures.lifetime.cleanup();
  vi.restoreAllMocks();
});

function snapshot(root: string) {
  return listDirectoryTreeStrictSync(root)
    .map((walkEntry) => walkEntry.relativePath)
    .map(String)
    .toSorted()
    .map((name) => {
      const file = path.join(root, name);
      const stat = fs.lstatSync(file);
      return { name, inode: stat.ino, bytes: stat.isFile() ? fs.readFileSync(file) : undefined };
    });
}
async function expectUnchanged(work: () => Promise<unknown>) {
  const before = snapshot(fixtureRoot);
  await work();
  expect(snapshot(fixtureRoot)).toEqual(before);
}

function preparePreview(
  f: Pick<Awaited<ReturnType<typeof fixtures.prepare>>, "params" | "packageRoot">,
) {
  mocks.root.mockResolvedValue(f.packageRoot);
  vi.spyOn(shared, "resolveGlobalManager").mockResolvedValue("npm");
  vi.spyOn(updateCheck, "resolveUpdateInstallKind").mockResolvedValue("package");
  vi.spyOn(updateGlobal, "resolveGlobalInstallTarget").mockResolvedValue(f.params.installTarget);
  vi.spyOn(packageTarget, "fetchNpmPackageTargetStatus").mockResolvedValue({
    version: "3.0.0",
    nodeEngine: ">=24.22.1",
  });
  vi.spyOn(gatewayService, "resolveGatewayService").mockReturnValue(createMockGatewayService());
  vi.spyOn(defaultRuntime, "writeJson").mockImplementation(() => undefined);
}
const preview = () => updateCommand({ dryRun: true, json: true, tag: "3.0.0" });
function expectPreview(note: RegExp, targetVersion?: string) {
  expect(defaultRuntime.writeJson).toHaveBeenCalledWith(
    expect.objectContaining({
      dryRun: true,
      ...(targetVersion ? { targetVersion } : {}),
      notes: expect.arrayContaining([expect.stringMatching(note)]),
    }),
  );
}
function writeRunnablePackage(root: string, entry = 'import "./dist/index.js";\n') {
  fs.writeFileSync(path.join(root, "openclaw.mjs"), entry);
  writeFixtureJsonSync(path.join(root, "package.json"), {
    name: "openclaw",
    version: "1.0.0",
    type: "module",
    bin: { openclaw: "openclaw.mjs" },
  });
}
function prepareRunnablePreview(
  f: Parameters<typeof preparePreview>[0] & { launcher: string },
  entry?: string,
) {
  writeRunnablePackage(f.packageRoot, entry);
  fs.unlinkSync(f.launcher);
  fs.symlinkSync("../lib/node_modules/openclaw/openclaw.mjs", f.launcher);
  preparePreview(f);
}
async function settle(f: { packageRoot: string }) {
  await expect(prepareUpdateCommand({ json: true })).resolves.toMatchObject({
    discoveredRoot: f.packageRoot,
  });
  expect(readPackageActivationReceipt(f.packageRoot)).toBeUndefined();
}
async function publication(phase: Parameters<typeof createInterruptedPackagePublication>[1]) {
  const f = await createInterruptedPackagePublication(fixtureRoot, phase);
  preparePreview(f);
  return {
    ...f,
    liveFile: path.join(f.packageRoot, "dist/index.js"),
    previousFile: path.join(f.anchor, "previous/dist/index.js"),
    retiredFile: path.join(
      `${f.anchor}.superseded-${f.record.descriptor.operationId}`,
      "previous/dist/index.js",
    ),
  };
}

async function expectLiveOwnerBlocks(
  f: { packageRoot: string; anchor: string },
  fence: UpdateRecoveryFence,
) {
  const before = [snapshot(f.packageRoot), snapshot(f.anchor)];
  const databasePath = handoffLease.resolveManagedUpdateLeaseDatabasePath();
  const callerTmp = path.join(fixtureRoot, "caller-tmp");
  fs.mkdirSync(callerTmp, { mode: 0o700 });
  const callerDatabasePath = path.join(callerTmp, "managed-update-handoffs.sqlite");
  vi.mocked(handoffLease.resolveManagedUpdateLeaseDatabasePath).mockReturnValue(callerDatabasePath);
  try {
    await vi.mocked(handoffLease.createManagedHandoffLeaseStore).withImplementation(
      (options, logger) => {
        expect([databasePath, callerDatabasePath]).toContain(options?.databasePath);
        return createHandoffStore(options, logger);
      },
      async () => {
        await expect(prepareUpdateCommand({ json: true })).rejects.toThrow(
          "Another update executor owns this installation.",
        );
        fence.assertCurrent();
        expect([snapshot(f.packageRoot), snapshot(f.anchor)]).toEqual(before);
      },
    );
  } finally {
    vi.mocked(handoffLease.resolveManagedUpdateLeaseDatabasePath).mockReturnValue(databasePath);
  }
}

describe.skipIf(process.platform === "win32")("package activation admission", () => {
  it(
    "recovers published activation after its stalled maintenance worker loses the executor",
    { timeout: 40_000 },
    async ({ signal }) => {
      const f = await publication("publication-complete");
      const databasePath = state.path("state", "orphan-maintenance.sqlite");
      fs.mkdirSync(path.dirname(databasePath), { recursive: true });
      const executorUrl = resolveRuntimeWorkerUrl(updateExecutorNativeEntrypoints.executor).href;
      const ownerUrl = resolveRuntimeWorkerUrl(
        stateNativeProcessEntrypoints.gatewayStateOwner,
      ).href;
      const importArgs = executorUrl.endsWith(".ts")
        ? ["--import", path.resolve("scripts/tsx.mjs")]
        : [];
      const worker = `
      import { json } from "node:stream/consumers";
      import { DatabaseSync } from "node:sqlite";
      import { withDelegatedUpdateCommandExecutor } from ${JSON.stringify(executorUrl)};
      import { acquireGatewayStateOwner } from ${JSON.stringify(ownerUrl)};
      const grant = await json(process.stdin);
      await withDelegatedUpdateCommandExecutor(grant, grant.runId, grant.root, async () => {
        const owner = acquireGatewayStateOwner({ databasePath: ${JSON.stringify(databasePath)} });
        const db = new DatabaseSync(${JSON.stringify(databasePath)});
        db.exec("CREATE TABLE witness(value TEXT); BEGIN; INSERT INTO witness VALUES ('unfinished')");
        process.on("SIGTERM", () => {});
        process.send(process.pid);
        setInterval(() => {}, 1000);
        await new Promise(() => {});
        db.close();
        owner.release();
      });
    `;
      const parentSource = `
      import { spawn } from "node:child_process";
      import { withUpdateCommandExecutor, withUpdateCommandExecutorChild } from ${JSON.stringify(executorUrl)};
      await withUpdateCommandExecutor("orphan-maintenance", async executor => {
        const fence = await executor.enter(${JSON.stringify(f.packageRoot)});
        await withUpdateCommandExecutorChild(fence, ${JSON.stringify(f.packageRoot)}, (grant, beforeInput) => new Promise((resolve, reject) => {
          const child = spawn(process.execPath, [...${JSON.stringify(importArgs)}, "--input-type=module", "-e", ${JSON.stringify(worker)}], { stdio: ["pipe", "inherit", "inherit", "ipc"] });
          child.once("error", reject);
          child.once("spawn", () => { beforeInput(child.pid); child.stdin.end(JSON.stringify(grant)); });
          child.once("message", pid => process.send(pid));
          child.once("exit", resolve);
        }));
      }, { existingAuthority: ${JSON.stringify(f.record.descriptor.authority)} });
    `;
      const parent = spawn(
        process.execPath,
        [...importArgs, "--input-type=module", "-e", parentSource],
        {
          env: { ...process.env, HOME: fixtureRoot, OPENCLAW_STATE_DIR: state.root },
          stdio: ["ignore", "pipe", "pipe", "ipc"],
        },
      );
      let stderr = "";
      parent.stderr?.on("data", (bytes) => {
        stderr += String(bytes);
      });
      parent.stdout?.resume();
      const exited = once(parent, "exit");
      const closed = once(parent, "close");
      let workerPid: number | undefined;
      try {
        [workerPid] = await withinTest(once(parent, "message"), signal);
        expect(() => acquireGatewayStateOwner({ databasePath }), stderr).toThrow(
          "database is busy",
        );
        parent.kill("SIGKILL");
        await withinTest(exited, signal);
        await waitForDead(workerPid!, signal);
        acquireGatewayStateOwner({ databasePath }).release();
        using db = new DatabaseSync(databasePath);
        expect(db.prepare("SELECT * FROM witness").all()).toEqual([]);
        await settle(f);
      } finally {
        killPidIfAlive(workerPid);
        if (parent.exitCode === null && parent.signalCode === null) {
          parent.kill("SIGKILL");
        }
        await closed;
      }
    },
  );
  it.each([
    "prepared",
    "publishing",
    "publication-complete",
    "damaged candidate",
    "manual install",
    "copied journal",
    "manual with published launcher",
  ] as const)(
    "settles only verified or obsolete package publication with the original lease (%s)",
    async (phase) => {
      const manual = [
        "manual install",
        "copied journal",
        "manual with published launcher",
      ].includes(phase);
      const f = await publication(
        phase === "prepared" || phase === "publishing" ? phase : "publication-complete",
      );
      if (manual) {
        fs.renameSync(f.packageRoot, `${f.packageRoot}.external-backup`);
        fs.cpSync(`${f.packageRoot}.external-backup`, f.packageRoot, { recursive: true });
        writeRunnablePackage(f.packageRoot);
        if (phase !== "manual with published launcher") {
          fs.renameSync(f.launcher, `${f.launcher}.external-backup`);
          fs.symlinkSync("../lib/node_modules/openclaw/openclaw.mjs", f.launcher);
        }
        if (phase === "copied journal") {
          const control = resolvePackageActivationControl(f.anchor);
          fs.renameSync(control, `${control}.external-backup`);
          fs.cpSync(`${control}.external-backup`, control, { recursive: true });
        }
      }
      if (phase === "damaged candidate") {
        fs.appendFileSync(f.liveFile, "// changed live content\n");
      }
      const retained = () => [snapshot(f.packageRoot), snapshot(f.anchor)];
      const before = retained();
      if (phase === "damaged candidate" || phase === "manual with published launcher") {
        await expect(prepareUpdateCommand({ json: true })).rejects.toThrow(
          phase === "damaged candidate"
            ? "inventoried dist files changed"
            : "openclaw update repair",
        );
        expect(retained()).toEqual(before);
        return;
      }
      const previous = fs.readFileSync(f.previousFile);
      const candidate = fs.readFileSync(f.liveFile);
      await expectUnchanged(preview);
      expectPreview(/Would settle.*update can proceed/);
      await withPublicationFence(f.packageRoot, (fence) => expectLiveOwnerBlocks(f, fence));

      await settle(f);
      if (manual) {
        expect(defaultRuntime.error).toHaveBeenCalledWith(
          expect.stringContaining("Stale package publication"),
        );
      }
      assertManagedUpdateLeaseDatabaseIdentity(f.record.descriptor.authority);
      expect(fs.readFileSync(f.liveFile)).toEqual(candidate);
      expect(fs.readFileSync(f.retiredFile)).toEqual(previous);
    },
  );
  it("retires an untouched preparation before a new update without publishing its candidate", async () => {
    const f = await createPackageSwapFixture(fixtureRoot);
    prepareRunnablePreview(f);
    await withPublicationFence(f.packageRoot, async (fence) => {
      const prepared = await preparePackagePublication(f, publicationActivation(fence));
      await expectLiveOwnerBlocks({ ...f, ...prepared }, fence);
    });
    const installed = snapshot(f.packageRoot);
    const launcher = fs.readlinkSync(f.launcher);
    await expectUnchanged(preview);
    expectPreview(/Would settle.*publication-not-started/);

    await expect(prepareUpdateCommand({ json: true })).resolves.toMatchObject({
      discoveredRoot: f.packageRoot,
    });

    expect(snapshot(f.packageRoot)).toEqual(installed);
    expect(fs.readlinkSync(f.launcher)).toEqual(launcher);
    expect(readPackageActivationReceipt(f.packageRoot)).toMatchObject({ phase: "complete" });
  });
  it("settles a verified candidate after the recorded-store holder dies", async () => {
    const f = await publication("prepared");
    const candidate = fs.readFileSync(f.liveFile);
    const cut = "transition-after-commit";
    const child = fixtures.spawnChild([
      cut,
      fixtureRoot,
      JSON.stringify(f.record.descriptor.authority),
      JSON.stringify(f.record),
    ]);
    const closed = once(child, "close");
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (bytes) => (stdout += String(bytes)));
    child.stderr.on("data", (bytes) => (stderr += String(bytes)));
    try {
      expect(await closed, stderr).toEqual([null, "SIGKILL"]);
      expect(JSON.parse(stdout.trim())).toEqual({ cut, pid: child.pid });
      await settle(f);
      expect(fs.readFileSync(f.liveFile)).toEqual(candidate);
    } finally {
      await fixtures.stopChild(child, closed);
    }
  });
  it("admits an unpublished prepared update after boot-time lease loss", async () => {
    const f = await fixtures.prepare();
    preparePreview(f);
    fs.unlinkSync(handoffLease.resolveManagedUpdateLeaseDatabasePath());
    await settle(f);
    expect(defaultRuntime.error).toHaveBeenCalledWith(
      expect.stringContaining("Retired unpublished prepared package update"),
    );
    expect(fs.readFileSync(f.launcher, "utf8")).toBe("old launcher\n");
  });
  it.each([
    { lease: "missing", live: "candidate" },
    { lease: "missing", live: "previous" },
    { lease: "missing", live: "damaged candidate" },
    { lease: "replaced", live: "candidate" },
  ])(
    "dry-run preserves a publication-complete receipt with a $lease lease and $live live",
    async ({ lease, live }) => {
      const f = await publication("publication-complete");
      const previousBytes = fs.readFileSync(f.previousFile);
      if (live === "previous") {
        const previousRoot = path.join(f.anchor, "previous");
        writeRunnablePackage(previousRoot);
        fs.renameSync(f.packageRoot, path.join(f.anchor, "candidate"));
        fs.renameSync(path.join(f.anchor, "previous"), f.packageRoot);
      } else if (live === "damaged candidate") {
        fs.appendFileSync(f.liveFile, "// changed live content\n");
      }
      const { databasePath } = f.record.descriptor.authority;
      fs.renameSync(databasePath, `${databasePath}.lost`);
      if (lease === "replaced") {
        fs.copyFileSync(`${databasePath}.lost`, databasePath);
        fs.chmodSync(databasePath, 0o600);
      }
      const packageBytes = fs.readFileSync(f.liveFile);
      if (live === "damaged candidate") {
        await expectUnchanged(() => expect(preview()).rejects.toMatchObject({ code: 1 }));
        expect(defaultRuntime.writeJson).toHaveBeenCalledWith(
          expect.objectContaining({ reason: "update-recovery-pending" }),
        );
        expect(defaultRuntime.error).toHaveBeenCalledWith(
          expect.stringContaining("inventoried dist files changed"),
        );
        return;
      }
      await expectUnchanged(preview);
      expectPreview(/Would settle.*update can proceed/, "3.0.0");
      const previousPostCore = process.env[POST_CORE_UPDATE_ENV];
      vi.stubEnv(POST_CORE_UPDATE_ENV, "1");
      try {
        await expectUnchanged(() =>
          expect(prepareUpdateCommand({ dryRun: true, json: true })).rejects.toMatchObject({
            name: "UpdateCommandPendingRecoveryFailure",
          }),
        );
      } finally {
        vi.stubEnv(POST_CORE_UPDATE_ENV, previousPostCore);
      }
      await settle(f);
      expect(fs.readFileSync(f.liveFile)).toEqual(packageBytes);
      if (live === "candidate") {
        expect(fs.readFileSync(f.retiredFile)).toEqual(previousBytes);
      }
    },
  );
  it("previews archival of a completed receipt without changing a leftover helper", async () => {
    const f = await fixtures.prepare();
    await runPackageActivationRecovery(f.anchor, "repair", f.operationId);
    await runPackageActivationRecovery(f.anchor, "retire", f.operationId);
    fs.writeFileSync(resolvePackageActivationHelper(f.anchor), "retained helper");
    prepareRunnablePreview(f, "export {};\n");
    await expectUnchanged(preview);
    expectPreview(/publication-retired/);
  });
});
