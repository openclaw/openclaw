import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../../../../src/config/runtime-snapshot.js";
import { replaceSessionEntry } from "../../../../src/config/sessions/session-accessor.js";
import type { OpenClawConfig } from "../../../../src/config/types.openclaw.js";
import { createPluginDoctorStateMigrationContext } from "../../../../src/infra/state-migrations.plugin-doctor-context.js";
import { resetPluginStateStoreForTests } from "../../../../src/plugin-state/plugin-state-store.js";
import type { PluginDoctorStateMigration } from "../../../../src/plugins/doctor-contract-module.js";
import { withOpenClawTestState } from "../../../../src/test-utils/openclaw-test-state.js";
import {
  CODEX_APP_SERVER_BINDING_MAX_ENTRIES,
  CODEX_APP_SERVER_BINDING_NAMESPACE,
} from "../app-server/session-binding-meta.js";
import { bindingStoreKey } from "../app-server/session-binding-record.js";
import { codexOrphanedSessionBindingMigration } from "./session-binding-orphans.js";

const bindingKey = (sessionId: string, sessionKey: string, agentId = "main") =>
  bindingStoreKey({ kind: "session", agentId, sessionId, sessionKey });

const activeBinding = (sessionId: string, threadId = `thread-${sessionId}`) => ({
  version: 1,
  state: "active",
  sessionId,
  binding: { threadId, cwd: "/workspace" },
});

const config: OpenClawConfig = { agents: { entries: { main: {} } } };

afterEach(() => {
  clearRuntimeConfigSnapshot();
  resetPluginStateStoreForTests({ closeDatabase: false });
  vi.restoreAllMocks();
});

function prepareRuntimeConfig() {
  setRuntimeConfigSnapshot(config);
}

describe("codex orphaned session binding migration", () => {
  it("moves a stable binding from a stale key to the recovered session key", async () => {
    await withOpenClawTestState(
      { label: "codex-orphan-recovered", applyEnv: false },
      async (state) => {
        const { env, stateDir } = state;
        prepareRuntimeConfig();
        const sessionId = "recovered-session";
        const recoveredKey = `agent:main:recovered:${sessionId}`;
        const legacyKey = "agent:main:old";
        await replaceSessionEntry(
          { agentId: "main", env, sessionKey: recoveredKey },
          { sessionId, updatedAt: Date.now() },
        );

        const authority = { assertCurrent() {}, assertOwnedInTransaction() {} };
        prepareRuntimeConfig();
        const context = createPluginDoctorStateMigrationContext({
          pluginId: "codex",
          config,
          env,
          repairAuthority: authority,
        });
        const store = context.openPluginStateKeyedStore({
          namespace: CODEX_APP_SERVER_BINDING_NAMESPACE,
          maxEntries: CODEX_APP_SERVER_BINDING_MAX_ENTRIES,
          overflowPolicy: "reject-new",
        });
        await store.register(bindingKey(sessionId, legacyKey), activeBinding(sessionId));

        const params = {
          config,
          env,
          stateDir,
          oauthDir: path.join(stateDir, "credentials"),
          context,
        };
        const migration: PluginDoctorStateMigration = codexOrphanedSessionBindingMigration;
        const preview = await migration.detectLegacyState(params);
        expect(preview?.preview.join("\n")).toContain("recovered");

        const result = await migration.migrateLegacyState(params);
        expect(result.warnings).toEqual([]);
        expect(result.changes).toEqual([
          "Restored 1 Codex app-server session binding(s) under recovered session keys",
        ]);

        expect(await store.lookup(bindingKey(sessionId, legacyKey))).toBeUndefined();
        expect(await store.lookup(bindingKey(sessionId, recoveredKey))).toEqual(
          activeBinding(sessionId),
        );
        expect(await migration.detectLegacyState(params)).toBeNull();
      },
    );
  });

  it("still removes bindings for deleted sessions and preserves ambiguous ownership", async () => {
    await withOpenClawTestState(
      { label: "codex-orphan-deleted", applyEnv: false },
      async (state) => {
        const { env, stateDir } = state;
        prepareRuntimeConfig();
        const authority = { assertCurrent() {}, assertOwnedInTransaction() {} };
        const context = createPluginDoctorStateMigrationContext({
          pluginId: "codex",
          config,
          env,
          repairAuthority: authority,
        });
        const store = context.openPluginStateKeyedStore({
          namespace: CODEX_APP_SERVER_BINDING_NAMESPACE,
          maxEntries: CODEX_APP_SERVER_BINDING_MAX_ENTRIES,
          overflowPolicy: "reject-new",
        });
        await replaceSessionEntry(
          { agentId: "main", env, sessionKey: "agent:main:live-a" },
          { sessionId: "shared-live", updatedAt: 1 },
        );
        await replaceSessionEntry(
          { agentId: "main", env, sessionKey: "agent:main:live-b" },
          { sessionId: "shared-live", updatedAt: 2 },
        );
        await store.register(
          bindingKey("shared-live", "agent:main:ambiguous"),
          activeBinding("shared-live"),
        );
        await store.register(bindingKey("gone", "agent:main:gone"), activeBinding("gone"));

        const result = await codexOrphanedSessionBindingMigration.migrateLegacyState({
          config,
          env,
          stateDir,
          oauthDir: path.join(stateDir, "credentials"),
          context,
        });
        expect(result.changes).toEqual(["Removed 1 orphaned Codex app-server session binding(s)"]);
        expect(await store.lookup(bindingKey("shared-live", "agent:main:ambiguous"))).toEqual(
          activeBinding("shared-live"),
        );
        expect(await store.lookup(bindingKey("gone", "agent:main:gone"))).toBeUndefined();
      },
    );
  });
});
