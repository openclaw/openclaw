import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { readConfigFileSnapshotForWrite } from "openclaw/plugin-sdk/config-mutation";
import type { GatewayRequestHandlerOptions } from "openclaw/plugin-sdk/gateway-runtime";
import type { OpenClawPluginApi } from "openclaw/plugin-sdk/plugin-entry";
import {
  createPluginStateKeyedStoreV2ForTests,
  resetPluginStateStoreForTests,
} from "openclaw/plugin-sdk/plugin-state-test-runtime";
import { createTestPluginApi } from "openclaw/plugin-sdk/plugin-test-api";
import { createPluginRuntimeMock } from "openclaw/plugin-sdk/plugin-test-runtime";
import { expect, it, onTestFinished, vi } from "vitest";
import { registerKnowledgeImportGateway } from "./knowledge-import-gateway.js";

const admission = vi.hoisted(() => ({ current: true }));
vi.mock("openclaw/plugin-sdk/gateway-request-authority", () => ({
  getGatewayRequestAuthorityV1: () => ({
    assertCurrent() {
      if (!admission.current) {
        throw new Error("Request authority ended");
      }
    },
  }),
}));
vi.mock("openclaw/plugin-sdk/config-mutation", () => ({
  readConfigFileSnapshotForWrite: vi.fn(),
}));

it("retains a switch across handlers and reconciles a lost config receipt only for its requester", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "memory-switch-"));
  onTestFinished(async () => {
    resetPluginStateStoreForTests();
    await rm(directory, { recursive: true, force: true });
  });
  admission.current = true;
  const runtime = createPluginRuntimeMock();
  runtime.state.openKeyedStoreV2 = (options, authority = { assertCurrent() {} }) =>
    createPluginStateKeyedStoreV2ForTests(
      "memory-core",
      {
        ...options,
        env: { OPENCLAW_STATE_DIR: directory },
      },
      authority,
    );
  const config = { agents: { entries: { ember: {}, birch: {} } } };
  let snapshot: Awaited<ReturnType<typeof readConfigFileSnapshotForWrite>>["snapshot"] = {
    path: path.join(directory, "openclaw.json"),
    exists: true,
    raw: JSON.stringify(config),
    parsed: config,
    sourceConfig: config,
    resolved: config,
    valid: true,
    runtimeConfig: config,
    config,
    hash: "before",
    issues: [],
    warnings: [],
    legacyIssues: [],
  };
  const initialSnapshot = snapshot;
  const dispatch = vi.spyOn(runtime.gateway, "request");
  vi.mocked(readConfigFileSnapshotForWrite).mockImplementation(async () => ({
    snapshot,
    writeOptions: {},
  }));
  const createHandler = () => {
    let handler: Parameters<OpenClawPluginApi["registerGatewayMethod"]>[1];
    registerKnowledgeImportGateway(
      createTestPluginApi({
        id: "memory-core",
        runtime,
        registerGatewayMethod(_name, next) {
          handler = next;
        },
      }),
    );
    return async (params: Record<string, unknown>, profileId = "requester-a") => {
      const respond = vi.fn();
      await handler!({
        params,
        respond,
        client: { authenticatedUserProfile: { profileId }, connect: {} },
        context: {
          configRevisionProjector: { projectRawHash: (hash: string) => `revision:${hash}` },
        },
      } as unknown as GatewayRequestHandlerOptions);
      const [ok, payload, error] = respond.mock.calls[0]!;
      if (!ok) {
        throw new Error(error.message);
      }
      return payload as {
        intent: {
          id: string;
          hash?: string;
          completed: string[];
          plan?: unknown;
          failure?: string;
        } | null;
      };
    };
  };
  let invoke = createHandler();
  const prepared = await invoke({
    operation: "prepare",
    baseHash: "revision:before",
    agentId: "ember",
  });
  const id = prepared.intent!.id;
  const duplicate = await invoke({
    operation: "prepare",
    baseHash: "revision:before",
    agentId: "ember",
  });
  expect(duplicate.intent?.id).toBe(id);
  expect((await invoke({ operation: "apply", id })).intent).toMatchObject({ id, completed: [] });
  expect((await invoke({ operation: "read" })).intent?.hash).toBeUndefined();
  snapshot = {
    ...snapshot,
    hash: "switched",
    sourceConfig: { ...config, plugins: { slots: { memory: "knowledge" } } },
  } as typeof snapshot;
  const [firstApplied, duplicateApplied] = await Promise.all([
    invoke({ operation: "apply", id }),
    invoke({ operation: "apply", id, reason: "config changed since last load" }),
  ]);
  expect(firstApplied.intent).toMatchObject({ id, hash: "revision:switched" });
  expect(duplicateApplied.intent).toMatchObject({ id, hash: "revision:switched" });
  expect((await invoke({ operation: "read" })).intent?.failure).toBeUndefined();
  invoke = createHandler();
  expect((await invoke({ operation: "read" })).intent?.id).toBe(id);
  expect((await invoke({ operation: "read" }, "requester-b")).intent).toBeNull();
  await expect(invoke({ operation: "apply", id }, "requester-b")).rejects.toThrow(
    "no longer pending",
  );
  expect((await invoke({ operation: "apply", id })).intent?.hash).toBe("revision:switched");
  await invoke({
    operation: "plan",
    id,
    text: "Import original notes",
    displayName: "Memory import",
    sources: ["memory-md"],
  });
  await invoke({ operation: "advance", id, agentId: "ember" });
  invoke = createHandler();
  expect((await invoke({ operation: "read" })).intent?.completed).toEqual(["ember"]);
  admission.current = false;
  await expect(invoke({ operation: "advance", id, agentId: "birch" })).rejects.toThrow(
    "authority ended",
  );
  admission.current = true;
  expect((await invoke({ operation: "read" })).intent?.completed).toEqual(["ember"]);
  await invoke({ operation: "failed", id, reason: "Stopped" });
  await expect(invoke({ operation: "advance", id, agentId: "birch" })).rejects.toThrow(
    "has stopped",
  );
  await invoke({ operation: "finish", id });
  expect((await invoke({ operation: "read" })).intent).toBeNull();
  snapshot = initialSnapshot;
  const retry = (
    await invoke({
      operation: "prepare",
      baseHash: "revision:before",
      agentId: "ember",
    })
  ).intent!;
  expect(retry.id).not.toBe(id);
  expect(retry.completed).toEqual(["ember"]);
  expect(retry.failure).toBeUndefined();
  expect(retry.hash).toBeUndefined();
  snapshot = {
    ...snapshot,
    hash: "switched",
    sourceConfig: { ...config, plugins: { slots: { memory: "knowledge" } } },
  };
  await invoke({ operation: "apply", id: retry.id, hash: "revision:switched" });
  const planned = await invoke({
    operation: "plan",
    id: retry.id,
    text: "New generated defaults",
    displayName: "Memory import",
    sources: ["daily-notes"],
  });
  expect(planned.intent?.plan).toEqual({
    text: "Import original notes",
    displayName: "Memory import",
    sources: ["memory-md"],
  });
  expect(planned.intent?.completed).toEqual(["ember"]);
  await invoke({ operation: "failed", id: retry.id, reason: "Stopped" });
  await invoke({ operation: "finish", id: retry.id });
  for (const acknowledged of [false, true]) {
    snapshot = initialSnapshot;
    const next = await invoke({
      operation: "prepare",
      baseHash: "revision:before",
      agentId: "ember",
    });
    snapshot = {
      ...snapshot,
      hash: "switched",
      sourceConfig: { ...config, plugins: { slots: { memory: "knowledge" } } },
    };
    if (acknowledged) {
      await invoke({ operation: "apply", id: next.intent!.id, hash: "revision:switched" });
    }
    snapshot = {
      ...snapshot,
      hash: "changed",
      sourceConfig: {
        ...snapshot.sourceConfig,
        agents: {
          entries: { ...config.agents.entries, ember: { workspace: "/workspace/changed" } },
        },
        gateway: { auth: { token: "synthetic-changed-secret" } },
      },
    };
    const blocked = await invoke({
      operation: "apply",
      id: next.intent!.id,
      ...(acknowledged ? { hash: "revision:changed" } : {}),
    });
    expect(blocked.intent?.failure).toContain("newer settings were left unchanged");
    expect(blocked.intent?.hash).toBe(acknowledged ? "revision:switched" : undefined);
    expect(dispatch).not.toHaveBeenCalled();
    await invoke({ operation: "finish", id: next.intent!.id });
    expect((await invoke({ operation: "read" })).intent).toBeNull();
  }
  snapshot = initialSnapshot;
  const other = await invoke(
    {
      operation: "prepare",
      baseHash: "revision:before",
      agentId: "ember",
    },
    "requester-b",
  );
  expect(other.intent?.completed).toEqual([]);
  expect(other.intent?.plan).toBeUndefined();
});
