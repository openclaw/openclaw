import path from "node:path";
import { StatementSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { stripAnsi } from "../../packages/terminal-core/src/ansi.js";
import { observeSqliteReadSql } from "../../test/helpers/sqlite-statement-execution-counter.js";
import type { ModelCatalogSnapshot } from "../agents/model-catalog.types.js";
import { loadPreparedModelCatalogSnapshot } from "../agents/prepared-model-catalog.js";
import { ExpectedCliError } from "../cli/expected-cli-error.js";
import { getRuntimeConfigCapture } from "../config/runtime-config-capture-state.js";
import { assignSessionOwner, patchSessionEntryCore } from "../config/sessions/session-accessor.js";
import { recordSessionParticipant } from "../config/sessions/session-accessor.sqlite-participants.native.js";
import { SESSION_TOTAL_TOKENS_VERSION, type SessionEntry } from "../config/sessions/types.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { AsyncWorkScope } from "../shared/async-work-scope.js";
import { normalizeSessionDeliveryState } from "../utils/delivery-context.shared.js";
import {
  cleanupStore,
  makeRuntime,
  resetMockSessionsConfig,
  runSessionsJson,
  setMockSessionsConfig,
  writeStore as seedStore,
} from "./sessions.test-helpers.js";

const gatewayOwner = { pid: 123, port: 19461, createdAt: "fixture" };

const catalogState = vi.hoisted(() => ({
  catalog: { entries: [], routeVariants: [] } as ModelCatalogSnapshot,
  callGateway: vi.fn<typeof import("../gateway/call.js").callGateway>(),
  readActiveGatewayLockIdentity:
    vi.fn<typeof import("../infra/gateway-lock.js").readActiveGatewayLockIdentity>(),
}));
// mock-isolation: Supply catalog I/O without provider discovery or prepared-runtime startup.
vi.mock("../agents/prepared-model-catalog.js", () => ({
  loadPreparedModelCatalogSnapshot: vi.fn(async () => catalogState.catalog),
}));
vi.mock("../gateway/call.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../gateway/call.js")>()),
  callGateway: catalogState.callGateway,
  isImplicitLocalGatewayTarget: vi.fn(async () => true),
}));
vi.mock("../infra/gateway-lock.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../infra/gateway-lock.js")>()),
  readActiveGatewayLockIdentity: catalogState.readActiveGatewayLockIdentity,
}));
beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2025-12-06T00:00:00Z"));
  catalogState.catalog = { entries: [], routeVariants: [] };
  catalogState.callGateway.mockReset();
  catalogState.readActiveGatewayLockIdentity.mockReset().mockResolvedValue(undefined);
});
afterEach(() => {
  resetMockSessionsConfig();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

import { sessionsCommand } from "./sessions.js";

async function writeStore(...args: Parameters<typeof seedStore>) {
  const store = await seedStore(...args);
  onTestFinished(() => cleanupStore(store));
  return store;
}

function makeSession(sessionId: string, fields: Partial<SessionEntry> = {}): SessionEntry {
  return { sessionId, updatedAt: Date.now() - 60_000, ...fields };
}

function writeSession(sessionId: string, fields: Partial<SessionEntry>, key = "agent:main:main") {
  return writeStore({ [key]: makeSession(sessionId, fields) });
}

function readSessionsJson(store: string, options?: Parameters<typeof runSessionsJson>[2]) {
  return runSessionsJson<SessionsJsonPayload>(sessionsCommand, store, options);
}

async function readSessionsText(store: string) {
  const { runtime, logs } = makeRuntime();
  await sessionsCommand({ store }, runtime);
  return logs;
}

function configureModels(
  primary: string,
  models: NonNullable<NonNullable<OpenClawConfig["agents"]>["defaults"]>["models"],
  providers?: Record<
    string,
    { models: Array<{ id: string; contextTokens?: number; contextWindow?: number }> }
  >,
  store?: string,
) {
  setMockSessionsConfig(() => ({
    agents: { defaults: { model: { primary }, models } },
    ...(providers ? { models: { providers } } : {}),
    ...(store ? { session: { store } } : {}),
  }));
}

function singleSessionTableCells(logs: string[]): string[] {
  const lines = stripAnsi(logs.join("\n"))
    .split("\n")
    .filter((line) => /^[│|]/u.test(line))
    .map((line) =>
      line
        .split(/[│|]/u)
        .slice(1, -1)
        .map((cell) => cell.trim()),
    );
  const [header = [], ...rows] = lines;
  expect(rows.length).toBeGreaterThan(0);
  return header.map((_, index) => rows.map((row) => row[index]).join(""));
}

describe("sessionsCommand", () => {
  it("preserves recorded tokens without freshness provenance in text and JSON", async () => {
    const store = await writeSession(
      "boundary-session",
      {
        totalTokens: 49,
        totalTokensFresh: true,
        contextTokens: 200_000,
        modelSelectionLocked: true,
        model: "test:opus",
      },
      "agent:main:boundary",
    );
    const logs = await readSessionsText(store);
    expect(singleSessionTableCells(logs)[5]).toBe("49/200k (?%)");
    const payload = await readSessionsJson(store);
    expect(payload.sessions).toEqual([
      expect.objectContaining({
        key: "agent:main:boundary",
        totalTokens: 49,
        totalTokensFresh: false,
        contextTokens: 200_000,
      }),
    ]);
  });

  it("renders current runtime and context after a same-model runtime change", async () => {
    configureModels(
      "openai/gpt-5.6-luna",
      { "openai/gpt-5.6-luna": { agentRuntime: { id: "codex" } } },
      {
        openai: {
          models: [{ id: "gpt-5.6-luna", contextTokens: 1_000_000, contextWindow: 1_050_000 }],
        },
      },
    );
    const store = await writeSession("stale-openclaw-window", {
      modelProvider: "openai",
      model: "gpt-5.6-luna",
      agentHarnessId: "openclaw",
      contextTokens: 272_000,
      contextTokensSource: "runtime",
      totalTokens: 11,
      totalTokensFresh: true,
      totalTokensVersion: SESSION_TOTAL_TOKENS_VERSION,
    });

    const logs = await readSessionsText(store);
    const row = logs.find((line) => line.includes("agent:main:main")) ?? "";
    expect(row).toContain("OpenAI Codex");
    expect(row).toContain("11/1.0m (0%)");
  });

  it.each([
    { capacity: 32_768, runtimeId: "openclaw" },
    { capacity: undefined, runtimeId: "openclaw" },
    { capacity: 96_000, runtimeId: "native-fixture" },
  ])(
    "reports admitted Gateway capacity $capacity for $runtimeId without a default denominator",
    async ({ capacity, runtimeId }) => {
      catalogState.readActiveGatewayLockIdentity.mockResolvedValue(gatewayOwner);
      const runtimeChoices = [
        {
          agentRuntime: { id: runtimeId, source: "model" },
          contextWindow: 128_000,
          contextTokens: capacity,
        },
      ];
      const model = {
        provider: "ollama",
        id: "qwen3:4b",
        name: "qwen3:4b",
        contextWindow: 262_144,
        contextTokens: runtimeId === "openclaw" ? capacity : 32_768,
        agentRuntime: { id: "openclaw", source: "model" },
        ...(runtimeId !== "openclaw" ? { runtimeChoices } : {}),
      };
      catalogState.callGateway.mockResolvedValue({ models: capacity === undefined ? [] : [model] });
      const store = await writeSession("local-model-switch", {
        updatedAt: Date.now(),
        modelProvider: "ollama",
        model: runtimeId === "openclaw" ? "qwen3:8b" : "qwen3:4b",
        providerOverride: "ollama",
        modelOverride: "qwen3:4b",
        agentHarnessId: runtimeId,
        contextTokens: 128_000,
        contextTokensSource: "resolved-v1",
      });
      configureModels(
        "ollama/qwen3:8b",
        { "ollama/qwen3:4b": { agentRuntime: { id: runtimeId } } },
        { ollama: { models: [{ id: "qwen3:8b", contextTokens: 128_000 }] } },
        store,
      );
      const payload = await runSessionsJson<SessionsJsonPayload>(
        (options, runtime) => sessionsCommand({ ...options, store: undefined }, runtime),
        store,
      );

      expect(payload.sessions?.[0]).toMatchObject({
        modelProvider: "ollama",
        model: "qwen3:4b",
        contextTokens: capacity ?? null,
        agentRuntime: { id: runtimeId },
      });
      const catalogParams = { preparedOnly: true, agentId: "main", provider: "ollama" };
      expect(catalogState.callGateway).toHaveBeenCalledWith(
        expect.objectContaining({
          method: "models.list",
          localPortOverride: 19461,
          params: expect.objectContaining(catalogParams),
        }),
      );
    },
  );

  it.each([
    ["200k", 200_000],
    ["1m", 1_000_000],
  ])("reports the %s window chosen for the session", async (contextWindow, contextTokens) => {
    catalogState.readActiveGatewayLockIdentity.mockResolvedValue(gatewayOwner);
    catalogState.callGateway.mockResolvedValue({
      models: [
        {
          provider: "anthropic",
          id: "claude-opus-5-6",
          name: "Claude Opus 5.6",
          contextWindow: 1_000_000,
          contextWindows: [
            { id: "200k", label: "200K", contextWindow: 200_000 },
            { id: "1m", label: "1M", contextWindow: 1_000_000 },
          ],
          contextWindowDefault: "1m",
        },
      ],
    });
    const store = await writeSession("chosen-window", {
      updatedAt: Date.now(),
      modelProvider: "anthropic",
      model: "claude-opus-5-6",
      contextWindow,
    });
    configureModels("anthropic/claude-opus-5-6", {}, {}, store);

    const payload = await runSessionsJson<SessionsJsonPayload>(
      (options, runtime) => sessionsCommand({ ...options, store: undefined }, runtime),
      store,
    );

    expect(payload.sessions?.[0]).toMatchObject({ contextTokens });
  });

  it.each([
    { provider: "anthropic", limit: { contextTokens: 500_000 }, contextTokens: 500_000 },
    { provider: "anthropic", limit: {}, contextTokens: 1_000_000 },
    { provider: "fixture", limit: {}, contextTokens: 200_000 },
    { provider: "fixture", limit: { contextTokens: 500_000 }, contextTokens: 200_000 },
  ])(
    "reports $contextTokens offline for a configured $provider model with $limit",
    async ({ provider, limit, contextTokens }) => {
      const id = "claude-opus-5-6";
      catalogState.catalog = {
        entries: [
          {
            provider,
            id,
            name: "Configured model",
            contextWindow: 1_000_000,
            contextWindows: [{ id: "200k", label: "200K", contextWindow: 200_000 }],
          },
        ],
        routeVariants: [],
      };
      const store = await writeSession("configured-window", {
        modelProvider: provider,
        model: id,
        contextWindow: "200k",
      });
      configureModels(`${provider}/${id}`, {}, { [provider]: { models: [{ id, ...limit }] } });

      const payload = await readSessionsJson(store);

      expect(payload.sessions?.[0]).toMatchObject({ contextTokens });
    },
  );

  it.each(["absent", "unreachable", "interrupted", "uninspectable", "other-workspace"])(
    "preserves verified capacity for auto runtime when the Gateway is %s",
    async (gatewayState) => {
      const spawnedWorkspaceDir =
        gatewayState === "other-workspace" ? "/workspace/spawned" : undefined;
      const work = new AsyncWorkScope();
      if (gatewayState === "interrupted") {
        work.beginClose();
      }
      if (gatewayState === "uninspectable") {
        catalogState.readActiveGatewayLockIdentity.mockRejectedValue(
          new Error("Gateway lock payload could not be verified"),
        );
      } else if (gatewayState !== "absent") {
        catalogState.readActiveGatewayLockIdentity.mockResolvedValue(gatewayOwner);
        if (gatewayState === "unreachable" || gatewayState === "interrupted") {
          catalogState.callGateway.mockRejectedValue(new Error("Gateway unavailable"));
        } else {
          catalogState.callGateway.mockResolvedValue({
            models: [
              { provider: "llama-cpp", id: "local-llama", name: "Local", contextTokens: 131_072 },
            ],
          });
        }
      }
      const store = await writeSession("saved-local-capacity", {
        updatedAt: Date.now(),
        modelProvider: "llama-cpp",
        model: "local-llama",
        agentHarnessId: "openclaw",
        contextTokens: 16_384,
        contextTokensSource: "resolved-v1",
        spawnedWorkspaceDir,
      });
      setMockSessionsConfig(() => ({
        session: { store },
        agents: { defaults: { model: { primary: "llama-cpp/local-llama" } } },
      }));
      const { runtime, logs, errors } = makeRuntime();
      await work.run(() => sessionsCommand({ json: true }, runtime));
      if (gatewayState === "interrupted") {
        return expect([...logs, ...errors]).toEqual([]);
      }
      const payload = JSON.parse(logs[0] ?? "{}") as SessionsJsonPayload;
      expect(payload.sessions?.[0]).toMatchObject({
        contextTokens: 16_384,
        agentRuntime: { id: "openclaw" },
      });
      const gatewayUnavailable = ["unreachable", "uninspectable"].includes(gatewayState);
      expect(errors).toHaveLength(gatewayUnavailable ? 1 : 0);
      if (gatewayState === "uninspectable") {
        expect(catalogState.callGateway).not.toHaveBeenCalled();
      }
      if (spawnedWorkspaceDir) {
        expect(loadPreparedModelCatalogSnapshot).toHaveBeenCalledWith(
          expect.objectContaining({ workspaceDir: spawnedWorkspaceDir, readOnly: true }),
        );
      }
      if (gatewayUnavailable) {
        expect(errors[0]).toContain("showing configured or last verified capacity");
      }
    },
  );

  it("shows placeholder rows when tokens are missing", async () => {
    const store = await writeSession(
      "xyz",
      { thinkingLevel: "high" },
      "agent:main:quietchat:group:demo",
    );

    const logs = await readSessionsText(store);
    const row = logs.find((line) => line.includes("id:xyz")) ?? "";
    expect(row).toContain("group");
    expect(row).toContain("unknown/? (?%)");
    expect(row).toContain("think:high");
  });

  it.skipIf(process.platform === "win32")(
    "escapes terminal controls in store headers without changing JSON paths",
    async () => {
      const store = await writeStore(
        {},
        "sessions-café\u001b[31m\noperator-forged\tend\rrow\u0007",
      );

      const logs = await readSessionsText(store);
      const header = logs.find((line) => line.includes("Session store:"));
      expect(header).not.toMatch(/\p{Cc}/u);
      expect(header).toContain("sessions-café\\noperator-forged\\tend\\rrow");
      expect(logs).toContain("No sessions found.");
      expect(await readSessionsJson(store)).toMatchObject({ path: store, count: 0 });
    },
  );

  it("sanitizes persisted identifiers only for terminal output", async () => {
    const key = "agent:main:\u001B[31mpeer\nrow";
    const sessionId = "session-\u001B[31mid\r\nforged-id";
    const model = "model-\u001B]0;session-model\u0007🦞\tvariant";
    const store = await writeSession(sessionId, { model }, key);

    const logs = await readSessionsText(store);
    const textOutput = logs.join("\n");
    expect(textOutput).not.toContain("\u001B");
    expect(textOutput).not.toContain("\nrow");
    expect(textOutput).toContain("peer\\nrow");
    expect(textOutput).toContain("\\r\\nforged-id");
    expect(textOutput).toContain("🦞\\tvariant");

    expect((await readSessionsJson(store)).sessions?.[0]).toMatchObject({ key, sessionId, model });
  });

  it.each([false, true])("preserves collaboration metadata (delegated=%s)", async (delegated) => {
    const sessionKey = "agent:main:shared";
    const ids = ["profile-ada", "profile-ben", "profile-cam", "profile-dee", "profile-eli"];
    const store = await writeSession(
      "shared-session",
      {
        model: "test:opus",
        visibility: "suggest",
        createdActor: {
          type: "human",
          source: "profile",
          id: delegated ? "isolation-owner" : "profile-creator",
          label: "Creator",
          ...(delegated
            ? { delegatedBy: { type: "human", source: "profile", id: "profile-creator" } as const }
            : {}),
        },
      },
      sessionKey,
    );
    const scope = { agentId: "main", sessionKey, storePath: store };
    assignSessionOwner(scope, {
      owner: { type: "human", id: "profile-owner", label: "Grace" },
      assignedBy: { type: "human", id: "profile-admin", label: "Admin" },
      assignedAt: Date.now() - 30_000,
    });
    for (const id of ids) {
      recordSessionParticipant(scope, { identity: { type: "profile", id } });
    }

    const logs = await readSessionsText(store);
    expect(singleSessionTableCells(logs).at(-1)?.replace(/\s/gu, "")).toBe(
      "visibility:suggestowner:profile-ownerparticipants:profile:profile-ada,profile:profile-ben,profile:profile-cam,profile:profile-dee,+1id:shared-session",
    );

    const payload = await readSessionsJson(store);
    const shared = payload.sessions?.find((entry) => entry.key === sessionKey);
    expect(shared).toMatchObject({
      visibility: "suggest",
      owner: {
        actor: { type: "human", id: "profile-owner" },
        assignedBy: { type: "human", id: "profile-admin" },
        assignedAt: Date.now() - 30_000,
      },
      participantCount: 5,
      participants: ids.map((id) => ({ identity: { type: "profile", id } })),
    });
    expect(shared?.createdActor).toEqual({
      type: "human",
      source: "profile",
      id: "profile-creator",
      ...(delegated ? {} : { label: "Creator" }),
    });
    expect(shared).not.toHaveProperty("sharingRole");
  });

  it("borrows list entries but isolates nested JSON output", async () => {
    const sessionKey = "agent:main:shared";
    const store = await writeStore({
      [sessionKey]: makeSession("shown", {
        createdActor: { type: "agent", id: "author" },
        usageReport: { state: "available" },
      }),
      "agent:main:older": makeSession("hidden", { updatedAt: Date.now() - 120_000 }),
    });
    const identity = { type: "profile", id: "profile-ada" } as const;
    const scope = { agentId: "main", sessionKey, storePath: store };
    assignSessionOwner(scope, {
      owner: { type: "human", id: "owner" },
      assignedBy: { type: "human", id: "admin" },
      assignedAt: Date.now(),
    });
    recordSessionParticipant(scope, { identity });
    const list = vi.spyOn(
      await import("../config/sessions/session-accessor.js"),
      "listSessionEntriesReadOnly",
    );
    const writeJson = vi.fn<(payload: SessionsJsonPayload) => void>();
    const output = { ...makeRuntime().runtime, writeJson, writeStdout: vi.fn() };

    await sessionsCommand({ store, json: true, limit: 1 }, output);

    expect(list).toHaveBeenCalledWith(
      expect.objectContaining({ projection: "list", clone: false }),
    );
    const payload = writeJson.mock.calls[0]?.[0];
    expect(payload).toMatchObject({ count: 1, totalCount: 2, hasMore: true });
    const row = payload?.sessions?.[0];
    if (!row?.owner || !row.createdActor || !row.usageReport || !row.participants) {
      throw new Error("expected session metadata");
    }
    row.owner.actor.id = "changed";
    row.createdActor.id = "changed";
    row.usageReport.state = "unavailable";
    row.participants.pop();
    const reread = await readSessionsJson(store, { limit: 1 });
    expect(reread.sessions?.[0]).toMatchObject({
      owner: { actor: { id: "owner" } },
      createdActor: { id: "author" },
      usageReport: { state: "available" },
      participants: [{ identity }],
    });
  });

  it("reports an existing empty SQLite store as an empty successful list", async () => {
    const store = await writeStore({}, "sessions-empty");
    const { runtime, logs, errors } = makeRuntime();

    await sessionsCommand({ store }, runtime);

    expect(errors).toEqual([]);
    expect(logs).toEqual([
      expect.stringContaining(`Session store: ${store}`),
      expect.stringContaining("Sessions listed: 0"),
      "No sessions found.",
    ]);
  });

  it("exports session color and subagent lineage metadata in JSON output", async () => {
    const lineage = {
      spawnedBy: "agent:main:main",
      spawnedWorkspaceDir: "/workspace/project",
      spawnedCwd: "/workspace/project/tasks",
      parentSessionKey: "agent:main:main",
      forkedFromParent: true,
      spawnDepth: 1,
      subagentRole: "leaf",
      subagentControlScope: "none",
      sessionStartedAt: Date.now() - 20 * 60_000,
      lastInteractionAt: Date.now() - 5 * 60_000,
      label: "research helper",
      color: "blue",
      status: "done",
    } satisfies Partial<SessionEntry>;
    const store = await writeStore({
      "agent:main:child": makeSession("child-session", {
        updatedAt: Date.now() - 10 * 60_000,
        ...lineage,
        model: "test:opus",
      }),
      "agent:main:uncolored": makeSession("uncolored-session"),
      "agent:main:cleared": makeSession("cleared-session", { color: "red" }),
    });
    await patchSessionEntryCore(
      { agentId: "main", sessionKey: "agent:main:cleared", storePath: store },
      () => ({ color: undefined }),
      { skipMaintenance: true },
    );

    const payload = await readSessionsJson(store);

    const child = payload.sessions?.find((row) => row.key === "agent:main:child");
    expect(child).toMatchObject(lineage);
    expect(child).not.toHaveProperty("sessionFile");
    for (const key of ["agent:main:uncolored", "agent:main:cleared"]) {
      const row = payload.sessions?.find((session) => session.key === key);
      expect(row).not.toHaveProperty("color");
    }
  });

  it("projects a bare row with its resolved fixed-store owner", async () => {
    const store = await writeStore(
      {
        global: {
          sessionId: "telegram-global",
          updatedAt: Date.now() - 60_000,
          modelProvider: "claude-cli",
          model: "opus",
          delivery: normalizeSessionDeliveryState({
            origin: {
              provider: "telegram",
              chatType: "direct",
              to: "telegram:42",
              accountId: "default",
            },
          }),
        },
      },
      "sessions-runtime-policy-owner",
      { agentId: "ops" },
    );
    setMockSessionsConfig(() => ({
      session: { scope: "global", store },
      agents: {
        ownership: "explicit",
        defaults: {
          model: { primary: "anthropic/opus" },
          models: { "anthropic/opus": {} },
          sessionStore: { agentId: "ops" },
        },
        entries: { ops: { models: { "custom/opus": {} } }, research: {} },
      },
    }));

    const payload = await readSessionsJson(store, { active: "10" });

    expect(payload.sessions?.find((row) => row.key === "global")).toMatchObject({
      agentId: "ops",
      modelProvider: "custom",
      runtimePolicySessionKey: "agent:ops:telegram:default:direct:42",
    });
  });

  it("indexes unrelated runtime choices once while preserving each model's capacity", async () => {
    const small = { provider: "llama-cpp", id: "small", name: "Small" };
    const large = { provider: "llama-cpp", id: "large", name: "Large" };
    let unrelatedReads = 0;
    catalogState.catalog = {
      entries: [small, large],
      routeVariants: [
        {
          get provider() {
            unrelatedReads++;
            return "llama-cpp";
          },
          id: "unused",
          name: "Unused",
        },
        { ...large, contextTokens: 65_536 },
        { ...small, contextTokens: 32_768 },
      ],
    };
    const store = await writeStore(
      Object.fromEntries(
        ["small", "large", "small", "large"].map((model, index) => [
          `agent:main:task-${index}`,
          makeSession(`task-${index}`, {
            updatedAt: Date.now() - index,
            modelProvider: "llama-cpp",
            model,
          }),
        ]),
      ),
    );

    const payload = await readSessionsJson(store, { limit: "all" });
    expect(payload.sessions?.map((row) => row.contextTokens)).toEqual([
      32_768, 65_536, 32_768, 65_536,
    ]);
    expect(unrelatedReads).toBeLessThanOrEqual(1);
  });

  it("shares saved catalogs and prepares one workspace at a time in a full listing", async () => {
    const dirs = ["alpha", "beta", "alpha", "gamma"];
    const store = await writeStore(
      Object.fromEntries(
        dirs.map((dir, index) => [
          `agent:main:task-${index}`,
          makeSession(`task-${index}`, {
            updatedAt: Date.now() - index,
            modelProvider: "llama-cpp",
            model: "local-llama",
            spawnedWorkspaceDir: `/workspace/${dir}`,
          }),
        ]),
      ),
      "sessions-workspace-catalogs",
    );
    let active = 0;
    let peak = 0;
    const requests: Array<string | undefined> = [];
    const configs = new Set<OpenClawConfig | undefined>();
    await vi.mocked(loadPreparedModelCatalogSnapshot).withImplementation(
      async (options) => {
        requests.push(options?.workspaceDir);
        configs.add(options?.config);
        peak = Math.max(peak, ++active);
        await Promise.resolve();
        active--;
        if (options?.workspaceDir === "/workspace/beta") {
          throw new Error("Saved catalog unavailable");
        }
        const model = {
          provider: "llama-cpp",
          id: "local-llama",
          name: "Local",
          contextTokens: options?.workspaceDir === "/workspace/alpha" ? 32_768 : 65_536,
        };
        return { entries: [model], routeVariants: [model] };
      },
      async () => {
        const payload = await readSessionsJson(store, { limit: "all" });
        expect(payload.sessions?.map((row) => row.key)).toEqual(
          dirs.map((_, index) => `agent:main:task-${index}`),
        );
        expect(payload.sessions?.map((row) => row.contextTokens)).toEqual([
          32_768,
          null,
          32_768,
          65_536,
        ]);
      },
    );
    expect(peak).toBe(1);
    expect(requests).toEqual(["/workspace/alpha", "/workspace/beta", "/workspace/gamma"]);
    expect(configs.size).toBe(1);
    expect(getRuntimeConfigCapture([...configs][0])).toBeDefined();
  });

  it("lists only keys and stored statuses without reading participants or model catalogs", async () => {
    const store = await writeStore({
      "agent:main:old": makeSession("old", { status: "failed", updatedAt: Date.now() - 600_000 }),
      "agent:main:done": makeSession("done", { status: "done", model: "test:opus" }),
      "agent:main:unset": makeSession("unset", { updatedAt: Date.now(), label: "internal" }),
      "agent:main:stopped": makeSession("stopped", {
        status: "killed",
        updatedAt: Date.now() - 90_000,
      }),
    });
    const { runtime, logs } = makeRuntime();
    vi.mocked(loadPreparedModelCatalogSnapshot).mockClear();

    recordSessionParticipant(
      { agentId: "main", sessionKey: "agent:main:done", storePath: store },
      { identity: { type: "profile", id: "participant" } },
    );
    const reads = observeSqliteReadSql(StatementSync.prototype);
    onTestFinished(reads.restore);
    await sessionsCommand({ store, statusOnly: true, json: true, active: "5", limit: 2 }, runtime);
    await sessionsCommand({ store, statusOnly: true, json: true, limit: "all" }, runtime);

    expect(reads.queries).not.toContainEqual(expect.stringMatching(/\bsession_participants\b/i));
    const newest = [
      { agentId: "main", key: "agent:main:unset" },
      { agentId: "main", key: "agent:main:done", status: "done" },
    ];
    const [page, full] = logs.map((line) => JSON.parse(line) as SessionsJsonPayload);
    expect(page).toMatchObject({
      count: 2,
      totalCount: 3,
      limitApplied: 2,
      hasMore: true,
      activeMinutes: 5,
    });
    expect(page?.sessions).toEqual(newest);
    expect(full?.sessions).toEqual([
      ...newest,
      { agentId: "main", key: "agent:main:stopped", status: "killed" },
      { agentId: "main", key: "agent:main:old", status: "failed" },
    ]);
    expect(loadPreparedModelCatalogSnapshot).not.toHaveBeenCalled();
    expect(catalogState.callGateway).not.toHaveBeenCalled();
  });

  it("allows full JSON output with --limit all", async () => {
    const store = await writeStore(
      {
        "agent:main:newest": { sessionId: "newest", updatedAt: Date.now(), model: "test:opus" },
        "agent:main:oldest": makeSession("oldest", {
          updatedAt: Date.now() - 120_000,
          model: "test:opus",
        }),
      },
      "sessions-limit-all",
    );

    const payload = await readSessionsJson(store, { limit: "all" });

    expect(payload).toMatchObject({ count: 2, totalCount: 2, limitApplied: null, hasMore: false });
    expect(payload.sessions?.map((row) => row.key)).toEqual([
      "agent:main:newest",
      "agent:main:oldest",
    ]);
  });

  it.each([
    {
      name: "status-only output without JSON",
      options: { statusOnly: true },
      message: "--status-only requires --json.",
    },
    {
      name: "partially numeric active minutes",
      options: { active: "10m" },
      message: "--active must be a positive number of minutes, for example --active 30.",
    },
    {
      name: "an invalid limit",
      options: { limit: "0" },
      message: '--limit must be a positive integer or "all", for example --limit 25.',
    },
  ])("rejects $name before reading session stores", async ({ options, message }) => {
    const listSessionEntries = vi.spyOn(
      await import("../config/sessions/session-accessor.js"),
      "listSessionEntriesReadOnly",
    );
    const { runtime, logs, errors } = makeRuntime();
    const runtimeExit = vi.spyOn(runtime, "exit");
    const execution = sessionsCommand(options, runtime);

    await expect(execution).rejects.toBeInstanceOf(ExpectedCliError);
    await expect(execution).rejects.toMatchObject({
      message,
      humanOutput: message,
      machineOutput: message,
    });
    expect([...logs, ...errors]).toEqual([]);
    expect(runtimeExit).not.toHaveBeenCalled();
    expect(listSessionEntries).not.toHaveBeenCalled();
  });
});

type SessionsJsonPayload = {
  count?: number;
  totalCount?: number;
  limitApplied?: number | null;
  hasMore?: boolean;
  sessions?: Array<
    Partial<Omit<SessionEntry, "modelProvider" | "model" | "contextTokens">> & {
      key: string;
      agentId?: string;
      runtimePolicySessionKey?: string;
      modelProvider?: string | null;
      model?: string | null;
      agentRuntime?: { id: string; source: string };
      contextTokens?: number | null;
    }
  >;
};

async function legacySessionJson(
  sessionId: string,
  fields: Partial<SessionEntry>,
  sessionKey = "agent:main:main",
): Promise<SessionsJsonPayload> {
  const databasePath = await writeSession(sessionId, fields, sessionKey);
  return readSessionsJson(path.join(path.dirname(databasePath), "sessions.json"));
}

describe("sessionsCommand model resolution", () => {
  it.each([false, true])(
    "resolves fallback aliases with the store owner (agent-scoped=%s)",
    async (agentScoped) => {
      const store = await writeStore(
        {
          global: makeSession("alias-fallback"),
          recorded: makeSession("recorded-model", {
            modelProvider: "custom",
            model: "recorded-model",
          }),
        },
        "sessions-model-alias",
        { agentId: "ops" },
      );
      setMockSessionsConfig(() => ({
        session: { scope: "global", store },
        agents: {
          ownership: "explicit",
          defaults: {
            model: { primary: "selected" },
            models: { "anthropic/default-model": { alias: "selected" } },
            sessionStore: { agentId: "ops" },
          },
          entries: {
            ops: agentScoped
              ? {
                  model: { primary: "selected" },
                  models: { "custom/agent-model": { alias: "selected" } },
                }
              : {},
          },
        },
      }));

      const payload = await readSessionsJson(store);

      expect(payload.sessions?.find((row) => row.key === "global")).toMatchObject({
        agentId: "ops",
        modelProvider: agentScoped ? "custom" : "anthropic",
        model: agentScoped ? "agent-model" : "default-model",
      });
      expect(payload.sessions?.find((row) => row.sessionId === "recorded-model")).toMatchObject({
        modelProvider: "custom",
        model: "recorded-model",
      });
    },
  );

  it("preserves nested override models when their provider is recorded separately", async () => {
    const payload = await legacySessionJson(
      "subagent-router-override",
      {
        updatedAt: Date.now() - 2 * 60_000,
        providerOverride: "clawrouter",
        modelOverride: "openai/gpt-5.6",
      },
      "agent:main:subagent:demo",
    );
    expect(payload.sessions?.[0]?.key).toBe("agent:main:subagent:demo");
    expect(payload.sessions?.[0]?.model).toBe("openai/gpt-5.6");
  });

  it("preserves a router-owned session's recorded model, runtime, and context window", async () => {
    configureModels(
      "openai/gpt-5.6",
      {
        "clawrouter/openai/gpt-5.6": { agentRuntime: { id: "openclaw" } },
        "openai/gpt-5.6": { agentRuntime: { id: "codex" } },
      },
      {
        clawrouter: { models: [{ id: "openai/gpt-5.6", contextTokens: 272_000 }] },
        openai: {
          models: [{ id: "gpt-5.6", contextTokens: 1_000_000, contextWindow: 1_050_000 }],
        },
      },
    );
    const payload = await legacySessionJson("router-owned-session", {
      modelProvider: "clawrouter",
      model: "openai/gpt-5.6",
      agentHarnessId: "openclaw",
      contextTokens: 272_000,
      contextTokensSource: "runtime",
    });
    expect(payload.sessions?.[0]).toMatchObject({
      key: "agent:main:main",
      sessionId: "router-owned-session",
      modelProvider: "clawrouter",
      model: "openai/gpt-5.6",
      agentRuntime: { id: "openclaw", source: "model" },
      contextTokens: 272_000,
    });
  });
});
