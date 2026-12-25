import "../agents/prepared-model-runtime.js";
import "./server-start.js";
import fs from "node:fs/promises";
import path from "node:path";
import { afterAll, assert, beforeAll, expect, it, onTestFinished, vi } from "vitest";
import type { MockInstance } from "vitest";
import { GatewayClientRequestError } from "../../packages/gateway-client/src/request-error.js";
import { UI_RAIL_SHORTCUTS_PREFERENCE_KEY } from "../../packages/gateway-protocol/src/schema/ui-navigation-preferences.js";
import { createDeferred, withinTest } from "../../test/helpers/promise.js";
import { readRegisteredAgentDatabasePaths } from "../agents/agent-delete-databases.js";
import { createEnteredGate, waitForGate } from "../agents/entered-gate.test-support.js";
import { localStateOwnerFixtureEntrypoint } from "../cli/cli-entrypoint.test-support.js";
import { runCliProcessChild } from "../cli/cli-process-child.test-helpers.js";
import {
  getRuntimeConfig,
  readConfigFileSnapshot,
  registerConfigWriteListener,
} from "../config/config.js";
import * as configAudit from "../config/io.audit.js";
import { resolveAgentModelPrimaryValue } from "../config/model-input.js";
import { registerSessionMaintenancePreserveKeysProvider } from "../config/sessions/store-maintenance-preserve.js";
import { acquireGatewayLock } from "../infra/gateway-lock.js";
import type { GatewayScheduler } from "../infra/gateway-scheduler.js";
import { resolveRuntimeWorkerArgv, resolveRuntimeWorkerUrl } from "../infra/runtime-worker-url.js";
import * as pluginLifecycleLease from "../plugins/plugin-lifecycle-lease.js";
import { getActiveGatewayRootWorkHolders } from "../process/gateway-work-admission.js";
import { readAgentDeletionJournalAsync } from "../state/agent-deletion-journal.js";
import { OpenClawStateLeaseAcquisitionError } from "../state/openclaw-state-lease-error.js";
import { setCanonicalUserPreferences } from "../state/user-preferences.js";
import { ensureCanonicalUserProfileForEmail } from "../state/user-profile-writes.js";
import {
  createGatewaySchedulerClock,
  createTestGatewayScheduler,
} from "../test-utils/gateway-scheduler-clock.js";
import {
  createOpenClawTestState,
  type OpenClawTestState,
} from "../test-utils/openclaw-test-state.js";
import { acquireTestPortBlock } from "../test-utils/port-claims.js";
import * as configReload from "./config-reload.js";
import * as agentDatabases from "./server-reload-agent-databases.js";
import { startGatewayServer } from "./server.js";
import { connectGatewayClient, disconnectGatewayClient } from "./test-helpers.e2e.js";

const cliEntrypoint = resolveRuntimeWorkerArgv(
  resolveRuntimeWorkerUrl(localStateOwnerFixtureEntrypoint),
);

const agentId = "readiness-agent";
const publicationGate = createEnteredGate();
const creationBookkeepingCompleted = createDeferred();
let publicationHeld = false;
const watcherFirstAgent = "watcher-first";
let observeAcceptedWrite: (() => void) | undefined;
const heldLeaseAgent = "held-lease";
let heldLeaseApplications = 0;
const publications = new Map<string, ReturnType<typeof createDeferred<void>>>();
const publicationOf = (id: string) => {
  const publication = publications.get(id) ?? createDeferred();
  publications.set(id, publication);
  return publication;
};
let reloadScheduler: GatewayScheduler | undefined;
const token = "agent-config-readiness-token";
const recoveryRestart = vi.fn(() => {
  throw new Error("Agent mutations must hot-apply without a recovery restart");
});
let state: OpenClawTestState;
let claim: Awaited<ReturnType<typeof acquireTestPortBlock>>;
let owner: Awaited<ReturnType<typeof acquireGatewayLock>>;
let server: Awaited<ReturnType<typeof startGatewayServer>>;
let client: Awaited<ReturnType<typeof connectGatewayClient>>;
let reloaderSpy: MockInstance<typeof configReload.startGatewayConfigReloader> | undefined;
let revivalSpy:
  | MockInstance<typeof agentDatabases.reviveAgentDatabasesAfterConfigCommit>
  | undefined;
const connect = () =>
  connectGatewayClient({
    url: `ws://127.0.0.1:${claim.port}`,
    token,
    scopes: ["operator.admin", "operator.read", "operator.write"],
  });
const rpc = (method: string, params: Record<string, unknown>) => client.request(method, params);
const matches = async (result: Promise<unknown>, expected: object) =>
  expect(await result).toMatchObject(expected);
const roster = (entry: Record<string, unknown>) => ({
  agents: expect.arrayContaining([expect.objectContaining(entry)]),
});
const expectSavedOnly = async (id: string) => {
  expect((await readConfigFileSnapshot()).sourceConfig.agents?.entries?.[id]).toBeDefined();
  expect(getRuntimeConfig().agents?.entries?.[id]).toBeUndefined();
};

beforeAll(async () => {
  const startReloader = configReload.startGatewayConfigReloader;
  reloaderSpy = vi
    .spyOn(configReload, "startGatewayConfigReloader")
    .mockImplementation((options) => {
      reloadScheduler = options.scheduler;
      return startReloader({
        ...options,
        onConfigAccepted: async (...args) => {
          await options.onConfigAccepted?.(...args);
          if (args[2].agents?.entries?.[watcherFirstAgent]) {
            observeAcceptedWrite?.();
          }
        },
        onHotReload: async (...args) => {
          if (!publicationHeld && args[1].agents?.entries?.[agentId]) {
            publicationHeld = true;
            await publicationGate.hold();
          }
          const result = await options.onHotReload(...args);
          if (args[0].changedPaths.includes(`agents.entries.${heldLeaseAgent}`)) {
            heldLeaseApplications++;
          }
          for (const id of Object.keys(args[1].agents?.entries ?? {})) {
            publicationOf(id).resolve();
          }
          return result;
        },
      });
    });
  const reviveDatabases = agentDatabases.reviveAgentDatabasesAfterConfigCommit;
  revivalSpy = vi
    .spyOn(agentDatabases, "reviveAgentDatabasesAfterConfigCommit")
    .mockImplementation(async (...args) => {
      await reviveDatabases(...args);
      if (args[0].length === 1 && args[0][0] === agentId) {
        creationBookkeepingCompleted.resolve();
      }
    });
  state = await createOpenClawTestState({
    label: "agent-config-readiness",
    env: {
      OPENCLAW_TEST_MINIMAL_GATEWAY: "0",
      OPENCLAW_SKIP_CHANNELS: "1",
      OPENCLAW_SKIP_GMAIL_WATCHER: "1",
      OPENCLAW_SKIP_CRON: "1",
      OPENCLAW_SKIP_CANVAS_HOST: "1",
      OPENCLAW_SKIP_BROWSER_CONTROL_SERVER: "1",
      OPENCLAW_SKIP_PROVIDERS: "1",
      OPENCLAW_DISABLE_BUNDLED_PLUGINS: "1",
    },
  });
  await state.writeConfig({
    gateway: { mode: "local", auth: { mode: "token", token } },
    agents: {
      ownership: "explicit",
      defaults: { skipBootstrap: true, model: "openai/gpt-4.1" },
      entries: { main: { workspace: state.workspaceDir } },
    },
    plugins: { slots: { memory: "none" } },
  });
  claim = await acquireTestPortBlock({ offsets: [0, 1, 2, 3, 4] });
  owner = await acquireGatewayLock({
    env: state.env,
    port: claim.port,
    allowInTests: true,
  });
  assert.isNotNull(owner);
  server = await startGatewayServer(claim.port, {
    gatewayStateOwner: owner,
    bind: "loopback",
    auth: { mode: "token", token },
    controlUiEnabled: false,
    hotReloadRecovery: recoveryRestart,
  });
  await server.startupSettled;
  client = await connect();
});

afterAll(async () => {
  const errors: unknown[] = [];
  const cleanups: Array<() => Promise<unknown> | void> = [
    () => publicationGate.release(),
    () => client && disconnectGatewayClient(client),
    () => server?.close(),
    () => owner?.release(),
    () => claim?.release(),
    () => state?.cleanup(),
    () => reloaderSpy?.mockRestore(),
    () => revivalSpy?.mockRestore(),
  ];
  for (const cleanup of cleanups) {
    try {
      await cleanup();
    } catch (error) {
      errors.push(error);
    }
  }
  if (errors.length > 0) {
    throw new AggregateError(errors, "Agent config readiness teardown failed");
  }
});

it("publishes agent mutations before acknowledging immediate session and roster requests", async ({
  signal,
}) => {
  const key = `agent:${agentId}:first-session`;
  let creationAcknowledged = false;
  await expect(
    rpc("agents.create", {
      name: "Retired Owner",
      workspace: path.join(state.home, "workspace-retired"),
      expectedOwnerId: "retired-owner",
    }),
  ).rejects.toMatchObject({
    code: "UNAVAILABLE",
    details: { reason: "STATE_OWNER_CHANGED", mutationAccepted: false },
  });
  await expect(fs.stat(path.join(state.home, "workspace-retired"))).rejects.toMatchObject({
    code: "ENOENT",
  });
  const creation = runCliProcessChild({
    nodeArgs: [
      ...cliEntrypoint,
      "agents",
      "add",
      "Readiness Agent",
      "--non-interactive",
      "--json",
      "--workspace",
      path.join(state.home, "workspace-readiness"),
      "--model",
      "openai/gpt-5.6-sol",
    ],
    env: {
      PATH: process.env.PATH,
      SystemRoot: process.env.SystemRoot,
      ...state.envVars,
      OPENCLAW_GATEWAY_TOKEN: token,
      OPENCLAW_GATEWAY_URL: "ws://127.0.0.1:1",
      OPENCLAW_NO_RESPAWN: "1",
      OPENCLAW_DISABLE_BUNDLED_PLUGINS: "1",
    },
  }).then((result) => {
    expect(result.code, result.stderr).toBe(0);
    return JSON.parse(result.stdout);
  });
  onTestFinished(async () => {
    publicationGate.release();
    await Promise.allSettled([creation]);
  });
  const firstSession = creation.then(() => {
    creationAcknowledged = true;
    return rpc("sessions.create", { agentId, key });
  });
  try {
    await waitForGate(
      Promise.all([publicationGate.entered, creationBookkeepingCompleted.promise]),
      firstSession,
      "Creation finished before reaching the held config publication",
      signal,
    );
    await expect(rpc("agents.list", {})).resolves.toMatchObject({
      agents: expect.not.arrayContaining([expect.objectContaining({ id: agentId })]),
    });
    if (creationAcknowledged) {
      await withinTest(firstSession, signal);
    }
    expect(creationAcknowledged, "agents.create acknowledged before runtime publication").toBe(
      false,
    );
  } finally {
    publicationGate.release();
  }
  await matches(creation, { agentId });
  await matches(rpc("agents.list", {}), roster({ id: agentId }));
  expect(await withinTest(firstSession, signal)).toMatchObject({ key });
  await matches(rpc("sessions.list", { agentId }), {
    sessions: expect.arrayContaining([expect.objectContaining({ key })]),
  });

  await matches(
    rpc("agents.update", {
      agentId,
      name: "Ready Immediately",
      model: "openai/gpt-4.1",
    }),
    { ok: true, agentId },
  );
  await matches(rpc("agents.list", {}), roster({ id: agentId, name: "Ready Immediately" }));
  expect(resolveAgentModelPrimaryValue(getRuntimeConfig().agents?.entries?.[agentId]?.model)).toBe(
    "openai/gpt-4.1",
  );
  await matches(rpc("sessions.create", { agentId, key: `agent:${agentId}:after-update` }), {
    key: `agent:${agentId}:after-update`,
  });

  await matches(rpc("agents.delete", { agentId, deleteFiles: false }), { ok: true, agentId });
  for (const incognito of [false, true]) {
    await expect(
      rpc("sessions.create", {
        agentId,
        key: `agent:${agentId}:after-delete`,
        incognito,
      }),
    ).rejects.toThrow(`Unknown agent id "${agentId}"`);
  }
  expect(getRuntimeConfig().agents?.entries?.[agentId]).toBeUndefined();
  expect(recoveryRestart).not.toHaveBeenCalled();
});

it("finishes agent deletion when personal pins change during cleanup preparation", async ({
  signal,
}) => {
  const id = "pin-race-agent";
  await matches(rpc("agents.create", { name: id, workspace: path.join(state.home, id) }), {
    agentId: id,
  });
  await matches(rpc("sessions.create", { agentId: id, key: "agent:" + id + ":chat" }), {
    key: "agent:" + id + ":chat",
  });
  const profile = await ensureCanonicalUserProfileForEmail("purge-pins@example.test", {
    env: state.env,
  });
  const gate = createEnteredGate();
  let preparations = 0;
  const unregister = registerSessionMaintenancePreserveKeysProvider(async ({ native }) => {
    if (++preparations === 1) {
      expect(native).toBe(false);
      await gate.hold();
    }
    return { capture: () => undefined, dispose: () => {} };
  });
  const deletion = rpc("agents.delete", { agentId: id, deleteFiles: false }).then(
    (value) => ({ value }),
    (error: unknown) => ({ error }),
  );
  try {
    await gate.waitForEntry(deletion, "Deletion did not reach cleanup preparation", signal);
    const written = await setCanonicalUserPreferences(
      profile.id,
      { [UI_RAIL_SHORTCUTS_PREFERENCE_KEY]: ["session:agent:main:pinned"] },
      { env: state.env },
    );
    expect(written).toMatchObject({ ok: true });
    gate.release();
    expect(await withinTest(deletion, signal)).toMatchObject({ value: { ok: true, agentId: id } });
    expect(getRuntimeConfig().agents?.entries?.[id]).toBeUndefined();
    expect(preparations).toBe(2);
  } finally {
    gate.release();
    await deletion;
    unregister();
  }
});

it("publishes overlapping mutations from two operators", async ({ signal }) => {
  const peer = await connect();
  try {
    await withinTest(
      Promise.all(
        [client, peer].map(async (operator, index) => {
          const otherOperator = index === 0 ? peer : client;
          for (let round = 0; round < 4; round += 1) {
            const overlapAgentId = `overlap-${index}-${round}`;
            const [creation] = await Promise.allSettled([
              operator.request("agents.create", {
                name: overlapAgentId,
                workspace: path.join(state.home, overlapAgentId),
              }),
            ]);
            if (creation.status === "fulfilled") {
              expect(creation.value).toMatchObject({ agentId: overlapAgentId });
            } else {
              expect(creation.reason).toMatchObject({
                code: "UNAVAILABLE",
                details: {
                  application: {
                    status: "deferred",
                    reason: expect.stringContaining("plugin lifecycle lease"),
                  },
                },
              });
              await publicationOf(overlapAgentId).promise;
            }
            expect(getRuntimeConfig().agents?.entries?.[overlapAgentId]).toBeDefined();
            await matches(
              operator.request("sessions.create", {
                agentId: "main",
                key: `agent:main:${overlapAgentId}`,
              }),
              { key: `agent:main:${overlapAgentId}` },
            );
            const deletion = { agentId: overlapAgentId, deleteFiles: false };
            if (round === 0) {
              const results = await Promise.allSettled([
                operator.request("agents.delete", deletion),
                otherOperator.request("agents.delete", deletion),
              ]);
              expect(results).toContainEqual({
                status: "fulfilled",
                value: expect.objectContaining({ ok: true, agentId: overlapAgentId }),
              });
              for (const result of results) {
                if (result.status === "fulfilled") {
                  expect(result.value).toMatchObject({
                    ok: true,
                    agentId: overlapAgentId,
                    removed: [],
                    failed: [],
                  });
                  continue;
                }
                expect(result.reason).toBeInstanceOf(GatewayClientRequestError);
                expect(result.reason).toMatchObject({ code: "UNAVAILABLE" });
                expect(result.reason.message).toContain(
                  `agent deletion core:agent-deletion/${overlapAgentId} is held by `,
                );
                expect(result.reason.message).toContain("code=OPENCLAW_STATE_LEASE_HELD");
              }
              const workspace = path.join(state.home, overlapAgentId);
              const journal = await readAgentDeletionJournalAsync(overlapAgentId);
              expect(journal).toMatchObject({
                deleteFiles: false,
                cleanupCompleted: true,
                workspaceDir: workspace,
              });
              assert.isDefined(journal);
              const registered = await readRegisteredAgentDatabasePaths(overlapAgentId);
              expect(registered).not.toHaveLength(0);
              await matches(otherOperator.request("agents.delete", deletion), {
                ok: true,
                agentId: overlapAgentId,
                removed: [],
                failed: [],
              });
              await Promise.all([workspace, journal.agentDir].map((kept) => fs.access(kept)));
              expect(await readAgentDeletionJournalAsync(overlapAgentId)).toEqual(journal);
              expect(await readRegisteredAgentDatabasePaths(overlapAgentId)).toEqual(registered);
            } else {
              await matches(operator.request("agents.delete", deletion), {
                ok: true,
                agentId: overlapAgentId,
              });
            }
            expect(getRuntimeConfig().agents?.entries?.[overlapAgentId]).toBeUndefined();
          }
        }),
      ),
      signal,
    );
  } finally {
    await disconnectGatewayClient(peer);
  }
  expect(recoveryRestart).not.toHaveBeenCalled();
});

it("repeats a completed keep-files deletion as a no-op and later deletes its recorded files", async () => {
  const id = "repeat-keep-files";
  const peer = `${id}-peer`;
  const workspace = path.join(state.home, id);
  for (const name of [id, peer]) {
    await matches(rpc("agents.create", { name, workspace: path.join(state.home, name) }), {
      agentId: name,
    });
  }
  const peerKey = `agent:${peer}:chat`;
  await matches(rpc("sessions.create", { agentId: peer, key: peerKey }), { key: peerKey });
  const keepFiles = { agentId: id, deleteFiles: false };
  await matches(rpc("agents.delete", keepFiles), { ok: true, agentId: id });
  const journal = await readAgentDeletionJournalAsync(id);
  expect(journal).toMatchObject({
    deleteFiles: false,
    cleanupCompleted: true,
    workspaceDir: workspace,
  });
  assert.isDefined(journal);
  const registered = await readRegisteredAgentDatabasePaths(id);
  expect(registered).not.toHaveLength(0);
  const defaultWorkspaceFile = path.join(state.stateDir, `workspace-${id}`, "keep.txt");
  await fs.mkdir(path.dirname(defaultWorkspaceFile), { recursive: true });
  await fs.writeFile(defaultWorkspaceFile, "keep");

  for (let repeat = 0; repeat < 2; repeat += 1) {
    await matches(rpc("agents.delete", keepFiles), {
      ok: true,
      agentId: id,
      removed: [],
      failed: [],
    });
  }
  await Promise.all([workspace, journal.agentDir].map((kept) => fs.access(kept)));
  expect(await readAgentDeletionJournalAsync(id)).toEqual(journal);
  expect(await readRegisteredAgentDatabasePaths(id)).toEqual(registered);
  expect(getRuntimeConfig().agents?.entries?.[peer]).toBeDefined();
  await matches(rpc("sessions.list", { agentId: peer }), {
    sessions: expect.arrayContaining([expect.objectContaining({ key: peerKey })]),
  });

  await matches(rpc("agents.delete", { agentId: id, deleteFiles: true }), {
    ok: true,
    agentId: id,
    failed: [],
    removed: expect.arrayContaining([{ path: workspace, method: "trash" }]),
  });
  await expect(fs.access(workspace)).rejects.toThrow();
  expect(await readRegisteredAgentDatabasePaths(id)).toEqual([]);
  expect(await fs.readFile(defaultWorkspaceFile, "utf8")).toBe("keep");
  await fs.access(path.join(state.home, peer));
  expect(recoveryRestart).not.toHaveBeenCalled();
});

it("uses one reload root for an agent write already published by the watcher", async ({
  signal,
}) => {
  const id = watcherFirstAgent;
  const accepted = createDeferred();
  const holders: string[][] = [];
  observeAcceptedWrite = () => {
    holders.push(getActiveGatewayRootWorkHolders());
    accepted.resolve();
  };
  const append = configAudit.appendConfigAuditRecord;
  const audit = vi
    .spyOn(configAudit, "appendConfigAuditRecord")
    .mockImplementation(async (...args) => {
      await append(...args);
      if (args[0].record.event === "config.write") {
        await withinTest(accepted.promise, signal);
      }
    });
  try {
    await matches(rpc("agents.create", { name: id, workspace: path.join(state.home, id) }), {
      agentId: id,
    });
    await matches(rpc("agents.list", {}), roster({ id }));
    expect(holders.length).toBeGreaterThanOrEqual(2);
    for (const owners of holders) {
      expect(owners).toContain("reload:config");
    }
  } finally {
    accepted.resolve();
    observeAcceptedWrite = undefined;
    audit.mockRestore();
  }
});

it("reports a saved create while the lifecycle lease is held and publishes it once after release", async ({
  signal,
}) => {
  const id = heldLeaseAgent;
  const model = "ollama/test";
  const params = { name: id, workspace: path.join(state.home, id), model, onboarding: false };
  const before = await rpc("agents.list", {});
  expect(before).not.toMatchObject(roster({ id }));
  await pluginLifecycleLease.withPluginLifecycleLease({ env: state.env }, async (lease) => {
    lease.assertOwned();
    await expect(
      client.request("agents.create", params, { timeoutMs: 30_000 }),
    ).rejects.toMatchObject({
      code: "UNAVAILABLE",
      message: expect.stringContaining("saved but deferred"),
      details: { application: { status: "deferred", reason: expect.stringContaining("lease") } },
    });
    const saved = (await readConfigFileSnapshot()).sourceConfig.agents?.entries?.[id];
    expect(resolveAgentModelPrimaryValue(saved?.model)).toBe(model);
    expect(await rpc("agents.list", {})).toEqual(before);
    expect(heldLeaseApplications).toBe(0);
    lease.assertOwned();
  });
  await withinTest(publicationOf(id).promise, signal);
  await matches(rpc("agents.list", {}), roster({ id }));
  expect(heldLeaseApplications).toBe(1);
  expect(recoveryRestart).not.toHaveBeenCalled();
});

it("reports unavailable publication and saved-only mutations", async ({ signal }) => {
  assert.isDefined(reloadScheduler);
  const clock = createGatewaySchedulerClock();
  const scheduler = createTestGatewayScheduler(clock.clock);
  const schedule = reloadScheduler.schedule.bind(reloadScheduler);
  let written = createDeferred();
  let awaitingAgent = "";
  const unsubscribe = registerConfigWriteListener((event) => {
    if (event.sourceConfig.agents?.entries?.[awaitingAgent]) {
      written.resolve();
    }
  });
  const scheduleSpy = vi.spyOn(reloadScheduler, "schedule").mockImplementation((job) => {
    if (job.id !== "config:reload") {
      return schedule(job);
    }
    return scheduler.schedule(job);
  });
  try {
    for (const reason of ["storage-error", "lifecycle-busy", "lost-before-reload"] as const) {
      written = createDeferred();
      const unavailableAgent = `unavailable-${reason}`;
      awaitingAgent = unavailableAgent;
      const failedCreation = client
        .request("agents.create", {
          name: unavailableAgent,
          workspace: path.join(state.home, unavailableAgent),
        })
        .then(
          (value) => ({ value }),
          (error: unknown) => ({ error }),
        );
      await withinTest(written.promise, signal);
      const withLease = pluginLifecycleLease.withPluginLifecycleLeaseAsync;
      const acquire = vi.spyOn(pluginLifecycleLease, "withPluginLifecycleLeaseAsync");
      if (reason === "lost-before-reload") {
        acquire.mockImplementationOnce((options, run) =>
          withLease(options, (lease) => {
            vi.spyOn(lease, "assertOwned").mockRejectedValueOnce(new Error("lease lost"));
            return run(lease);
          }),
        );
      } else {
        acquire.mockRejectedValue(
          new OpenClawStateLeaseAcquisitionError("plugin lifecycle lease", {
            kind: "store-unavailable",
            reason,
          }),
        );
      }
      try {
        const delays = reason === "lifecycle-busy" ? [0, 250, 500, 1000, 2000, 4000, 5000] : [0];
        for (const delay of delays) {
          await clock.advanceBy(delay);
        }
        expect(acquire).toHaveBeenCalledTimes(delays.length);
        expect(await withinTest(failedCreation, signal)).toMatchObject({
          error: { code: "UNAVAILABLE", message: expect.stringContaining("(failed)") },
        });
        await expectSavedOnly(unavailableAgent);
      } finally {
        acquire.mockRestore();
      }
    }
  } finally {
    unsubscribe();
    scheduleSpy.mockRestore();
    await scheduler.stop();
  }

  const saved = (await readConfigFileSnapshot()).sourceConfig;
  await state.writeConfig({
    ...saved,
    gateway: { ...saved.gateway, reload: { mode: "off" } },
  });
  await expect(
    rpc("agents.create", {
      name: "Saved Only",
      workspace: path.join(state.home, "workspace-saved-only"),
    }),
  ).rejects.toMatchObject({
    code: "UNAVAILABLE",
    message: expect.stringContaining("saved"),
  });
  await expectSavedOnly("saved-only");
  expect(recoveryRestart).not.toHaveBeenCalled();
});
