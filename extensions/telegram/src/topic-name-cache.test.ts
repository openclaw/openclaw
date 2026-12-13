import { resetPluginStateStoreForTests } from "openclaw/plugin-sdk/plugin-state-test-runtime";
import { createOpenClawTestState, type OpenClawTestState } from "openclaw/plugin-sdk/test-state";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { setTelegramPluginStateRuntimeForTests } from "./runtime-state.test-support.js";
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
    resetTelegramTopicNameCacheForTest();
    clearTelegramRuntimeForTest();
    resetPluginStateStoreForTests();
    await state.cleanup();
  });

  it("persists label lifecycle and detects a same-name edit across reopening", async () => {
    await updateTopicName(123, 42, {
      name: "Email",
      labelState: { sessionId: "session-1", remainingMessages: 6 },
    });
    const before = await getTopicLabelMetadata(123, 42);
    await updateTopicName(123, 42, { name: "Email" });
    resetTelegramTopicNameCacheForTest();
    resetPluginStateStoreForTests();
    const after = await getTopicLabelMetadata(123, 42);
    expect(after?.nameRevision).toBe((before?.nameRevision ?? 0) + 1);
    expect(after?.labelState).toEqual({
      sessionId: "session-1",
      remainingMessages: 6,
    });
  });

  it("retains explicit edits and rejects stale writes after reopening", async () => {
    await updateTopicName(123, 42, {
      name: "New Chat",
      isNameImplicit: true,
      labelState: { sessionId: "s1", remainingMessages: 1 },
    });
    const before = await getTopicLabelMetadata(123, 42);
    await updateTopicName(123, 42, { name: "New Chat", isNameExplicit: true });
    await expect(
      updateTopicNameIfRevision(123, 42, { name: "stale" }, undefined, before!.nameRevision),
    ).resolves.toBe(false);
    await expect(updateTopicNameIfRevision(123, 43, { name: "stale" }, undefined, 0)).resolves.toBe(
      false,
    );
    resetTelegramTopicNameCacheForTest();
    resetPluginStateStoreForTests();
    await expect(getTopicLabelMetadata(123, 42)).resolves.toMatchObject({
      name: "New Chat",
      isNameExplicit: true,
      labelState: undefined,
      isNameImplicit: undefined,
    });
  });

  it("records explicit and implicit Telegram creation without changing legacy fallback", async () => {
    await recordTopicCreation(123, 1, { name: "New Chat", isNameImplicit: true });
    await recordTopicCreation(123, 2, { name: "New Chat" });
    await updateTopicName(123, 3, { name: "New Chat" });
    expect(await getTopicLabelMetadata(123, 1)).toMatchObject({
      isNameImplicit: true,
      isNameExplicit: undefined,
    });
    expect(await getTopicLabelMetadata(123, 2)).toMatchObject({
      isNameImplicit: undefined,
      isNameExplicit: true,
    });
    expect(await getTopicLabelMetadata(123, 3)).toMatchObject({
      isNameImplicit: undefined,
      isNameExplicit: undefined,
    });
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
