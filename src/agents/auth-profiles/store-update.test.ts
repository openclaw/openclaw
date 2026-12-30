import fs, { copyFileSync, existsSync, renameSync } from "node:fs";
import path from "node:path";
import { deserialize } from "node:v8";
import { Worker } from "node:worker_threads";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { afterEach, expect, it, vi } from "vitest";
import {
  SqliteWorkerError,
  hasSqliteWorkerOutcomeUnknown,
  type SqliteWorkerRequest,
} from "../../infra/sqlite-worker-contract.js";
import * as operationAdmission from "../../infra/sqlite-worker-operation-admission.js";
import { sqliteWorkerOwnerProbe as probe } from "../../infra/sqlite-worker-owner-probe.test-support.js";
import * as sqliteWorkerStore from "../../infra/sqlite-worker-store.js";
import { closeOpenClawAgentDatabasesAsync } from "../../state/openclaw-agent-db.js";
import * as executions from "../../state/openclaw-agent-execution.js";
import * as workerPublications from "../../state/openclaw-agent-worker-store.js";
import { resolveOpenClawStateSqlitePath } from "../../state/openclaw-state-db.paths.js";
import { captureOpenClawStateWorkerContext } from "../../state/openclaw-state-worker-context.js";
import {
  authProfileCredentialPublication,
  captureAuthProfileCredentialAuthority,
} from "../../state/user-model-account-authority.js";
import {
  connectUserModelAccount,
  readUserModelAuthProfile,
} from "../../state/user-model-accounts.js";
import { ensureGatewayOwnerProfile } from "../../state/user-profiles.js";
import { withEnv } from "../../test-utils/env.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { createTestCheckpoint } from "../entered-gate.test-support.js";
import { continueAuthProfileAuthorization } from "./authorization-lifetime.js";
import { noteCommittedSharedAuthStoreOwnership } from "./path-resolve.js";
import { loadPersistedAuthProfileStore as readPersistedStore } from "./persisted.js";
import { mergeLocalAuthProfileStoreWithInheritedStore } from "./runtime-snapshot-owner.js";
import {
  clearRuntimeAuthProfileStoreSnapshots,
  getRuntimeAuthProfileStoreSnapshotCore as snapshot,
  registerRuntimeAuthProfileStoreMutationListener,
  setRuntimeAuthProfileStoreSnapshot as setSnapshot,
} from "./runtime-snapshots.js";
import * as sqliteRead from "./sqlite-read.js";
import {
  runAuthProfileWriteTransaction,
  resolveAuthProfileDatabasePath,
  writePersistedAuthProfileStoreRaw,
} from "./sqlite.js";
import {
  loadAuthProfileStoreForRuntime as loadStore,
  loadAuthProfileStoreForRuntimeAsync,
  saveAuthProfileStore,
  updateAuthProfileStoreWithLock as updateStore,
} from "./store-runtime.js";
import * as publication from "./store-update-publication.js";
import {
  createAuthProfileStoreUpdatePublisher,
  runAuthProfileStoreUpdate,
} from "./store-update.js";
import { withEnvOnlyAuthProfileStore } from "./store.js";
import type { AuthProfileStore } from "./types.js";
import { reserveAuthProfileUsagePreparation } from "./usage-lifecycle.js";
import { markAuthProfileBlockedUntil } from "./usage.js";

const saveOptions = { filterExternalAuthProfiles: false, syncExternalCli: false };
const credential = (key: string) => ({ type: "api_key" as const, provider: "fixture", key });
const makeStore = (
  keys: Record<string, string>,
  state: Partial<Omit<AuthProfileStore, "profiles" | "version">> = {},
): AuthProfileStore => ({
  version: 1,
  profiles: Object.fromEntries(Object.entries(keys).map(([id, key]) => [id, credential(key)])),
  ...state,
});
function save(current: AuthProfileStore, agentDir?: string) {
  saveAuthProfileStore(current, agentDir, saveOptions);
}
function seedInherited(shared: AuthProfileStore, local: AuthProfileStore, agentDir: string) {
  seedSnapshot(shared);
  seedSnapshot(local, agentDir, shared);
}
function update(
  changes: { profiles?: Record<string, string>; order?: string[] },
  agentDir?: string,
  sharedStoreWrite = false,
) {
  return updateStore({
    agentDir,
    sharedStoreWrite,
    saveOptions,
    updater(current) {
      if (changes.profiles) {
        Object.assign(current.profiles, makeStore(changes.profiles).profiles);
      }
      if (changes.order) {
        current.order = { fixture: changes.order };
      }
      return true;
    },
  });
}
function seedSnapshot(current: AuthProfileStore, agentDir?: string, inherited?: AuthProfileStore) {
  save(current, agentDir);
  setSnapshot(
    inherited ? mergeLocalAuthProfileStoreWithInheritedStore(current, inherited) : current,
    agentDir,
  );
}
const withState = (run: Parameters<typeof withOpenClawTestState>[1]) =>
  withOpenClawTestState({ scenario: "minimal" }, run);

async function prepareCredentialReader(env: NodeJS.ProcessEnv, agentDir?: string) {
  const context = captureOpenClawStateWorkerContext({ env });
  const reader = agentDir
    ? await sqliteRead.prepareAgentAuthProfileRowsRead({
        databasePath: resolveAuthProfileDatabasePath(agentDir),
        agentId: "child",
        env,
      })
    : undefined;
  try {
    const authority = reader
      ? reader.captureCredentialAuthority("selected")!
      : captureAuthProfileCredentialAuthority(
          context,
          {
            identity: `${context.admission.identity.key}:${context.admission.identity.birthtime ?? ""}`,
            databasePath: context.admission.databasePath,
          },
          "selected",
        );
    const rows = reader ? await reader.read() : await sqliteRead.readSharedAuthProfileRows(context);
    authority.observe(
      sqliteRead.loadPersistedAuthProfileStoreFromRows(
        rows,
        agentDir ? resolveAuthProfileDatabasePath(agentDir) : context.admission.databasePath,
      )?.profiles.selected,
    );
    return authority.readCurrentCredential;
  } finally {
    await reader?.dispose();
  }
}

afterEach(() => {
  vi.restoreAllMocks();
  clearRuntimeAuthProfileStoreSnapshots();
});

it("updates a cold auth owner without synchronous legacy-source probes", async () => {
  await withState(async (state) => {
    const agentDir = state.agentDir("child");
    save(makeStore({ selected: "synthetic-before" }), agentDir);
    await closeOpenClawAgentDatabasesAsync();
    const exists = vi.spyOn(fs, "existsSync");
    expect(await update({ profiles: { selected: "synthetic-after" } }, agentDir)).toMatchObject({
      profiles: { selected: credential("synthetic-after") },
    });
    expect(
      exists.mock.calls.filter(
        ([file]) =>
          path.dirname(String(file)) === agentDir &&
          ["auth-profiles.json", "auth-state.json", "auth.json"].includes(
            path.basename(String(file)),
          ),
      ),
    ).toEqual([]);
  });
});

it("publishes a durable shared block without withdrawing inherited snapshots", async () => {
  await withState(async (state) => {
    const agentDir = state.agentDir("child");
    save(makeStore({ shared: "synthetic-shared" }));
    save(makeStore({ local: "synthetic-local" }), agentDir);
    const options = { externalCli: { mode: "none" as const } };
    setSnapshot(await loadAuthProfileStoreForRuntimeAsync(undefined, options));
    const child = await loadAuthProfileStoreForRuntimeAsync(agentDir, options);
    setSnapshot(child, agentDir);
    expect(snapshot(agentDir)?.profiles).toEqual(child.profiles);
    const observed: Array<{ availabilityOnly: boolean; childPresent: boolean }> = [];
    const unregister = registerRuntimeAuthProfileStoreMutationListener((event) => {
      observed.push({
        availabilityOnly: event.availabilityOnly,
        childPresent: snapshot(agentDir) !== undefined,
      });
    });
    const blockedUntil = Date.now() + 60_000;
    try {
      await markAuthProfileBlockedUntil({
        store: child,
        profileId: "shared",
        blockedUntil,
        source: "codex_rate_limits",
        agentDir,
      });
      expect(readPersistedStore()?.usageStats?.shared?.blockedUntil).toBe(blockedUntil);
      expect(snapshot(agentDir)?.usageStats?.shared?.blockedUntil).toBe(blockedUntil);
      expect(snapshot(agentDir)?.profiles).toEqual(child.profiles);
      expect(observed.length).toBeGreaterThan(0);
      for (const event of observed) {
        expect(event).toEqual({ availabilityOnly: true, childPresent: true });
      }
    } finally {
      unregister();
    }
  });
});

it.each(["shared", "agent"] as const)(
  "publishes %s credentials before release and preserves authority for metadata and rollback",
  async (target) => {
    await withState(async (state) => {
      const agentDir = target === "agent" ? state.agentDir("child") : undefined;
      const replacement = credential("synthetic-after");
      save(makeStore({ selected: "synthetic-before" }), agentDir);
      const readCurrent = await prepareCredentialReader(state.env, agentDir);
      expect(readCurrent()).toEqual(credential("synthetic-before"));
      let mode: "credential" | "metadata" | "rollback" = "credential";
      let grants = 0;
      let receipts = 0;
      const settled: unknown[] = [];
      const unsubscribe = authProfileCredentialPublication.subscribeFacts((change) => {
        if (change.kind === "settled") {
          settled.push(readCurrent());
        }
      });
      probe.admission(operationAdmission, (request, grant, admit) => {
        admit(request, (beforeRelease) => {
          if (request.stage === "commit") {
            grants++;
            if (mode === "metadata") {
              expect(readCurrent()).toEqual(replacement);
            } else {
              expect(readCurrent).toThrow("Auth profile credential authority is unavailable");
            }
            if (mode === "rollback") {
              throw new Error("synthetic credential commit refusal");
            }
          }
          return grant(beforeRelease);
        });
      });
      const observe = operationAdmission.observeSqliteWorkerCommittedFacts;
      vi.spyOn(operationAdmission, "observeSqliteWorkerCommittedFacts").mockImplementation(
        (admission, publish) =>
          observe(admission, (receipt) => {
            if (isRecord(receipt.facts) && receipt.facts.authCredentials) {
              receipts++;
              expect(readCurrent).toThrow("Auth profile credential authority is unavailable");
            }
            publish(receipt);
          }),
      );
      try {
        await update({ profiles: { selected: "synthetic-after" } }, agentDir, target === "shared");
        expect({ receipts, settled }).toEqual({ receipts: 1, settled: [replacement] });
        expect(readCurrent()).toEqual(replacement);
        mode = "metadata";
        await update({ order: ["selected"] }, agentDir, target === "shared");
        expect({ receipts, count: settled.length }).toEqual({ receipts: 1, count: 1 });
        mode = "rollback";
        await expect(
          update({ profiles: { selected: "synthetic-refused" } }, agentDir, target === "shared"),
        ).rejects.toThrow("synthetic credential commit refusal");
        expect(grants).toBe(3);
        expect(settled).toEqual([replacement, replacement]);
        expect(readCurrent()).toEqual(replacement);
        expect(readPersistedStore(agentDir)?.profiles.selected).toEqual(replacement);
      } finally {
        unsubscribe();
      }
    });
  },
);

it.each([
  { change: "renewal", accountId: "shared-account", cooldown: false, oauthRenewal: "settled" },
  {
    change: "renewal with a cooldown",
    accountId: "shared-account",
    cooldown: true,
    oauthRenewal: "settled",
  },
  {
    change: "account switch",
    accountId: "other-account",
    cooldown: false,
    oauthRenewal: undefined,
  },
] as const)(
  "announces a shared $change without a new login for agents with their own",
  async ({ accountId, cooldown, oauthRenewal }) => {
    await withState(async (state) => {
      const profileId = "fixture:default";
      const oauth = (account: string, access: string) => ({
        version: 1,
        profiles: {
          [profileId]: {
            type: "oauth" as const,
            provider: "fixture",
            accountId: account,
            access,
            refresh: `${access}-refresh`,
            expires: Date.now() + 3_600_000,
          },
        },
      });
      const agentDir = state.agentDir("own-login");
      const own = oauth("own-account", "own");
      save(oauth("shared-account", "shared"));
      save(own, agentDir);
      setSnapshot(loadStore());
      setSnapshot(loadStore(agentDir), agentDir);
      const events: Array<{ agentDir?: string; oauthRenewal?: string; retires: boolean }> = [];
      const unregister = registerRuntimeAuthProfileStoreMutationListener((event) => {
        events.push({
          agentDir: event.agentDir,
          oauthRenewal: event.oauthRenewal,
          retires: !event.availabilityOnly && !event.oauthRenewal,
        });
      });
      try {
        await updateStore({
          sharedStoreWrite: true,
          saveOptions,
          updater(current) {
            current.profiles[profileId] = continueAuthProfileAuthorization(
              current.profiles[profileId],
              oauth(accountId, "renewed").profiles[profileId]!,
            );
            if (cooldown) {
              current.usageStats = { [profileId]: { cooldownUntil: Date.now() + 60_000 } };
            }
            return true;
          },
        });
      } finally {
        unregister();
      }
      expect(snapshot(agentDir)?.profiles).toEqual(own.profiles);
      expect(events.filter((event) => !event.agentDir)).toContainEqual({
        agentDir: undefined,
        oauthRenewal,
        retires: oauthRenewal === undefined,
      });
      expect(events.some((event) => event.retires)).toBe(oauthRenewal === undefined);
    });
  },
);

it.each([false, true])(
  "announces a shared renewal once, after agents with another own login are current (cooldown: %s)",
  async (cooldown) => {
    await withState(async (state) => {
      const oauth = (account: string, access: string) => ({
        type: "oauth" as const,
        provider: "fixture",
        accountId: account,
        access,
        refresh: `${access}-refresh`,
        expires: Date.now() + 3_600_000,
      });
      const agentDir = state.agentDir("mixed-login");
      const own = oauth("own-account", "own");
      const renewed = oauth("shared-account", "renewed");
      save({ version: 1, profiles: { "fixture:shared": oauth("shared-account", "shared") } });
      save({ version: 1, profiles: { "fixture:own": own } }, agentDir);
      setSnapshot(loadStore());
      setSnapshot(loadStore(agentDir), agentDir);
      const events: Array<{ agentDir?: string; oauthRenewal?: string; profiles: unknown }> = [];
      const unregister = registerRuntimeAuthProfileStoreMutationListener((event) => {
        if (!event.availabilityOnly) {
          events.push({
            agentDir: event.agentDir,
            oauthRenewal: event.oauthRenewal,
            profiles: snapshot(agentDir)?.profiles,
          });
        }
      });
      try {
        await updateStore({
          sharedStoreWrite: true,
          saveOptions,
          updater(current) {
            current.profiles["fixture:shared"] = continueAuthProfileAuthorization(
              current.profiles["fixture:shared"],
              renewed,
            );
            if (cooldown) {
              current.usageStats = { "fixture:shared": { cooldownUntil: Date.now() + 60_000 } };
            }
            return true;
          },
        });
      } finally {
        unregister();
      }
      expect(events).toEqual([
        {
          agentDir: undefined,
          oauthRenewal: "settled",
          profiles: { "fixture:shared": renewed, "fixture:own": own },
        },
      ]);
    });
  },
);

it("leaves a shared renewal to recovery when an agent's rows cannot be read", async () => {
  await withState(async (state) => {
    const oauth = (account: string, access: string) => ({
      type: "oauth" as const,
      provider: "fixture",
      accountId: account,
      access,
      refresh: `${access}-refresh`,
      expires: Date.now() + 3_600_000,
    });
    const agentDir = state.agentDir("mixed-login");
    const renewed = oauth("shared-account", "renewed");
    save({ version: 1, profiles: { "fixture:shared": oauth("shared-account", "shared") } });
    save({ version: 1, profiles: { "fixture:own": oauth("own-account", "own") } }, agentDir);
    setSnapshot(loadStore());
    setSnapshot(loadStore(agentDir), agentDir);
    vi.spyOn(sqliteRead, "prepareAgentAuthProfileRowsRead").mockRejectedValue(
      new Error("synthetic unreadable rows"),
    );
    const events: Array<{ oauthRenewal?: string }> = [];
    const unregister = registerRuntimeAuthProfileStoreMutationListener((event) => {
      if (!event.availabilityOnly) {
        events.push({ oauthRenewal: event.oauthRenewal });
      }
    });
    try {
      await updateStore({
        sharedStoreWrite: true,
        saveOptions,
        updater(current) {
          current.profiles["fixture:shared"] = continueAuthProfileAuthorization(
            current.profiles["fixture:shared"],
            renewed,
          );
          return true;
        },
      });
    } finally {
      unregister();
    }
    expect(events.length).toBeGreaterThan(0);
    expect(events.filter((event) => event.oauthRenewal)).toEqual([]);

    clearRuntimeAuthProfileStoreSnapshots();
    setSnapshot(loadStore(agentDir), agentDir);
    const agentOnly: unknown[] = [];
    const unregisterAgentOnly = registerRuntimeAuthProfileStoreMutationListener((event) => {
      agentOnly.push(event.oauthRenewal);
    });
    await updateStore({
      sharedStoreWrite: true,
      saveOptions,
      updater(current) {
        current.profiles["fixture:shared"] = continueAuthProfileAuthorization(
          current.profiles["fixture:shared"],
          oauth("shared-account", "renewed-for-agent"),
        );
        return true;
      },
    }).finally(unregisterAgentOnly);
    expect(agentOnly).toContain("settled");

    setSnapshot(loadStore());
    setSnapshot(loadStore(agentDir), agentDir);
    const renewals: unknown[] = [];
    const unregisterRenewals = registerRuntimeAuthProfileStoreMutationListener((event) => {
      renewals.push(event.oauthRenewal);
    });
    await expect(
      runAuthProfileStoreUpdate({
        envOnly: false,
        options: { sharedStoreWrite: true },
        update: ({ store }) => ({
          save: true,
          store: {
            ...store,
            profiles: {
              ...store.profiles,
              "fixture:shared": continueAuthProfileAuthorization(
                store.profiles["fixture:shared"],
                oauth("shared-account", "renewed-again"),
              ),
            },
          },
          externalProfiles: [],
          options: saveOptions,
        }),
        publish: createAuthProfileStoreUpdatePublisher(),
      }),
    )
      .rejects.toThrow("synthetic unreadable rows")
      .finally(unregisterRenewals);
    expect(renewals).toContain("settled");
    expect(readPersistedStore()?.profiles["fixture:shared"]).toMatchObject({
      access: "renewed-again",
    });
  });
});

it("announces an agent's own renewal once, after its runtime store is current", async () => {
  await withState(async (state) => {
    const profileId = "fixture:default";
    const oauth = (access: string) => ({
      type: "oauth" as const,
      provider: "fixture",
      accountId: "own-account",
      access,
      refresh: `${access}-refresh`,
      expires: Date.now() + 3_600_000,
    });
    const agentDir = state.agentDir("own-login");
    save({ version: 1, profiles: { [profileId]: oauth("own") } }, agentDir);
    setSnapshot(loadStore());
    setSnapshot(loadStore(agentDir), agentDir);
    const renewed = oauth("renewed");
    const events: Array<{ oauthRenewal?: string; current: boolean }> = [];
    const unregister = registerRuntimeAuthProfileStoreMutationListener((event) => {
      const current = snapshot(agentDir)?.profiles[profileId];
      events.push({
        oauthRenewal: event.oauthRenewal,
        current: current?.type === "oauth" && current.access === renewed.access,
      });
    });
    try {
      await updateStore({
        agentDir,
        saveOptions,
        updater(current) {
          current.profiles[profileId] = continueAuthProfileAuthorization(
            current.profiles[profileId],
            renewed,
          );
          return true;
        },
      });
    } finally {
      unregister();
    }
    expect(events).toEqual([{ oauthRenewal: "settled", current: true }]);
  });
});

it("keeps shared credentials denied after worker death without a native outcome", async () => {
  await withState(async (state) => {
    save(makeStore({ selected: "synthetic-before" }));
    const readCurrent = await prepareCredentialReader(state.env);
    let target: { worker: Worker } | undefined;
    let terminated: Promise<number> | undefined;
    // oxlint-disable-next-line typescript/unbound-method -- The intercepted worker remains the receiver.
    const post = Worker.prototype.postMessage;
    vi.spyOn(Worker.prototype, "postMessage").mockImplementation(function (
      this: Worker,
      request: SqliteWorkerRequest,
      transferList,
    ) {
      if (request.type === "execute") {
        const command: unknown = deserialize(request.input);
        if (isRecord(command) && command.type === "authProfiles.update") {
          target = { worker: this };
        }
      }
      return post.call(this, request, transferList);
    });
    probe.admission(operationAdmission, (request, grant, admit) => {
      admit(request, (beforeRelease) => {
        if (target && request.stage === "commit") {
          expect(readCurrent).toThrow("Auth profile credential authority is unavailable");
          terminated = target.worker.terminate();
          return false;
        }
        return grant(beforeRelease);
      });
    });
    try {
      const failure = await update(
        { profiles: { selected: "synthetic-uncertain" } },
        undefined,
        true,
      ).catch((error: unknown) => error);
      expect(terminated).toBeDefined();
      expect(hasSqliteWorkerOutcomeUnknown(failure)).toBe(true);
      expect(readCurrent).toThrow();
      const recaptured = await prepareCredentialReader(state.env);
      expect(recaptured).toThrow("Auth profile credential authority is unavailable");
    } finally {
      await terminated;
    }
  });
});

it("keeps env-only agent callbacks isolated when saving", async () => {
  await withState(async (state) => {
    const localDir = state.agentDir("child");
    const shared = makeStore({ shared: "synthetic-hidden-shared" });
    const local = makeStore({ local: "synthetic-hidden-local" });
    const empty = makeStore({});
    const explicit = makeStore({ added: "synthetic-explicit" });
    save(shared);
    save(local, localDir);
    const updater = vi.fn<Parameters<typeof updateStore>[0]["updater"]>(
      (store, _owner, inherited) => {
        expect(store).toEqual(empty);
        expect(inherited).toBeNull();
        Object.assign(store.profiles, explicit.profiles);
        return true;
      },
    );

    const result = await withEnvOnlyAuthProfileStore(() =>
      updateStore({ agentDir: localDir, saveOptions, updater }),
    );
    expect(updater).toHaveBeenCalledOnce();
    expect(result).toEqual(explicit);
    expect(readPersistedStore()).toEqual(shared);
    expect(readPersistedStore(localDir)).toEqual(explicit);
  });
});

it("rejects a native auth owner before initializing its state directory", async () => {
  await withState(async (state) => {
    const refusedRoot = path.join(state.stateDir, "refused");
    expect(() =>
      runAuthProfileWriteTransaction(undefined, () => undefined, {
        stateDir: refusedRoot,
        sharedStoreWrite: true,
        assertEnvironment(env) {
          expect(env.OPENCLAW_STATE_DIR).toBe(refusedRoot);
          throw new Error("synthetic native owner revoked");
        },
      }),
    ).toThrow("synthetic native owner revoked");
    expect(existsSync(refusedRoot)).toBe(false);
  });
});

it.for(["local", "legacy-shared"] as const)(
  "retains the %s physical store before waiting for auth FIFO preparation",
  async (kind) => {
    await withState(async (state) => {
      const agentDir = state.agentDir(kind === "local" ? "child" : "main");
      noteCommittedSharedAuthStoreOwnership({ location: "legacy-main" }, state.env);
      runAuthProfileWriteTransaction(
        agentDir,
        (database) => {
          writePersistedAuthProfileStoreRaw(
            makeStore({ selected: "synthetic-before" }),
            agentDir,
            database,
          );
        },
        { env: state.env },
      );
      await closeOpenClawAgentDatabasesAsync();
      const databasePath = resolveAuthProfileDatabasePath(agentDir);
      const reservation = reserveAuthProfileUsagePreparation([
        resolveOpenClawStateSqlitePath(state.env),
      ]);
      const captured = createTestCheckpoint();
      const capture = executions.captureOpenClawAgentDatabaseExecutionAsync;
      vi.spyOn(executions, "captureOpenClawAgentDatabaseExecutionAsync").mockImplementation(
        async (...args) => {
          const execution = await capture(...args);
          captured.resolve();
          return execution;
        },
      );
      const updater = vi.fn(() => false);
      const updating = updateStore({
        agentDir: kind === "local" ? agentDir : undefined,
        saveOptions,
        updater,
      });
      void updating.catch(() => {});
      try {
        await captured.waitBefore(updating, "Auth update settled before physical capture");
        const original = `${databasePath}.original`;
        renameSync(databasePath, original);
        copyFileSync(original, databasePath);
        reservation.release();
        await expect(updating).rejects.toThrow(/identity|physical|observed target/i);
        expect(updater).not.toHaveBeenCalled();
      } finally {
        reservation.release();
        await Promise.allSettled([updating]);
      }
    });
  },
);

it.each(["stale", "newer-write", "rebound-owner"])(
  "invalidates an unacknowledged commit after release with a %s view",
  async (scenario) => {
    await withState(async (state) => {
      const agentDir = state.agentDir("child");
      seedSnapshot(makeStore({ selected: "synthetic-before" }), agentDir);
      const capture = executions.captureOpenClawAgentDatabaseExecutionAsync;
      let execution: Awaited<ReturnType<typeof capture>> | undefined;
      vi.spyOn(executions, "captureOpenClawAgentDatabaseExecutionAsync").mockImplementation(
        async (...args) => {
          execution = await capture(...args);
          return execution;
        },
      );
      const publish = workerPublications.executeOpenClawAgentWorkerPublication;
      vi.spyOn(workerPublications, "executeOpenClawAgentWorkerPublication").mockImplementation(
        async (...args) => {
          await publish(...args);
          if (scenario === "newer-write") {
            save(makeStore({ selected: "synthetic-newer" }), agentDir);
          }
          if (scenario === "rebound-owner") {
            withEnv({ OPENCLAW_STATE_DIR: path.join(state.stateDir, "rebound") }, () => {
              noteCommittedSharedAuthStoreOwnership({ location: "legacy-main" });
              setSnapshot(makeStore({ selected: "synthetic-rebound" }), agentDir);
            });
          }
          if (!execution) {
            throw new Error("Missing real auth execution");
          }
          void execution.release().catch(() => {});
          throw new SqliteWorkerError("Synthetic lost commit acknowledgment", "outcome-unknown");
        },
      );
      await expect(
        update({ profiles: { selected: "synthetic-committed" } }, agentDir),
      ).rejects.toThrow();
      expect(readPersistedStore(agentDir)?.profiles.selected).toEqual(
        credential(scenario === "newer-write" ? "synthetic-newer" : "synthetic-committed"),
      );
      if (scenario === "newer-write") {
        expect(loadStore(agentDir, { syncExternalCli: false }).profiles.selected).toEqual(
          credential("synthetic-newer"),
        );
      } else if (scenario === "rebound-owner") {
        expect(snapshot(agentDir)?.profiles.selected).toEqual(credential("synthetic-rebound"));
      } else {
        expect(snapshot(agentDir)).toBeUndefined();
      }
    });
  },
);

it.each([
  { target: "shared", changed: "selected", outcome: "commit" },
  { target: "shared", changed: "other", outcome: "commit" },
  { target: "agent", changed: "selected", outcome: "commit" },
  { target: "shared", changed: "selected", outcome: "rollback" },
  { target: "shared", changed: "other", outcome: "interrupted" },
])(
  "reconciles an overtaking $target native save of $changed ($outcome)",
  async ({ target, changed, outcome }) => {
    await withState(async (state) => {
      const agentDir = target === "agent" ? state.agentDir("child") : undefined;
      const initial = makeStore({ selected: "synthetic-before", other: "synthetic-other" });
      seedSnapshot(initial, agentDir);
      const derivedDir = state.agentDir("derived");
      if (target === "shared") {
        seedSnapshot(makeStore({}), derivedDir, initial);
      }
      let unregister = () => {};
      const publish = publication.publishAuthProfileStoreUpdate;
      vi.spyOn(publication, "publishAuthProfileStoreUpdate").mockImplementation(async (...args) => {
        const newer = readPersistedStore(agentDir)!;
        newer.profiles[changed] = credential("synthetic-native");
        if (outcome === "rollback") {
          expect(() =>
            runAuthProfileWriteTransaction(agentDir, () => {
              save(newer, agentDir);
              throw new Error("synthetic rollback");
            }),
          ).toThrow("synthetic rollback");
        } else {
          save(newer, agentDir);
        }
        if (outcome === "interrupted") {
          unregister = registerRuntimeAuthProfileStoreMutationListener(() => {
            throw new Error("synthetic invalidation observer failure");
          });
          throw new Error("synthetic publication interruption");
        }
        return publish(...args);
      });
      try {
        await update(
          { profiles: { selected: "synthetic-worker" } },
          agentDir,
          outcome === "interrupted",
        );
      } finally {
        unregister();
      }
      const expected: AuthProfileStore["profiles"] = {
        ...initial.profiles,
        selected: credential("synthetic-worker"),
      };
      if (outcome !== "rollback") {
        expected[changed] = credential("synthetic-native");
      }
      expect(readPersistedStore(agentDir)?.profiles).toEqual(expected);
      if (outcome === "interrupted") {
        expect(loadStore(derivedDir, { syncExternalCli: false }).profiles).toEqual(expected);
      } else {
        expect(snapshot(agentDir)?.profiles).toEqual(expected);
        if (target === "shared") {
          expect(snapshot(derivedDir)?.profiles).toEqual(expected);
        }
      }
    });
  },
);

it("does not retain inherited order when a native rotation overtakes state publication", async () => {
  await withState(async (state) => {
    const shared = makeStore(
      { selected: "synthetic-shared", other: "synthetic-other", third: "synthetic-third" },
      { order: { fixture: ["selected", "other", "third"] } },
    );
    const local = makeStore({ selected: "synthetic-local" });
    const agentDir = state.agentDir("child");
    seedInherited(shared, local, agentDir);
    const prepare = sqliteRead.prepareAgentAuthProfileRowsRead;
    let rotated = false;
    vi.spyOn(sqliteRead, "prepareAgentAuthProfileRowsRead").mockImplementation(async (options) => {
      const reader = await prepare(options);
      return {
        ...reader,
        async read() {
          const rows = await reader.read();
          if (!rotated) {
            rotated = true;
            const newer = readPersistedStore()!;
            newer.profiles.selected = credential("synthetic-rotated");
            save(newer);
          }
          return rows;
        },
      };
    });
    await update({ order: ["selected", "third", "other"] }, undefined, true);
    expect(rotated).toBe(true);
    const published = loadStore(agentDir, { syncExternalCli: false });
    expect(published.order).toEqual({ fixture: ["selected", "third", "other"] });
    expect(published.profiles.selected).toEqual(local.profiles.selected);
  });
});

it("keeps a shared rotation that commits while a local save awaits publication", async () => {
  await withState(async (state) => {
    const shared = makeStore({ shared: "synthetic-shared-before" });
    const local = makeStore({ local: "synthetic-local-before" });
    const agentDir = state.agentDir("child");
    seedInherited(shared, local, agentDir);
    const publish = publication.publishAuthProfileStoreUpdate;
    let rotated = false;
    vi.spyOn(publication, "publishAuthProfileStoreUpdate").mockImplementation(
      async (owner, committed, assertCurrent, nativeCommits, committedIsCurrent) => {
        if (!rotated && owner.databasePath !== owner.sharedDatabasePath) {
          rotated = true;
          await update({ profiles: { shared: "synthetic-shared-after" } }, undefined, true);
        }
        return publish(owner, committed, assertCurrent, nativeCommits, committedIsCurrent);
      },
    );
    await update({ profiles: { local: "synthetic-local-after" } }, agentDir);
    expect(rotated).toBe(true);
    expect(snapshot(agentDir)?.profiles).toEqual({
      local: credential("synthetic-local-after"),
      shared: credential("synthetic-shared-after"),
    });
    expect(readPersistedStore(agentDir)?.profiles).toEqual({
      local: credential("synthetic-local-after"),
    });
  });
});

it.each(["before-callback", "in-callback", "commit"] as const)(
  "refuses personal-account update authority revoked at %s",
  async (phase) => {
    await withState(async () => {
      const original = {
        type: "token" as const,
        provider: "anthropic",
        token: "synthetic-personal-before",
      };
      const { authProfileId } = connectUserModelAccount({
        ownerProfileId: ensureGatewayOwnerProfile("Synthetic owner").id,
        credential: original,
        assertCurrent() {},
      });
      let revoked = phase === "before-callback";
      if (phase === "commit") {
        const createAdmission = sqliteWorkerStore.createSqliteWorkerWriteAdmission;
        vi.spyOn(sqliteWorkerStore, "createSqliteWorkerWriteAdmission").mockImplementation(
          (assertCurrent, nativeLocations, attachment) =>
            createAdmission(
              (request) => {
                if (request.stage === "commit") {
                  revoked = true;
                }
                assertCurrent(request);
              },
              nativeLocations,
              attachment,
            ),
        );
      }
      const updater = vi.fn((store: AuthProfileStore) => {
        store.profiles[authProfileId] = { ...original, token: "synthetic-personal-after" };
        revoked = phase === "in-callback";
        return true;
      });
      await expect(
        updateStore({
          profileId: authProfileId,
          updater,
          assertCurrent() {
            if (revoked) {
              throw new Error("synthetic personal authority revoked");
            }
          },
        }),
      ).rejects.toThrow("synthetic personal authority revoked");
      expect(updater).toHaveBeenCalledTimes(phase === "before-callback" ? 0 : 1);
      expect(readUserModelAuthProfile(authProfileId)?.credential).toEqual(original);
    });
  },
);
