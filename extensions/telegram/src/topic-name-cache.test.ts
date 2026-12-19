import { createHash } from "node:crypto";
import { resetPluginStateStoreForTests } from "openclaw/plugin-sdk/plugin-state-test-runtime";
import { createOpenClawTestState, type OpenClawTestState } from "openclaw/plugin-sdk/test-state";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setTelegramPluginStateRuntimeForTests } from "./runtime-state.test-support.js";
import { getTelegramRuntime } from "./runtime.js";
import {
  clearTelegramRuntimeForTest,
  resetTelegramTopicNameCacheForTest,
} from "./runtime.test-support.js";
import {
  getTopicCreatorUserId,
  getTopicLabelMetadata,
  getTopicName,
  recordTopicCreation,
  resolveTelegramDirectTopicNameCacheScope,
  updateTopicName,
  updateTopicNameIfRevision,
} from "./topic-name-cache.js";

describe("topic-name-cache", () => {
  let state: OpenClawTestState;

  beforeEach(async () => {
    state = await createOpenClawTestState({
      prefix: "telegram-topic-names-",
      layout: "state-only",
      applyEnv: true,
    });
    setTelegramPluginStateRuntimeForTests();
    resetTelegramTopicNameCacheForTest();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    resetTelegramTopicNameCacheForTest();
    clearTelegramRuntimeForTest();
    resetPluginStateStoreForTests();
    await state.cleanup();
  });

  it("recognizes a persisted legacy unnamed row until an observed same-name edit", async () => {
    const scope = "legacy-scope";
    const namespace = `telegram.topic-name-cache.${createHash("sha256").update(scope).digest("hex").slice(0, 16)}`;
    const store = getTelegramRuntime().state.openKeyedStore<{ name: string; updatedAt: number }>({
      namespace,
      maxEntries: 2048,
    });
    await store.register("123:42", { name: "New Thread", updatedAt: 1 });
    expect(await getTopicLabelMetadata(123, 42, scope)).toMatchObject({
      name: "New Thread",
      nameRevision: 0,
      legacyUnnamed: true,
    });
    await recordTopicCreation(
      123,
      42,
      { name: "New Thread", isNameImplicit: true, creatorUserId: 7 },
      scope,
    );
    expect(await getTopicLabelMetadata(123, 42, scope)).toMatchObject({
      nameRevision: 0,
      legacyUnnamed: true,
      isNameImplicit: undefined,
    });
    await updateTopicName(123, 42, { name: "New Thread" }, scope);
    expect(await getTopicLabelMetadata(123, 42, scope)).toEqual({
      name: "New Thread",
      nameRevision: 1,
      isNameImplicit: undefined,
    });
    resetTelegramTopicNameCacheForTest();
    resetPluginStateStoreForTests();
    expect(await getTopicLabelMetadata(123, 42, scope)).toEqual({
      name: "New Thread",
      nameRevision: 1,
      isNameImplicit: undefined,
    });
  });

  it("keeps implicit-name provenance until a name edit, including an identical one", async () => {
    await updateTopicName(123, 42, { name: "New Chat", isNameImplicit: true });
    expect(await getTopicLabelMetadata(123, 42)).toMatchObject({
      name: "New Chat",
      nameRevision: 1,
      isNameImplicit: true,
    });
    await updateTopicName(123, 42, { closed: true });
    expect(await getTopicLabelMetadata(123, 42)).toMatchObject({
      nameRevision: 1,
      isNameImplicit: true,
    });
    await updateTopicName(123, 42, { name: "New Chat" });
    expect(await getTopicLabelMetadata(123, 42)).toEqual({
      name: "New Chat",
      nameRevision: 2,
      isNameImplicit: undefined,
    });
  });

  it("refuses automatic cache updates after an identical manual title edit", async () => {
    await updateTopicName(123, 42, { name: "New Thread", isNameImplicit: true });
    const revision = (await getTopicLabelMetadata(123, 42))!.nameRevision;
    await updateTopicName(123, 42, { name: "New Thread" });
    expect(await updateTopicNameIfRevision(123, 42, { name: "Generated" }, revision)).toBe(false);
    expect(await getTopicLabelMetadata(123, 42)).toMatchObject({
      name: "New Thread",
      nameRevision: revision + 1,
    });
  });

  it("only commits an absent-row recovery while the row is still absent", async () => {
    expect(await updateTopicNameIfRevision(123, 42, { name: "Recovered" }, null)).toBe(true);
    await updateTopicName(123, 43, { name: "Manual" });
    expect(await updateTopicNameIfRevision(123, 43, { name: "Recovered" }, null)).toBe(false);
    expect(await getTopicName(123, 43)).toBe("Manual");
  });

  it("retains the last refinement task after a failed write and a later cache touch", async () => {
    const opened = vi.spyOn(getTelegramRuntime().state, "openKeyedStore");
    const refinement = {
      sessionId: "s1",
      generatedName: "Generated",
      generatedNameRevision: 1,
      remainingMessages: 1,
      approvedTasks: ["Approved task"],
    };
    await updateTopicName(123, 42, { name: "Generated", refinement });
    const store = opened.mock.results[0].value;
    vi.spyOn(store, "register").mockRejectedValueOnce(new Error("write failed"));
    const spent = { ...refinement, remainingMessages: 0, approvedTasks: [] };
    await expect(updateTopicNameIfRevision(123, 42, { refinement: spent }, 1)).rejects.toThrow(
      "write failed",
    );
    expect(await getTopicName(123, 42)).toBe("Generated");
    resetTelegramTopicNameCacheForTest();
    resetPluginStateStoreForTests();
    expect((await getTopicLabelMetadata(123, 42))?.refinement).toEqual(refinement);
    expect(await updateTopicNameIfRevision(123, 42, { refinement: spent }, 1)).toBe(true);
    expect((await getTopicLabelMetadata(123, 42))?.refinement).toEqual(spent);
  });

  it("lets only one concurrent rename consume an observed revision", async () => {
    await updateTopicName(123, 42, { name: "Generated" });
    const results = await Promise.all([
      updateTopicNameIfRevision(123, 42, { name: "First" }, 1),
      updateTopicNameIfRevision(123, 42, { name: "Second" }, 1),
    ]);
    expect(results).toEqual([true, false]);
    expect(await getTopicLabelMetadata(123, 42)).toMatchObject({ name: "First", nameRevision: 2 });
  });

  it("drops approved excerpts when an observed manual name replaces the generated name", async () => {
    await updateTopicName(123, 42, {
      name: "Generated",
      refinement: {
        sessionId: "s1",
        generatedName: "Generated",
        generatedNameRevision: 1,
        remainingMessages: 5,
        approvedTasks: ["Approved task"],
      },
    });
    await updateTopicName(123, 42, { name: "Generated" });
    expect((await getTopicLabelMetadata(123, 42))?.refinement).toBeUndefined();
  });

  it("preserves a renamed topic through status-only events without inventing unnamed topics", async () => {
    await updateTopicName(-100123, 42, { name: "Deployments", creatorUserId: 7 });
    await updateTopicName(-100123, 42, { name: "CI/CD" });
    await updateTopicName(-100123, 42, { closed: true });
    await updateTopicName(-100123, 43, { closed: true });
    resetTelegramTopicNameCacheForTest();
    resetPluginStateStoreForTests();
    await expect(getTopicName(-100123, 42)).resolves.toBe("CI/CD");
    await expect(getTopicCreatorUserId(-100123, 42)).resolves.toBe(7);
    await expect(getTopicName(-100123, 43)).resolves.toBeUndefined();
  });

  it("retains active topics and evicts the inactive oldest topic across database reopen", async () => {
    await updateTopicName(-100000, 1, { name: "Active" });
    for (let id = 2; id <= 2048; id++) {
      await updateTopicName(-100000, id, { name: `Topic ${id}`, creatorUserId: 7 });
    }
    await getTopicName(-100000, 1);
    await updateTopicName(-100000, 9999, { name: "Newcomer" });
    resetTelegramTopicNameCacheForTest();
    resetPluginStateStoreForTests();
    await expect(getTopicName(-100000, 2)).resolves.toBeUndefined();
    await expect(getTopicCreatorUserId(-100000, 2)).resolves.toBeUndefined();
    await expect(getTopicName(-100000, 1)).resolves.toBe("Active");
    await expect(getTopicName(-100000, 9999)).resolves.toBe("Newcomer");
  });

  it("isolates identical private bot topic coordinates by Telegram account", async () => {
    const sharedStore = "/state/sessions.json";
    const firstAccount = resolveTelegramDirectTopicNameCacheScope(sharedStore, "first-account");
    const secondAccount = resolveTelegramDirectTopicNameCacheScope(sharedStore, "second-account");
    await updateTopicName(42001, 77, { name: "Work" }, firstAccount);
    await updateTopicName(42001, 77, { name: "Personal" }, secondAccount);
    resetTelegramTopicNameCacheForTest();
    resetPluginStateStoreForTests();
    await expect(getTopicName(42001, 77, firstAccount)).resolves.toBe("Work");
    await expect(getTopicName(42001, 77, secondAccount)).resolves.toBe("Personal");
  });

  it("isolates identical topic coordinates in separate persisted scopes", async () => {
    await updateTopicName(-100123, 42, { name: "Deployments" }, "first");
    await updateTopicName(-100123, 42, { name: "Incidents" }, "second");
    resetTelegramTopicNameCacheForTest();
    resetPluginStateStoreForTests();
    await expect(getTopicName(-100123, 42, "first")).resolves.toBe("Deployments");
    await expect(getTopicName(-100123, 42, "second")).resolves.toBe("Incidents");
  });
});
