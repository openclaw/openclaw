import { createHash } from "node:crypto";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../config/runtime-snapshot.js";
import {
  loadExactSessionEntryReadOnly,
  replaceSessionEntry,
} from "../config/sessions/session-accessor.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import {
  createPluginStateKeyedStore,
  getPluginStateCapacity,
  pluginStateDoctorEntriesInKeyRange,
  resetPluginStateStoreForTests,
} from "../plugin-state/plugin-state-store.js";
import { seedPluginStateEntriesForTests } from "../plugin-state/plugin-state-store.test-helpers.js";
import type { PluginDoctorStateMigration } from "../plugins/doctor-contract-module.js";
import type * as DoctorContractRegistry from "../plugins/doctor-contract-registry.js";
import { useSessionStoreTempDirs } from "../test-utils/session-state-cleanup.js";

const note = vi.hoisted(() => vi.fn());

vi.mock("../../packages/terminal-core/src/note.js", () => ({ note }));

vi.mock("../plugins/doctor-contract-registry.js", async (importOriginal) => {
  const actual = await importOriginal<typeof DoctorContractRegistry>();
  const { loadBundledPluginFacade } =
    await import("../test-utils/bundled-plugin-public-surface.js");
  const { stateMigrations } = await loadBundledPluginFacade<{
    stateMigrations: PluginDoctorStateMigration[];
  }>({ pluginId: "codex", artifactBasename: "doctor-contract-api.js" });
  return {
    ...actual,
    readPluginDoctorContracts: async (
      params: Parameters<typeof actual.readPluginDoctorContracts>[0],
    ) =>
      params.surface === "stateMigrations"
        ? stateMigrations.map((migration) => ({ pluginId: "codex", migration }))
        : actual.readPluginDoctorContracts(params),
  };
});

import { noteSessionTranscriptHealth } from "./doctor-session-transcripts.js";

const BINDING_NAMESPACE = "app-server-thread-bindings";
const MANAGED_THREAD_NAMESPACE = "app-server-managed-threads";
const SESSION_BINDING_COUNT = 47_794;
const ADVISORY_MANAGED_THREAD_COUNT = 2_206;
const INCIDENT_ROW_COUNT = 50_000;

const sessionDirs = useSessionStoreTempDirs(
  (cleanup) =>
    afterAll(async () => {
      await cleanup();
      clearRuntimeConfigSnapshot();
    }),
  "openclaw-codex-doctor-incident-",
);

const stableKey = (sessionKey: string, agentId = "main") =>
  `session-key:${agentId}:${createHash("sha256").update(sessionKey).digest("base64url")}`;

afterEach(() => {
  resetPluginStateStoreForTests({ closeDatabase: false });
  vi.unstubAllEnvs();
  note.mockClear();
});

describe("doctor incident-scale Codex binding repair", () => {
  it("repairs a full store of mixed stable bindings without losing current or uncertain ownership", async () => {
    const incidentStateDir = sessionDirs.make();
    vi.stubEnv("OPENCLAW_STATE_DIR", incidentStateDir);
    const env = process.env;
    const config: OpenClawConfig = {
      agents: { entries: { main: {} } },
      plugins: { entries: { codex: { enabled: true } } },
    };
    setRuntimeConfigSnapshot(config);

    const rows: Parameters<typeof seedPluginStateEntriesForTests>[0] = [];
    const retain = (key: string, sessionId: string, extra: Record<string, unknown> = {}) => {
      rows.push({
        pluginId: "codex",
        namespace: BINDING_NAMESPACE,
        key,
        value: {
          version: 1,
          state: "active",
          sessionId,
          binding: { threadId: `thread-${sessionId}`, cwd: "/workspace" },
          ...extra,
        },
      });
    };
    const currentOwners = (
      [
        ["main", "shared-live"],
        ["other", "shared-live"],
        ["current-a", "live-a"],
        ["current-b", "live-b"],
      ] as const
    ).map(([name, sessionId]) => ({ sessionKey: `agent:main:${name}`, sessionId }));
    const readCurrentOwners = () =>
      currentOwners.map(({ sessionKey }) => ({
        sessionKey,
        sessionId: loadExactSessionEntryReadOnly({ agentId: "main", env, sessionKey })?.entry
          .sessionId,
      }));
    const updatedAt = Date.now();
    for (const { sessionKey, sessionId } of currentOwners) {
      await replaceSessionEntry({ agentId: "main", env, sessionKey }, { sessionId, updatedAt });
      retain(stableKey(sessionKey), sessionId);
    }
    expect(readCurrentOwners()).toEqual(currentOwners);
    retain(stableKey("agent:main:ambiguous-old-key"), "shared-live");
    retain("session:main:live-a", "live-a");
    retain(stableKey("agent:missing:unknown", "missing"), "missing-owner");
    retain("session:main:leased", "leased", {
      lease: { token: "live-lease", expiresAt: Date.now() + 600_000 },
    });
    retain("session:main:supervised", "supervised", {
      binding: {
        threadId: "native-source",
        cwd: "/workspace",
        connectionScope: "supervision",
        supervisionSourceThreadId: "native-source",
      },
    });
    retain("session:main:pending", "pending", {
      binding: {
        threadId: "pending-source",
        cwd: "/workspace",
        pendingSupervisionBranch: { sourceThreadId: "pending-source" },
      },
    });
    retain("conversation:external-owner", "external-owner");
    retain("session:main:malformed", "malformed", { state: "unknown" });
    const retainedBindings = rows.slice();
    const orphanCount = SESSION_BINDING_COUNT - retainedBindings.length;
    for (let index = 0; index < orphanCount; index += 1) {
      const sessionId = index === 0 ? "live-b" : `incident-session-${index}`;
      rows.push({
        pluginId: "codex",
        namespace: BINDING_NAMESPACE,
        key:
          index > 0 && index < 73
            ? `session:main:${sessionId}`
            : stableKey(`agent:main:run:${index}`),
        value:
          index % 2 === 0
            ? {
                version: 1,
                state: "active",
                sessionId,
                binding: { threadId: `incident-thread-${index}`, cwd: "/workspace" },
              }
            : { version: 1, state: "cleared", sessionId, retired: true },
      });
    }
    for (let index = 0; index < ADVISORY_MANAGED_THREAD_COUNT; index += 1) {
      rows.push({
        pluginId: "codex",
        namespace: MANAGED_THREAD_NAMESPACE,
        key: `sha256:${index.toString(16).padStart(64, "0")}`,
        value: {
          version: 1,
          kind: "managed-thread",
          sourceHomeId: "incident-source-home",
          threadId: `managed-thread-${index}`,
        },
      });
    }
    seedPluginStateEntriesForTests(rows);

    expect(getPluginStateCapacity("codex", env).liveEntries).toBe(INCIDENT_ROW_COUNT);

    const runActualDoctorRepair = () =>
      noteSessionTranscriptHealth({
        cfg: config,
        env,
        shouldRepair: true,
      });

    await noteSessionTranscriptHealth({
      cfg: config,
      env,
      shouldRepair: false,
    });
    expect(note.mock.calls.flat().join("\n")).toContain("orphaned session ownership");
    expect(getPluginStateCapacity("codex", env).liveEntries).toBe(INCIDENT_ROW_COUNT);
    note.mockClear();

    await runActualDoctorRepair();

    expect(readCurrentOwners()).toEqual(currentOwners);
    const bindingRows = ["session-key:", "session:", "conversation:"].flatMap((prefix) =>
      pluginStateDoctorEntriesInKeyRange({
        pluginId: "codex",
        namespace: BINDING_NAMESPACE,
        prefix,
        limit: 512,
        env,
      }),
    );
    expect(
      bindingRows
        .map((row) => ({ key: row.key, value: row.value }))
        .toSorted((a, b) => a.key.localeCompare(b.key)),
    ).toEqual(
      retainedBindings
        .map((row) => ({ key: row.key, value: row.value }))
        .toSorted((a, b) => a.key.localeCompare(b.key)),
    );
    expect(getPluginStateCapacity("codex", env).liveEntries).toBe(
      ADVISORY_MANAGED_THREAD_COUNT + retainedBindings.length,
    );
    expect(note).toHaveBeenCalledWith(
      expect.stringContaining(`Removed ${orphanCount} orphaned Codex`),
      expect.any(String),
    );

    const managedThreads = createPluginStateKeyedStore<{ threadId: string }>("codex", {
      namespace: MANAGED_THREAD_NAMESPACE,
      maxEntries: 20_000,
      overflowPolicy: "evict-oldest",
      env,
    });
    const preservedRows = await managedThreads.entries();
    expect(preservedRows).toHaveLength(ADVISORY_MANAGED_THREAD_COUNT);
    expect(new Set(preservedRows.map((entry) => entry.value.threadId)).size).toBe(
      ADVISORY_MANAGED_THREAD_COUNT,
    );

    const bindings = createPluginStateKeyedStore<{ recovered: boolean }>("codex", {
      namespace: BINDING_NAMESPACE,
      maxEntries: INCIDENT_ROW_COUNT,
      overflowPolicy: "reject-new",
      env,
    });
    await bindings.register("conversation:recovered-headroom", { recovered: true });
    expect(await bindings.lookup("conversation:recovered-headroom")).toEqual({
      recovered: true,
    });
    await bindings.delete("conversation:recovered-headroom");

    note.mockClear();
    await runActualDoctorRepair();

    expect(getPluginStateCapacity("codex", env).liveEntries).toBe(
      ADVISORY_MANAGED_THREAD_COUNT + retainedBindings.length,
    );
    expect(await managedThreads.entries()).toHaveLength(ADVISORY_MANAGED_THREAD_COUNT);
    expect(note.mock.calls.flat().join("\n")).not.toContain("orphaned Codex");
  }, 120_000);

  it("moves only a uniquely owned link to a recovered session key", async () => {
    vi.stubEnv("OPENCLAW_STATE_DIR", sessionDirs.make());
    const env = process.env;
    const config: OpenClawConfig = {
      agents: { entries: { main: {} } },
      plugins: { entries: { codex: { enabled: true } } },
    };
    setRuntimeConfigSnapshot(config);
    const recoveredKey = (sessionId: string) => `agent:main:recovered:${sessionId}`;
    const link = (key: string, sessionId: string, extra: Record<string, unknown> = {}) => ({
      pluginId: "codex",
      namespace: BINDING_NAMESPACE,
      key,
      value: {
        version: 1,
        state: "active",
        sessionId,
        binding: { threadId: `thread-${key}`, cwd: "/workspace" },
        ...extra,
      },
    });
    for (const sessionId of ["unique", "distant", "leased-peer", "occupied"]) {
      await replaceSessionEntry(
        { agentId: "main", env, sessionKey: recoveredKey(sessionId) },
        { sessionId, updatedAt: Date.now() },
      );
    }
    const unique = link(stableKey("agent:main:old-unique"), "unique");
    const preserved = [
      link(`session-key:main:${"-".repeat(43)}`, "distant"),
      link(`session-key:main:${"z".repeat(43)}`, "distant"),
      link(stableKey("agent:main:old-leased"), "leased-peer"),
      link("session:main:leased-peer", "leased-peer", {
        lease: { token: "live-lease", expiresAt: Date.now() + 600_000 },
      }),
      link(stableKey("agent:main:old-occupied"), "occupied"),
      link(stableKey(recoveredKey("occupied")), "occupied"),
      ...Array.from({ length: 1_100 }, (_, index) =>
        link(`session-key:main:M${String(index).padStart(42, "0")}`, `filler-${index}`, {
          state: "unrecognized",
        }),
      ),
    ];
    seedPluginStateEntriesForTests([
      unique,
      link(stableKey("agent:main:old-deleted"), "deleted"),
      ...preserved,
    ]);
    const readBindings = () => {
      const rows = [];
      for (const prefix of ["session-key:", "session:"]) {
        let after: string | undefined;
        do {
          const page = pluginStateDoctorEntriesInKeyRange({
            pluginId: "codex",
            namespace: BINDING_NAMESPACE,
            prefix,
            after,
            limit: 512,
            env,
          });
          rows.push(...page);
          after = page.length === 512 ? page.at(-1)?.key : undefined;
        } while (after);
      }
      return new Map(rows.map((row) => [row.key, row.value]));
    };
    const expected = new Map(
      [...preserved, { ...unique, key: stableKey(recoveredKey("unique")) }].map((row) => [
        row.key,
        row.value,
      ]),
    );

    await noteSessionTranscriptHealth({ cfg: config, env, shouldRepair: true });

    expect(readBindings()).toEqual(expected);
    expect(note.mock.calls.flat().join("\n")).toContain("Restored 1 Codex app-server thread link");

    note.mockClear();
    await noteSessionTranscriptHealth({ cfg: config, env, shouldRepair: true });

    expect(readBindings()).toEqual(expected);
    expect(note.mock.calls.flat().join("\n")).not.toContain("Codex app-server");
  });

  it("moves a recovered link when the binding namespace is full", async () => {
    vi.stubEnv("OPENCLAW_STATE_DIR", sessionDirs.make());
    const env = process.env;
    const config: OpenClawConfig = {
      agents: { entries: { main: {} } },
      plugins: { entries: { codex: { enabled: true } } },
    };
    setRuntimeConfigSnapshot(config);
    const sessionKey = "agent:main:recovered:unique";
    await replaceSessionEntry(
      { agentId: "main", env, sessionKey },
      { sessionId: "unique", updatedAt: Date.now() },
    );
    const link = (key: string, state: string) => ({
      pluginId: "codex",
      namespace: BINDING_NAMESPACE,
      key,
      value: {
        version: 1,
        state,
        sessionId: "unique",
        binding: { threadId: "thread-original", cwd: "/workspace" },
      },
    });
    const oldKey = stableKey("agent:main:old-unique");
    seedPluginStateEntriesForTests([
      link(oldKey, "active"),
      ...Array.from({ length: 49_999 }, (_, index) =>
        link(`session-key:main:M${String(index).padStart(42, "0")}`, "unrecognized"),
      ),
    ]);
    const read = (key: string) =>
      pluginStateDoctorEntriesInKeyRange({
        pluginId: "codex",
        namespace: BINDING_NAMESPACE,
        prefix: key,
        limit: 1,
        env,
      });

    await noteSessionTranscriptHealth({ cfg: config, env, shouldRepair: true });

    expect(read(oldKey)).toEqual([]);
    expect(read(stableKey(sessionKey))).toHaveLength(1);
    expect(note.mock.calls.flat().join("\n")).toContain("Restored 1 Codex app-server thread link");
  }, 120_000);
});
