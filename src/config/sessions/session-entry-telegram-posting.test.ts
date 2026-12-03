import { expect } from "vitest";
import {
  closeOpenClawAgentDatabasesAsync,
  closeOpenClawAgentDatabasesForTest,
} from "../../state/openclaw-agent-db.js";
import { replaceSessionEntrySync } from "./session-accessor.sqlite-entry.js";
import { resetSessionEntryLifecycle } from "./session-accessor.sqlite-lifecycle.js";
import { test } from "./session-entry-fixture.test-support.js";
import { preserveSessionLineage } from "./session-entry-lineage.js";
import {
  projectExecutionSessionEntry,
  projectPublicSessionEntry,
} from "./session-entry-projection.js";

const rules = [{ accountId: "foreign", conversations: { "-100": true, "-100:topic:2": false } }];

test("retains Telegram posting restrictions through public replacement, reset and reopening", async ({
  store,
}) => {
  store.replace({ inheritedTelegramPostingRestrictions: rules });
  const initial = (await store.entry())!;
  const publicEntry = projectPublicSessionEntry(initial);
  expect(publicEntry).not.toHaveProperty("inheritedTelegramPostingRestrictions");
  expect(projectExecutionSessionEntry(initial).inheritedTelegramPostingRestrictions).toEqual(rules);
  expect(preserveSessionLineage(initial).inheritedTelegramPostingRestrictions).toEqual(rules);
  for (const next of [publicEntry, { ...publicEntry, inheritedTelegramPostingRestrictions: [] }]) {
    replaceSessionEntrySync(store.scope, { ...next, updatedAt: 2 });
    expect((await store.entry())?.inheritedTelegramPostingRestrictions).toEqual(rules);
  }
  for (const sessionId of ["original", "rotated"]) {
    await resetSessionEntryLifecycle({
      ...store.store,
      target: { canonicalKey: store.sessionKey, storeKeys: [store.sessionKey] },
      buildNextEntry: () => ({ sessionId, lifecycleRevision: `reset-${sessionId}`, updatedAt: 3 }),
    });
    expect(await store.entry()).toMatchObject({
      sessionId,
      inheritedTelegramPostingRestrictions: rules,
    });
  }
  await closeOpenClawAgentDatabasesAsync();
  closeOpenClawAgentDatabasesForTest();
  expect(await store.entry()).toMatchObject({
    sessionId: "rotated",
    inheritedTelegramPostingRestrictions: rules,
  });
  replaceSessionEntrySync(store.scope, {
    sessionId: "rotated",
    lifecycleRevision: "reset-rotated",
    updatedAt: 4,
    label: "ordinary bookkeeping",
  });
  expect(await store.entry()).toMatchObject({
    label: "ordinary bookkeeping",
    inheritedTelegramPostingRestrictions: rules,
  });
});
