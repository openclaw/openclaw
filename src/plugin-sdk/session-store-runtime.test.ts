import fs from "node:fs";
import path from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { clearRuntimeConfigSnapshot, setRuntimeConfigSnapshot } from "../config/io.js";
import {
  appendTranscriptEvent,
  assignSessionOwner,
  loadSessionEntry as loadInternalSessionEntry,
  patchSessionEntryCore as patchInternalSessionEntry,
  replaceSessionEntry as replaceInternalSessionEntry,
  replaceSessionEntrySync,
} from "../config/sessions/session-accessor.js";
import { observeSessionMaintenanceCompletion } from "../config/sessions/session-accessor.sqlite-maintenance-completion.test-support.js";
import { prepareSessionEntryReplacementDatabase } from "../config/sessions/session-accessor.sqlite-replacement-worker.js";
import type * as ConfigSessionTypes from "../config/sessions/types.js";
import { resolveGatewaySessionDisplayName } from "../gateway/session-utils-display.js";
import { captureOpenClawAgentDatabaseExecution } from "../state/openclaw-agent-execution.js";
import { resolveOpenClawStateSqlitePath } from "../state/openclaw-state-db.paths.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { useSessionStoreTempDirs } from "../test-utils/session-state-cleanup.js";
import { sessionDeliveryOrigin } from "../utils/delivery-context.read.js";
import { normalizeSessionDeliveryState } from "../utils/delivery-context.shared.js";
import {
  applySessionEntryPatch,
  cleanupSessionLifecycleArtifacts,
  deleteSessionEntry,
  getSessionEntry,
  getSessionEntryAsync,
  listSessionEntries,
  patchSessionEntry,
  prepareSessionEntryPatch,
  readSessionUpdatedAt,
  recordSessionMetaFromInbound,
  resolveSessionStoreBackupPaths,
  updateLastRoute,
  updateSessionStoreEntry,
  upsertSessionEntry,
  type SessionEntry,
} from "./session-store-runtime.js";

type InternalSessionEntry = ConfigSessionTypes.InternalSessionEntry;

const DAY_MS = 24 * 60 * 60 * 1000;
const sessionEntryKeepsResumeMarkerPrivate: "resumeAfterRestart" extends keyof SessionEntry
  ? false
  : true = true;
const configSessionEntryKeepsResumeMarkerPrivate: "resumeAfterRestart" extends keyof ConfigSessionTypes.SessionEntry
  ? false
  : true = true;
void sessionEntryKeepsResumeMarkerPrivate;
void configSessionEntryKeepsResumeMarkerPrivate;

const sessionDirs = useSessionStoreTempDirs(afterAll, "openclaw-sdk-session-store-");

describe("session-store-runtime", () => {
  let tempDir: string;
  let storePath: string;

  beforeEach(() => {
    tempDir = sessionDirs.make();
    storePath = path.join(tempDir, "sessions.json");
  });

  async function seedSessionEntry(sessionKey: string, entry: SessionEntry): Promise<void> {
    await patchInternalSessionEntry({ agentId: "main", sessionKey, storePath }, () => entry, {
      fallbackEntry: entry,
      replaceEntry: true,
      skipMaintenance: true,
    });
  }

  async function seedMarkedSession(
    sessionKey: string,
    sessionId: string,
    targetStorePath = storePath,
  ) {
    const entry: InternalSessionEntry = {
      sessionId,
      updatedAt: 10,
    };
    await replaceInternalSessionEntry(
      { agentId: "main", sessionKey, storePath: targetStorePath },
      entry,
    );
    await patchInternalSessionEntry(
      { agentId: "main", sessionKey, storePath: targetStorePath },
      () => ({ resumeAfterRestart: {} }),
      { skipMaintenance: true },
    );
    expect(
      loadInternalSessionEntry({ sessionKey, storePath: targetStorePath })?.resumeAfterRestart,
    ).toEqual({});
  }

  function assignOwner(sessionKey: string): void {
    const actor = { id: "profile-owner", type: "human" as const };
    assignSessionOwner({ sessionKey, storePath }, { assignedBy: actor, owner: actor });
  }

  function expectResumeMarkerCleared(params: {
    sessionId: string;
    sessionKey: string;
    storePath: string;
  }): void {
    const entry = loadInternalSessionEntry({
      sessionKey: params.sessionKey,
      storePath: params.storePath,
    });
    expect(entry).toMatchObject({ sessionId: params.sessionId });
    expect(entry?.resumeAfterRestart).toBeUndefined();
  }

  it("keeps the public session read shape while using accessor-backed exports", async () => {
    const sessionKey = "agent:main:main";
    await upsertSessionEntry({
      sessionKey,
      storePath,
      entry: {
        model: "gpt-5.5",
        sessionId: "session-1",
        updatedAt: 10,
      },
    });

    expect(getSessionEntry({ sessionKey, storePath })).toMatchObject({
      model: "gpt-5.5",
      sessionId: "session-1",
      updatedAt: 10,
    });
    expect(readSessionUpdatedAt({ sessionKey, storePath })).toEqual(expect.any(Number));
    expect(listSessionEntries({ storePath })).toEqual([
      {
        sessionKey,
        entry: expect.objectContaining({
          model: "gpt-5.5",
          sessionId: "session-1",
          updatedAt: 10,
        }),
      },
    ]);
    const detachedEntry = getSessionEntry({ sessionKey, storePath })!;
    detachedEntry.model = "mutated";
    expect(getSessionEntry({ sessionKey, storePath })?.model).toBe("gpt-5.5");
    expect(detachedEntry.sessionFile).toBeUndefined();

    await upsertSessionEntry({
      sessionKey,
      storePath,
      entry: {
        sessionId: "session-1",
        updatedAt: 20,
      },
    });
    expect(getSessionEntry({ sessionKey, storePath })?.model).toBeUndefined();
  });

  it("keeps the public entry mutation signature while delegating to the seam", async () => {
    const sessionKey = "agent:main:main";

    await expect(
      updateSessionStoreEntry({
        sessionKey,
        storePath,
        update: () => ({ model: "gpt-5.5" }),
      }),
    ).resolves.toBeNull();

    await upsertSessionEntry({
      sessionKey,
      storePath,
      entry: {
        sessionId: "session-1",
        updatedAt: 10,
      },
    });

    const beforePatch = getSessionEntry({ sessionKey, storePath });
    await expect(
      patchSessionEntry({
        sessionKey,
        storePath,
        preserveActivity: true,
        update: (_entry, context) => ({
          providerOverride: context.existingEntry ? "openai" : "missing",
          updatedAt: 20,
        }),
      }),
    ).resolves.toMatchObject({
      providerOverride: "openai",
      sessionId: "session-1",
      updatedAt: beforePatch?.updatedAt,
    });

    await expect(
      updateSessionStoreEntry({
        sessionKey,
        storePath,
        update: () => ({ model: "gpt-5.5" }),
      }),
    ).resolves.toMatchObject({
      model: "gpt-5.5",
      providerOverride: "openai",
      sessionId: "session-1",
    });
  });

  it("hides the shutdown resume marker and preserves it across public mutations", async () => {
    const sessionKey = "agent:main:resume-owned";
    await seedMarkedSession(sessionKey, "session-resume");

    expect(getSessionEntry({ sessionKey, storePath })).not.toHaveProperty("resumeAfterRestart");
    expect(listSessionEntries({ storePath })[0]?.entry).not.toHaveProperty("resumeAfterRestart");

    const attemptedMarkerClear = { model: "gpt-5.6", resumeAfterRestart: undefined };
    for (const mutate of [patchSessionEntry, updateSessionStoreEntry]) {
      await mutate({ sessionKey, storePath, update: () => attemptedMarkerClear });
      expect(loadInternalSessionEntry({ sessionKey, storePath })).toMatchObject({
        resumeAfterRestart: {},
        model: "gpt-5.6",
      });
    }

    await upsertSessionEntry({
      sessionKey,
      storePath,
      entry: { sessionId: "session-resume", updatedAt: 20 },
    });
    expect(loadInternalSessionEntry({ sessionKey, storePath })).toMatchObject({
      resumeAfterRestart: {},
      sessionId: "session-resume",
      updatedAt: 20,
    });
    expect(loadInternalSessionEntry({ sessionKey, storePath })?.model).toBeUndefined();
  });

  it("clears the shutdown resume marker when public replacements change session identity", async () => {
    const patchKey = "agent:main:telegram:direct:patch-rotation";
    const upsertKey = "agent:main:telegram:direct:upsert-rotation";
    const upsertStorePath = path.join(tempDir, "upsert-sessions.json");
    await seedMarkedSession(patchKey, "patch-before");
    await seedMarkedSession(upsertKey, "upsert-before", upsertStorePath);

    await patchSessionEntry({
      replaceEntry: true,
      sessionKey: patchKey,
      storePath,
      update: () => ({ sessionId: "patch-after", updatedAt: 20 }),
    });
    await upsertSessionEntry({
      entry: {
        sessionId: "upsert-after",
        updatedAt: 20,
      },
      sessionKey: upsertKey,
      storePath: upsertStorePath,
    });

    expectResumeMarkerCleared({ sessionId: "patch-after", sessionKey: patchKey, storePath });
    expectResumeMarkerCleared({
      sessionId: "upsert-after",
      sessionKey: upsertKey,
      storePath: upsertStorePath,
    });
  });

  it("clears the shutdown resume marker when public patches change session identity", async () => {
    const patchKey = "agent:main:telegram:direct:patch-rotation";
    const updateKey = "agent:main:telegram:direct:update-rotation";
    const updateStorePath = path.join(tempDir, "update-patch-sessions.json");
    await seedMarkedSession(patchKey, "patch-before");
    await seedMarkedSession(updateKey, "update-before", updateStorePath);

    await patchSessionEntry({
      sessionKey: patchKey,
      skipMaintenance: true,
      storePath,
      update: () => ({ sessionId: "patch-after", updatedAt: 20 }),
    });
    await updateSessionStoreEntry({
      sessionKey: updateKey,
      skipMaintenance: true,
      storePath: updateStorePath,
      update: () => ({ sessionId: "update-after", updatedAt: 20 }),
    });

    expectResumeMarkerCleared({ sessionId: "patch-after", sessionKey: patchKey, storePath });
    expectResumeMarkerCleared({
      sessionId: "update-after",
      sessionKey: updateKey,
      storePath: updateStorePath,
    });
  });

  it.each([
    { pruneAfterMs: 7 * DAY_MS, archivedAt: expect.any(Number) },
    { pruneAfterMs: 0, archivedAt: undefined },
  ])(
    "applies age retention $pruneAfterMs through entry patches",
    async ({ pruneAfterMs, archivedAt }) => {
      const staleSessionKey = "agent:main:stale";
      const activeSessionKey = "agent:main:active";
      const now = Date.now();
      const staleEntry = { sessionId: "session-stale", updatedAt: now - 8 * DAY_MS };
      await seedSessionEntry(staleSessionKey, staleEntry);
      await seedSessionEntry(activeSessionKey, { sessionId: "session-active", updatedAt: now });
      assignOwner(staleSessionKey);

      const done = observeSessionMaintenanceCompletion(path.join(tempDir, "openclaw-agent.sqlite"));
      await patchSessionEntry({
        sessionKey: activeSessionKey,
        storePath,
        maintenanceConfig: {
          mode: "enforce",
          pruneAfterMs,
          modelRunPruneAfterMs: DAY_MS,
          maxEntries: 100,
          resetArchiveRetentionMs: 7 * DAY_MS,
          maxDiskBytes: null,
          highWaterBytes: null,
        },
        update: () => ({ model: "gpt-5.5" }),
      });

      await done;
      const retainedEntry = getSessionEntry({ sessionKey: staleSessionKey, storePath });
      expect(retainedEntry?.archivedAt).toEqual(archivedAt);
      expect(retainedEntry).toMatchObject(staleEntry);
      const activeEntry = getSessionEntry({ sessionKey: activeSessionKey, storePath });
      expect(activeEntry).toMatchObject({ sessionId: "session-active", model: "gpt-5.5" });
      expect(activeEntry?.archivedAt).toBeUndefined();
    },
  );

  it.each([
    ["context", "telegram:456", true],
    ["partial", "telegram:456", false],
    ["unknown", "telegram:456", false],
    ["origin", "telegram:456", true],
    ["inbound", "telegram:456", true],
    ["qualified", "telegram:456:topic:77", true],
    ["qualified-context", "telegram:456:topic:77", true],
    ["qualified-short", "456:77", true],
    ["mismatched", "telegram:456:topic:88", false],
    ["inbox", "telegram:456:direct-topic:77", false],
  ] as const)(
    "keeps a legacy %s title bound to the original account after routing changes",
    async (source, to, attributed) => {
      const scope = { sessionKey: "agent:main:main:thread:456:77", storePath };
      const latest = { ...scope, readConsistency: "latest" } as const;
      const original = {
        channel: "telegram",
        accountId: "alerts",
        to,
        threadId: "77",
      };
      const delivery = normalizeSessionDeliveryState({ context: original });
      if (delivery.kind !== "external") {
        throw new Error("Expected an external delivery");
      }
      if (source === "context" || source === "qualified-context") {
        delivery.origin = { provider: "telegram", chatType: "direct" };
      } else if (source === "partial") {
        delete delivery.origin.accountId;
      }
      await seedSessionEntry(scope.sessionKey, {
        sessionId: "shared-topic",
        updatedAt: Date.now(),
        topicName: "Budget",
        displayName: "Budget",
        delivery: source === "unknown" ? { kind: "none" } : delivery,
      });
      const read = (accountId: string) =>
        getSessionEntryAsync({
          ...latest,
          threadTitleFor: { channel: "telegram", accountId, peerId: "456", threadId: "77" },
        });
      expect((await read("alerts"))?.topicName).toBe(attributed ? "Budget" : undefined);
      const inbound = {
        Provider: "telegram",
        From: "telegram:direct:456",
        To: "telegram:456",
        MessageThreadId: original.threadId,
      };
      if (source === "inbound") {
        await recordSessionMetaFromInbound({ ...scope, ctx: { ...inbound, AccountId: "work" } });
      } else {
        await updateLastRoute({ ...scope, ...original, accountId: "work", createIfMissing: false });
      }
      const switched = await read("work");
      expect(switched?.delivery).toMatchObject({ context: { accountId: "work" } });
      expect(switched?.topicName).toBeUndefined();
      expect(switched?.displayName).toBeUndefined();
      expect((await read("alerts"))?.topicName).toBe(attributed ? "Budget" : undefined);
      const rename = (accountId: string, name: string) =>
        recordSessionMetaFromInbound({
          ...scope,
          keepDeliveryRoute: true,
          createIfMissing: false,
          ctx: {
            ChatType: "direct",
            ...inbound,
            ThreadLabelSource: "explicit",
            AccountId: accountId,
            ThreadLabel: name,
          },
        });
      await rename("work", "Other conversation");
      const current = await getSessionEntryAsync(latest);
      const exactDelivery = source !== "mismatched" && source !== "inbox";
      expect(current?.topicName).toBe(exactDelivery ? "Other conversation" : "Budget");
      expect((await read("work"))?.topicName).toBe(
        exactDelivery ? "Other conversation" : undefined,
      );
      expect(current?.delivery).toEqual(switched?.delivery);
      expect(current?.updatedAt).toBe(switched?.updatedAt);
      if (exactDelivery && !attributed) {
        expect(loadInternalSessionEntry(scope)?.otherThreadTitles).toEqual({
          unattributed: { topicName: "Budget" },
        });
      }
      expect((await read("alerts"))?.topicName).toBe(attributed ? "Budget" : undefined);
      await rename("alerts", "Updated budget");
      expect(await getSessionEntryAsync(latest)).toEqual(current);
      expect((await read("alerts"))?.topicName).toBe(attributed ? "Updated budget" : undefined);
    },
  );

  it.each(["entry", "origin"])(
    "drops omitted group titles on replacement only when the group is identified by %s",
    async (source) => {
      const scope = { sessionKey: "agent:main:telegram:group:-1001:topic:42", storePath };
      const replacement = {
        sessionId: "group-title",
        updatedAt: Date.now(),
        ...(source === "entry"
          ? { chatType: "group" as const }
          : {
              delivery: normalizeSessionDeliveryState({
                origin: {
                  provider: "telegram",
                  chatType: "group",
                  to: "telegram:-1001",
                  threadId: 42,
                },
              }),
            }),
      };
      const title = { topicName: "Builds", displayName: "Release group" };
      await seedSessionEntry(scope.sessionKey, { ...replacement, ...title });
      const updated = await applySessionEntryPatch({ ...scope, patch: { label: "Weekly" } });
      expect(updated).toMatchObject({ ...title, label: "Weekly" });
      await upsertSessionEntry({ ...scope, entry: replacement });
      const saved = await getSessionEntryAsync({ ...scope, readConsistency: "latest" });
      expect(saved?.sessionId).toBe(replacement.sessionId);
      expect(saved?.topicName).toBeUndefined();
      expect(saved?.displayName).toBeUndefined();
      expect(saved?.label).toBeUndefined();
    },
  );

  it("accepts explicit group topic edits and clears through public patches", async () => {
    const scope = { sessionKey: "agent:main:telegram:group:-1001:topic:42", storePath };
    await seedSessionEntry(scope.sessionKey, {
      sessionId: "group-title",
      updatedAt: Date.now(),
      chatType: "group",
      topicName: "Builds",
    });
    const changed = await applySessionEntryPatch({ ...scope, patch: { topicName: "Releases" } });
    expect.soft(changed?.topicName).toBe("Releases");
    expect.soft(changed?.topicNameRoute).toBeUndefined();
    expect.soft(changed?.topicNameSource).toBeUndefined();
    const cleared = await prepareSessionEntryPatch({
      ...scope,
      prepare: () => ({ topicName: undefined }),
    });
    expect.soft(cleared?.topicName).toBeUndefined();
    expect(
      (await getSessionEntryAsync({ ...scope, readConsistency: "latest" }))?.topicName,
    ).toBeUndefined();
  });

  it.each([
    { legacy: false, title: undefined, displayName: "Budget" },
    { legacy: true, title: undefined, displayName: "Budget" },
    { legacy: false, title: "Forecast", displayName: "Budget" },
    { legacy: false, title: "Forecast", displayName: "Local label" },
  ])(
    "updates private topic mirrors on partial SDK writes ($legacy, $title, $displayName)",
    async ({ legacy, title, displayName }) => {
      const scope = { sessionKey: "agent:main:main:thread:456:77", storePath };
      const read = (accountId: string) =>
        getSessionEntryAsync({
          ...scope,
          readConsistency: "latest",
          threadTitleFor: { channel: "telegram", accountId, peerId: "456", threadId: 77 },
        });
      if (legacy) {
        await seedMirroredTopic(scope.sessionKey);
      } else {
        await recordSessionMetaFromInbound({
          ...scope,
          ctx: {
            Provider: "telegram",
            AccountId: "alerts",
            From: "telegram:direct:456",
            To: "telegram:456",
            ChatType: "direct",
            MessageThreadId: 77,
            ThreadLabel: "Budget",
            ThreadLabelSource: "explicit",
            ConversationLabel: "Taylor",
          },
        });
        await applySessionEntryPatch({ ...scope, patch: { displayName } });
      }
      const before = await read("alerts");
      expect(before?.topicName).toBe("Budget");
      expect(before?.displayName).toBe(displayName);
      await applySessionEntryPatch({ ...scope, patch: { topicName: title } });
      const owner = await read("alerts");
      const other = await read("work");
      const local = displayName === "Local label" ? displayName : undefined;
      expect.soft(owner?.topicName).toBe(title);
      expect.soft(owner?.topicNameSource).toBe(title ? "explicit" : undefined);
      expect.soft(owner?.topicNameRoute).toBe(title ? before?.topicNameRoute : undefined);
      expect.soft(owner?.displayName).toBe(local ?? title);
      expect.soft(other?.topicName).toBeUndefined();
      expect.soft(other?.displayName).toBe(local);
      expect.soft(sessionDeliveryOrigin(other)?.label).toBe(legacy ? undefined : "Taylor");
      expect.soft(resolveGatewaySessionDisplayName(scope.sessionKey, other)).not.toBe("Budget");
    },
  );

  it("leaves the saved topic untouched when an SDK updater declines the write", async () => {
    const scope = { sessionKey: "agent:main:main:thread:456:77", storePath };
    await seedMirroredTopic(scope.sessionKey);
    const before = loadInternalSessionEntry(scope);
    expect(before?.topicName).toBe("Budget");
    await patchSessionEntry({ ...scope, update: () => null });
    await patchSessionEntry({ ...scope, update: () => Promise.resolve(null) });
    await prepareSessionEntryPatch({ ...scope, prepare: () => null });
    await updateSessionStoreEntry({ ...scope, update: () => null });
    expect(loadInternalSessionEntry(scope)).toEqual(before);
  });

  it.each(["active", "scoped"] as const)(
    "ignores source edits from an untitled SDK view after a manual rename via %s",
    async (view) => {
      const scope = { sessionKey: "agent:main:main:thread:456:77", storePath };
      await seedMirroredTopic(scope.sessionKey);
      const read = () =>
        getSessionEntryAsync({
          ...scope,
          readConsistency: "latest",
          ...(view === "scoped"
            ? {
                threadTitleFor: {
                  channel: "telegram",
                  accountId: "alerts",
                  peerId: "456",
                  threadId: 77,
                },
              }
            : {}),
        });
      await applySessionEntryPatch({ ...scope, patch: { topicName: undefined } });
      const blank = await read();
      if (!blank || blank.topicName) {
        throw new Error("Expected a scoped untitled topic");
      }
      if (view === "scoped") {
        expect(blank.topicNameSnapshot?.requestedRoute).toBeTruthy();
      }
      await applySessionEntryPatch({ ...scope, patch: { topicName: "Forecast" } });
      await upsertSessionEntry({
        ...scope,
        entry: { ...blank, topicNameSource: "automatic", label: "Planning" },
      });
      expect(await read()).toMatchObject({
        topicName: "Forecast",
        topicNameSource: "explicit",
        label: "Planning",
      });
    },
  );

  it.each(["apply", "prepare", "patch", "replace"] as const)(
    "does not store a standalone source for a cleared private title via %s",
    async (operation) => {
      const scope = { sessionKey: "agent:main:main:thread:456:77", storePath };
      await seedMirroredTopic(scope.sessionKey);
      await applySessionEntryPatch({ ...scope, patch: { topicName: undefined } });
      const source = { topicNameSource: "explicit" } as const;
      if (operation === "apply") {
        await applySessionEntryPatch({ ...scope, patch: source });
      } else if (operation === "prepare") {
        await prepareSessionEntryPatch({ ...scope, prepare: () => source });
      } else if (operation === "patch") {
        await patchSessionEntry({ ...scope, update: () => source });
      } else {
        await upsertSessionEntry({
          ...scope,
          entry: { sessionId: "next-generation", updatedAt: Date.now(), ...source },
        });
      }
      const current = loadInternalSessionEntry(scope);
      expect(current?.topicName).toBeUndefined();
      expect.soft(current?.topicNameSource).toBeUndefined();
      for (const accountId of ["alerts", "work"]) {
        const view = await getSessionEntryAsync({
          ...scope,
          readConsistency: "latest",
          threadTitleFor: { channel: "telegram", accountId, peerId: "456", threadId: 77 },
        });
        expect(view).toBeDefined();
        expect.soft(view?.topicName).toBeUndefined();
        expect.soft(view?.topicNameSource).toBeUndefined();
      }
    },
  );

  const topicWrites = ["apply", "prepare", "upsert", "patch"] as const;
  function topicWriter(
    scope: { sessionKey: string; storePath: string },
    operation: (typeof topicWrites)[number],
  ) {
    return async (entry: SessionEntry, replaceEntry = false) => {
      if (operation === "upsert") {
        await upsertSessionEntry({ ...scope, entry });
      } else if (operation === "apply") {
        await applySessionEntryPatch({ ...scope, patch: entry, replaceEntry });
      } else if (operation === "prepare") {
        await prepareSessionEntryPatch({ ...scope, prepare: () => entry, replaceEntry });
      } else {
        await patchSessionEntry({ ...scope, update: () => entry, replaceEntry });
      }
    };
  }

  async function seededPrivateTopic() {
    const scope = { sessionKey: "agent:main:main:thread:456:77", storePath };
    await seedMirroredTopic(scope.sessionKey);
    await applySessionEntryPatch({
      ...scope,
      patch: { topicName: "Budget", topicNameSource: "automatic" },
    });
    const read = async (accountId: string) => {
      const entry = await getSessionEntryAsync({
        ...scope,
        readConsistency: "latest",
        threadTitleFor: { channel: "telegram", accountId, peerId: "456", threadId: 77 },
      });
      if (!entry) {
        throw new Error("Missing saved topic");
      }
      return entry;
    };
    return { scope, read };
  }

  it.each(topicWrites)(
    "keeps the first offline private title explicit and unassigned via %s",
    async (operation) => {
      const scope = { sessionKey: "agent:main:main:thread:456:77", storePath };
      const entry = { sessionId: "offline", updatedAt: Date.now(), chatType: "direct" } as const;
      await seedSessionEntry(scope.sessionKey, entry);
      if (operation === "apply") {
        await applySessionEntryPatch({ ...scope, patch: { topicName: "New Thread" } });
      } else {
        await topicWriter(scope, operation)({ ...entry, topicName: "New Thread" });
      }
      expect.soft(loadInternalSessionEntry(scope)).toMatchObject({
        topicName: "New Thread",
        topicNameSource: "explicit",
        topicNameRoute: null,
      });
      const other = await getSessionEntryAsync({
        ...scope,
        readConsistency: "latest",
        threadTitleFor: { channel: "telegram", accountId: "work", peerId: "456", threadId: 77 },
      });
      expect(other).toBeDefined();
      expect.soft(other?.topicName).toBeUndefined();
      await topicWriter(
        scope,
        operation,
      )({
        ...entry,
        topicName: "Placeholder",
        topicNameSource: "automatic",
      });
      expect.soft(loadInternalSessionEntry(scope)?.topicNameSource).toBe("automatic");
    },
  );

  it.each(topicWrites)(
    "keeps private title ownership across generation changes via %s",
    async (operation) => {
      const { scope, read } = await seededPrivateTopic();
      const write = topicWriter(scope, operation);
      const delivery = normalizeSessionDeliveryState({
        context: { channel: "telegram", accountId: "work", to: "telegram:456", threadId: "77" },
      });
      await write({
        sessionId: "next-private",
        updatedAt: Date.now(),
        delivery,
        topicName: "New Thread",
      });
      const work = await read("work");
      expect.soft(work).toMatchObject({ topicName: "New Thread", topicNameSource: "explicit" });
      expect
        .soft(await read("alerts"))
        .toMatchObject({ topicName: "Budget", topicNameSource: "automatic" });
      await write({ ...work, lifecycleRevision: "second", topicName: undefined });
      await write({ ...work, lifecycleRevision: "third", label: "Planning" });
      const cleared = await read("work");
      expect.soft(cleared.label).toBe("Planning");
      expect.soft(cleared.topicName).toBeUndefined();
      expect.soft(cleared.topicNameSource).toBeUndefined();
      expect.soft((await read("alerts")).topicName).toBe("Budget");
    },
  );

  it.each(topicWrites)(
    "selects a title owner when delivery is omitted via %s",
    async (operation) => {
      const { scope, read } = await seededPrivateTopic();
      const write = topicWriter(scope, operation);
      const entry = { sessionId: "offline", updatedAt: Date.now(), topicName: "Offline" };
      await write(entry);
      const saved = loadInternalSessionEntry(scope);
      expect.soft(saved).toMatchObject({ topicName: "Offline", topicNameSource: "explicit" });
      if (operation === "upsert") {
        expect.soft(saved?.topicNameRoute).toBeNull();
        expect.soft((await read("alerts")).topicName).toBe("Budget");
      } else {
        expect.soft((await read("alerts")).topicName).toBe("Offline");
        await write({ ...entry, sessionId: "replacement", topicName: "Unassigned" }, true);
        expect.soft(loadInternalSessionEntry(scope)?.topicNameRoute).toBeNull();
        expect.soft((await read("alerts")).topicName).toBe("Offline");
      }
      expect.soft((await read("work")).topicName).toBeUndefined();
    },
  );

  it.each(topicWrites)(
    "accepts a changed title in a copied SDK entry without reviving stale titles via %s",
    async (operation) => {
      const scope = { sessionKey: "agent:main:main:thread:456:77", storePath };
      const read = async () => {
        const entry = await getSessionEntryAsync({ ...scope, readConsistency: "latest" });
        if (!entry) {
          throw new Error("Missing saved topic");
        }
        return entry;
      };
      const write = topicWriter(scope, operation);
      await seedMirroredTopic(scope.sessionKey);
      const before = await read();
      expect(before.topicNameSnapshot?.name).toBe("Budget");
      await write({ ...before, topicName: "Forecast" });
      const renamed = await read();
      expect.soft(renamed).toMatchObject({
        topicName: "Forecast",
        topicNameSource: "explicit",
        topicNameRoute: before.topicNameRoute,
        displayName: "Forecast",
      });
      expect.soft(loadInternalSessionEntry(scope)).not.toHaveProperty("topicNameSnapshot");
      await write({ ...before, label: "Planning" });
      expect.soft(await read()).toMatchObject({ topicName: "Forecast", label: "Planning" });
      await write({ ...structuredClone(renamed), topicName: undefined });
      await write({ ...renamed, label: "Review" });
      const cleared = await read();
      expect.soft(cleared.label).toBe("Review");
      expect.soft(cleared.topicName).toBeUndefined();
      expect.soft(cleared.displayName).toBeUndefined();
      expect.soft(cleared.topicNameSource).toBeUndefined();
      expect.soft(cleared.topicNameSnapshot).toMatchObject({ name: undefined, source: undefined });
      expect.soft(loadInternalSessionEntry(scope)).not.toHaveProperty("topicNameSnapshot");
    },
  );

  it.each(["Forecast", undefined])(
    "scopes edits on an untitled SDK view with value %s",
    async (topicName) => {
      const scope = { sessionKey: "agent:main:main:thread:456:77", storePath };
      await seedMirroredTopic(scope.sessionKey);
      const read = (accountId: string) =>
        getSessionEntryAsync({
          ...scope,
          readConsistency: "latest",
          threadTitleFor: { channel: "telegram", accountId, peerId: "456", threadId: 77 },
        });
      const empty = await read("work");
      const invalid = await read("");
      if (!empty || !invalid) {
        throw new Error("Missing scoped views");
      }
      await upsertSessionEntry({ ...scope, entry: { ...empty, label: "Planning" } });
      expect(await read("alerts")).toMatchObject({ topicName: "Budget", label: "Planning" });
      for (const view of [empty, invalid]) {
        await expect(
          upsertSessionEntry({ ...scope, entry: { ...view, topicName } }),
        ).rejects.toThrow("Select the requested topic");
        await expect(
          applySessionEntryPatch({ ...scope, patch: { ...view, delivery: undefined, topicName } }),
        ).rejects.toThrow("Select the requested topic");
      }
      const delivery = normalizeSessionDeliveryState({
        context: { channel: "telegram", accountId: "work", to: "telegram:456", threadId: "77" },
      });
      await upsertSessionEntry({ ...scope, entry: { ...empty, delivery, topicName } });
      expect((await read("work"))?.topicName).toBe(topicName);
      expect((await read("alerts"))?.topicName).toBe("Budget");
      expect(loadInternalSessionEntry(scope)).not.toHaveProperty("topicNameSnapshot");
    },
  );

  it.each(topicWrites)(
    "keeps a newer name or clear during a copied source edit via %s",
    async (operation) => {
      const scope = { sessionKey: "agent:main:main:thread:456:77", storePath };
      await seedMirroredTopic(scope.sessionKey);
      const read = () => getSessionEntryAsync({ ...scope, readConsistency: "latest" });
      await applySessionEntryPatch({
        ...scope,
        patch: { topicName: "Budget", topicNameSource: "automatic" },
      });
      const before = await read();
      if (!before) {
        throw new Error("Missing saved topic");
      }
      const entry = { ...before, topicNameSource: "explicit", label: "Planning" } as const;
      const write = topicWriter(scope, operation);
      await applySessionEntryPatch({
        ...scope,
        patch: { topicName: "Forecast", topicNameSource: "automatic" },
      });
      await write(entry);
      expect.soft(await read()).toMatchObject({
        topicName: "Forecast",
        topicNameSource: "automatic",
        topicNameRoute: before.topicNameRoute,
        displayName: "Forecast",
        label: "Planning",
      });
      await applySessionEntryPatch({ ...scope, patch: { topicName: undefined } });
      await write(entry);
      const cleared = await read();
      expect.soft(cleared?.topicName).toBeUndefined();
      expect.soft(cleared?.topicNameSource).toBeUndefined();
      expect.soft(cleared?.displayName).toBeUndefined();
      expect.soft(cleared?.label).toBe("Planning");
      expect(loadInternalSessionEntry(scope)).not.toHaveProperty("editCopiedTitleSource");
    },
  );

  it.each(["automatic", "explicit"] as const)(
    "preserves source changes when copying an unchanged title from %s",
    async (source) => {
      const scope = { sessionKey: "agent:main:main:thread:456:77", storePath };
      await seedMirroredTopic(scope.sessionKey);
      await applySessionEntryPatch({
        ...scope,
        patch: { topicName: "New Thread", topicNameSource: source },
      });
      const read = () => getSessionEntryAsync({ ...scope, readConsistency: "latest" });
      const view = await read();
      if (!view) {
        throw new Error("Missing saved topic");
      }
      const next = source === "automatic" ? "explicit" : "automatic";
      await upsertSessionEntry({ ...scope, entry: { ...view, topicNameSource: next } });
      expect(await read()).toMatchObject({ topicName: "New Thread", topicNameSource: next });
      await upsertSessionEntry({ ...scope, entry: { ...view, label: "Planning" } });
      expect(await read()).toMatchObject({
        topicName: "New Thread",
        topicNameSource: next,
        label: "Planning",
      });
    },
  );

  it.each(topicWrites)(
    "applies a copied source to the selected saved title via %s",
    async (operation) => {
      const scope = { sessionKey: "agent:main:main:thread:456:77", storePath };
      await seedMirroredTopic(scope.sessionKey);
      const read = (accountId: string) =>
        getSessionEntryAsync({
          ...scope,
          readConsistency: "latest",
          threadTitleFor: { channel: "telegram", accountId, peerId: "456", threadId: 77 },
        });
      const delivery = (accountId: string) =>
        normalizeSessionDeliveryState({
          context: { channel: "telegram", accountId, to: "telegram:456", threadId: "77" },
        });
      const work = delivery("work");
      const selectAlerts = () =>
        applySessionEntryPatch({ ...scope, patch: { delivery: delivery("alerts") } });
      await applySessionEntryPatch({
        ...scope,
        patch: { delivery: work, topicName: "Forecast", topicNameSource: "automatic" },
      });
      await selectAlerts();
      const parked = await read("work");
      if (!parked || parked.topicName !== "Forecast" || parked.topicNameSource !== "automatic") {
        throw new Error("Expected a saved automatic title");
      }
      const write = topicWriter(scope, operation);
      const confirmation = { ...parked, delivery: work, topicNameSource: "explicit" } as const;
      await write(confirmation);
      expect
        .soft(await read("work"))
        .toMatchObject({ topicName: "Forecast", topicNameSource: "explicit" });
      expect.soft((await read("alerts"))?.topicName).toBe("Budget");
      await applySessionEntryPatch({
        ...scope,
        patch: { topicName: "Next month", topicNameSource: "automatic" },
      });
      await selectAlerts();
      await write(confirmation);
      expect(await read("work")).toMatchObject({
        topicName: "Next month",
        topicNameSource: "automatic",
      });
      expect((await read("alerts"))?.topicName).toBe("Budget");
    },
  );

  it("keeps SDK title copies scoped when reading another bot on the same thread", async () => {
    const scope = { sessionKey: "agent:main:main:thread:456:77", storePath };
    await seedMirroredTopic(scope.sessionKey);
    const read = (accountId: string) =>
      getSessionEntryAsync({
        ...scope,
        readConsistency: "latest",
        threadTitleFor: { channel: "telegram", accountId, peerId: "456", threadId: 77 },
      });
    const empty = await read("work");
    expect(empty).not.toHaveProperty("topicName");
    expect(empty?.topicNameSnapshot?.name).toBeUndefined();
    expect(empty?.topicNameSnapshot?.requestedRoute).toBeTruthy();
    await applySessionEntryPatch({
      ...scope,
      patch: {
        delivery: normalizeSessionDeliveryState({
          context: { channel: "telegram", accountId: "work", to: "telegram:456", threadId: "77" },
        }),
        topicName: "Forecast",
        topicNameSource: "automatic",
      },
    });
    const parked = await read("alerts");
    const current = await read("work");
    if (!parked || !current) {
      throw new Error("Missing private topics");
    }
    expect(parked.topicName).toBe("Budget");
    await expect(
      upsertSessionEntry({ ...scope, entry: { ...parked, topicName: "Mistake" } }),
    ).rejects.toThrow("Select the requested topic");
    await upsertSessionEntry({ ...scope, entry: { ...current, topicName: "New Thread" } });
    expect(await read("work")).toMatchObject({
      topicName: "New Thread",
      topicNameSource: "explicit",
    });
    expect((await read("alerts"))?.topicName).toBe("Budget");
  });

  it.each(["direct", "group"] as const)(
    "preserves deliberate upsert title edits and clears for %s sessions",
    async (chatType) => {
      const direct = chatType === "direct";
      const scope = {
        sessionKey: direct
          ? "agent:main:main:thread:456:77"
          : "agent:main:telegram:group:-1001:topic:77",
        storePath,
      };
      if (direct) {
        await seedMirroredTopic(scope.sessionKey);
      } else {
        await seedSessionEntry(scope.sessionKey, {
          sessionId: "group-title",
          updatedAt: 123,
          chatType,
          topicName: "Budget",
          displayName: "Budget",
        });
      }
      const read = () => getSessionEntryAsync({ ...scope, readConsistency: "latest" });
      const original = await read();
      if (!original) {
        throw new Error("Missing saved topic");
      }
      const { sessionId, updatedAt, delivery } = original;
      const write = (topicName: string | undefined) =>
        upsertSessionEntry({
          ...scope,
          entry: { sessionId, updatedAt, chatType, delivery, topicName },
        });
      await write("Forecast");
      const renamed = await read();
      expect.soft(renamed?.topicName).toBe("Forecast");
      if (direct) {
        expect.soft(renamed?.topicNameRoute).toBe(original.topicNameRoute);
        await upsertSessionEntry({ ...scope, entry: { ...original, label: "Planning" } });
        expect.soft(await read()).toMatchObject({ topicName: "Forecast", label: "Planning" });
      }
      await write(undefined);
      expect.soft((await read())?.topicName).toBeUndefined();
      if (direct && renamed) {
        await upsertSessionEntry({ ...scope, entry: { ...renamed, label: "Review" } });
        expect.soft((await read())?.topicName).toBeUndefined();
        expect.soft((await read())?.label).toBe("Review");
      }
    },
  );

  it.each(["apply", "prepare"])(
    "distinguishes a timestamped title edit from a saved title (%s)",
    async (write) => {
      const scope = { sessionKey: "agent:main:main:thread:456:77", storePath };
      const read = () => getSessionEntryAsync({ ...scope, readConsistency: "latest" });
      const update = (patch: Partial<SessionEntry>) =>
        write === "apply"
          ? applySessionEntryPatch({ ...scope, patch })
          : prepareSessionEntryPatch({ ...scope, prepare: () => patch });
      await seedMirroredTopic(scope.sessionKey);
      const original = await read();
      if (!original) {
        throw new Error("Missing legacy topic");
      }
      const identity = { sessionId: original.sessionId, updatedAt: original.updatedAt };
      await update({ ...identity, topicName: "Forecast" });
      const renamed = await read();
      expect.soft(renamed).toMatchObject({
        topicName: "Forecast",
        topicNameSource: "explicit",
        displayName: "Forecast",
      });
      expect.soft(renamed?.topicNameRoute).toBeTruthy();
      await update({ ...original, label: "Planning" });
      expect.soft(await read()).toMatchObject({ topicName: "Forecast", label: "Planning" });
      await update({ ...identity, topicName: undefined });
      expect.soft((await read())?.topicName).toBeUndefined();
      const replay = { ...renamed, label: "Review" };
      delete replay.delivery;
      await update(replay);
      const cleared = await read();
      expect(cleared?.label).toBe("Review");
      expect.soft(cleared?.topicName).toBeUndefined();
      expect.soft(cleared?.topicNameRoute).toBeUndefined();
      expect.soft(cleared?.displayName).toBeUndefined();
    },
  );

  it.each(["apply", "prepare"])(
    "applies timestamped delivery and title edits from %s while protecting copied titles",
    async (write) => {
      const scope = { sessionKey: "agent:main:main:thread:456:77", storePath };
      const latest = { ...scope, readConsistency: "latest" } as const;
      const read = (accountId: string) =>
        getSessionEntryAsync({
          ...latest,
          threadTitleFor: { channel: "telegram", accountId, peerId: "456", threadId: 77 },
        });
      const update = (patch: Partial<SessionEntry>) =>
        write === "apply"
          ? applySessionEntryPatch({ ...scope, patch })
          : prepareSessionEntryPatch({ ...scope, prepare: () => patch });
      await seedMirroredTopic(scope.sessionKey);
      const original = await read("alerts");
      if (!original) {
        throw new Error("Missing saved alerts topic");
      }
      const delivery = normalizeSessionDeliveryState({
        context: { channel: "telegram", accountId: "work", to: "telegram:456", threadId: "77" },
      });
      expect.soft(original.topicNameRoute).toBeTruthy();
      const { sessionId, updatedAt } = original;
      await update({ sessionId, updatedAt, delivery, topicName: "Forecast" });
      const renamed = await read("work");
      expect.soft(renamed).toMatchObject({ topicName: "Forecast", topicNameSource: "explicit" });
      expect.soft(renamed?.topicNameRoute).not.toBe(original.topicNameRoute);
      expect.soft((await read("alerts"))?.topicName).toBe("Budget");
      await update({ ...original, delivery, label: "Accounts" });
      const active = await getSessionEntryAsync(latest);
      expect.soft(active).toMatchObject({ topicName: "Forecast", label: "Accounts" });
      await update({ sessionId, updatedAt: active?.updatedAt, delivery, topicName: undefined });
      await update({ ...renamed, label: "Review" });
      const cleared = await getSessionEntryAsync(latest);
      expect.soft(cleared?.topicName).toBeUndefined();
      expect.soft(cleared?.displayName).toBeUndefined();
      expect.soft(cleared?.label).toBe("Review");
      expect.soft((await read("alerts"))?.topicName).toBe("Budget");
      await update({ ...original, label: "Restore" });
      expect.soft((await getSessionEntryAsync(latest))?.topicName).toBe("Budget");
      expect((await read("work"))?.topicName).toBeUndefined();
    },
  );

  it.each(["upsert", "apply", "prepare"] as const)(
    "keeps a cleared private title empty when replaying an older snapshot through %s",
    async (write) => {
      const scope = { sessionKey: "agent:main:main:thread:456:77", storePath };
      const latest = { ...scope, readConsistency: "latest" } as const;
      const legacy = write === "apply";
      if (legacy) {
        await seedMirroredTopic(scope.sessionKey);
      } else {
        await recordSessionMetaFromInbound({
          ...scope,
          ctx: {
            Provider: "telegram",
            AccountId: "alerts",
            From: "telegram:direct:456",
            To: "telegram:456",
            ChatType: "direct",
            MessageThreadId: 77,
            ThreadLabel: "Budget",
            ThreadLabelSource: "explicit",
            ConversationLabel: "Taylor",
          },
        });
        await applySessionEntryPatch({ ...scope, patch: { displayName: "Budget" } });
      }
      const saved = await getSessionEntryAsync(latest);
      if (!saved?.topicName) {
        throw new Error("Missing private title");
      }
      expect(Boolean(loadInternalSessionEntry(scope)?.topicNameRoute)).toBe(!legacy);
      expect(saved.topicNameRoute).toBeTruthy();
      const entry = { ...saved, label: "Quarterly review" };
      await applySessionEntryPatch({ ...scope, patch: { topicName: undefined } });
      if (write === "upsert") {
        await upsertSessionEntry({ ...scope, entry });
      } else if (write === "apply") {
        await applySessionEntryPatch({ ...scope, patch: entry });
      } else {
        await prepareSessionEntryPatch({ ...scope, prepare: () => entry });
      }
      const current = await getSessionEntryAsync(latest);
      expect.soft(current?.label).toBe(entry.label);
      expect.soft(current?.topicName).toBeUndefined();
      expect.soft(current?.topicNameSource).toBeUndefined();
      expect.soft(current?.topicNameRoute).toBeUndefined();
      expect.soft(current?.displayName).toBeUndefined();
      expect.soft(sessionDeliveryOrigin(current)?.label).toBe(legacy ? undefined : "Taylor");
    },
  );

  it.each(["apply", "prepare"])(
    "applies a partial title to the destination even when it matches the outgoing bot (%s)",
    async (write) => {
      const scope = { sessionKey: "agent:main:main:thread:456:77", storePath };
      const read = (accountId: string) =>
        getSessionEntryAsync({
          ...scope,
          readConsistency: "latest",
          threadTitleFor: { channel: "telegram", accountId, peerId: "456", threadId: 77 },
        });
      const select = (accountId: string) =>
        updateLastRoute({
          ...scope,
          channel: "telegram",
          to: "telegram:456",
          accountId,
          threadId: 77,
        });
      await seedMirroredTopic(scope.sessionKey);
      await select("work");
      await applySessionEntryPatch({ ...scope, patch: { topicName: "Forecast" } });
      const delivery = (await read("work"))?.delivery;
      expect(delivery).toMatchObject({ context: { accountId: "work" } });
      const assign = (topicName?: string) => {
        const patch = { delivery, topicName };
        return write === "apply"
          ? applySessionEntryPatch({ ...scope, patch })
          : prepareSessionEntryPatch({ ...scope, prepare: () => patch });
      };
      await select("alerts");
      expect((await read("alerts"))?.topicName).toBe("Budget");
      await assign("Budget");
      expect.soft(await read("work")).toMatchObject({
        topicName: "Budget",
        topicNameSource: "explicit",
      });
      await select("alerts");
      expect((await read("alerts"))?.topicName).toBe("Budget");
      await applySessionEntryPatch({ ...scope, patch: { topicName: undefined } });
      expect((await read("alerts"))?.topicName).toBeUndefined();
      await assign();
      for (const account of ["work", "alerts", "work"]) {
        await select(account);
        expect.soft((await read(account))?.topicName).toBeUndefined();
      }
    },
  );

  it.each(["apply", "prepare"])(
    "applies standalone topic name intent with %s",
    async (operation) => {
      const scope = { sessionKey: "agent:main:main:thread:456:77", storePath };
      await seedMirroredTopic(scope.sessionKey);
      const read = () => getSessionEntryAsync({ ...scope, readConsistency: "latest" });
      await applySessionEntryPatch({
        ...scope,
        patch: { topicName: "New Thread", topicNameSource: "automatic" },
      });
      const stale = await read();
      const other = await getSessionEntryAsync({
        ...scope,
        readConsistency: "latest",
        threadTitleFor: { channel: "telegram", accountId: "work", peerId: "456", threadId: 77 },
      });
      if (!stale || !other) {
        throw new Error("Missing topic views");
      }
      const patch = { topicNameSource: "explicit" } as const;
      if (operation === "apply") {
        await applySessionEntryPatch({ ...scope, patch });
      } else {
        await prepareSessionEntryPatch({ ...scope, prepare: () => patch });
      }
      const title = {
        topicName: "New Thread",
        topicNameSource: "explicit",
        topicNameRoute: stale.topicNameRoute,
      };
      expect.soft(await read()).toMatchObject(title);
      await applySessionEntryPatch({ ...scope, patch: { ...stale, label: "Planning" } });
      await expect(
        applySessionEntryPatch({ ...scope, patch: { ...other, topicNameSource: "automatic" } }),
      ).rejects.toThrow("Select the requested topic");
      expect(await read()).toMatchObject({ ...title, label: "Planning" });
    },
  );

  it("records a deliberate placeholder title as explicit and respects a supplied source", async () => {
    const scope = { sessionKey: "agent:main:main:thread:456:77", storePath };
    await seedMirroredTopic(scope.sessionKey);
    const renamed = await applySessionEntryPatch({ ...scope, patch: { topicName: "New Thread" } });
    expect.soft(renamed).toMatchObject({ topicName: "New Thread", topicNameSource: "explicit" });
    const provisional = await applySessionEntryPatch({
      ...scope,
      patch: { topicName: "New Thread", topicNameSource: "automatic" },
    });
    expect(provisional?.topicNameSource).toBe("automatic");
    await applySessionEntryPatch({ ...scope, patch: { topicName: "New Thread" } });
    const saved = await getSessionEntryAsync({ ...scope, readConsistency: "latest" });
    expect(saved).toMatchObject({ topicName: "New Thread", topicNameSource: "explicit" });
  });

  it.each([
    { write: "apply", named: false },
    { write: "prepare", named: false },
    { write: "apply", named: true },
    { write: "prepare", named: true },
  ])(
    "binds SDK titles to the active account across edits ($write, named=$named)",
    async ({ write, named }) => {
      const scope = { sessionKey: "agent:main:main:thread:456:77", storePath };
      const read = (accountId: string) =>
        getSessionEntryAsync({
          ...scope,
          readConsistency: "latest",
          threadTitleFor: { channel: "telegram", accountId, peerId: "456", threadId: 77 },
        });
      const select = (accountId: string) =>
        updateLastRoute({
          ...scope,
          channel: "telegram",
          to: "telegram:456",
          accountId,
          threadId: 77,
        });
      await seedMirroredTopic(scope.sessionKey);
      await select("work");
      if (named) {
        await recordSessionMetaFromInbound({
          ...scope,
          ctx: {
            Provider: "telegram",
            AccountId: "work",
            ChatType: "direct",
            To: "telegram:456",
            From: "telegram:direct:456",
            MessageThreadId: 77,
            ThreadLabel: "Original",
            ThreadLabelSource: "explicit",
          },
        });
      }
      const { delivery } = (await read("work")) ?? {};
      expect(delivery).toMatchObject({
        context: { accountId: "work" },
        origin: { accountId: named ? "work" : "alerts" },
      });
      for (const topicName of ["Work forecast", "Next quarter", undefined, "Results"]) {
        const patch =
          !named && topicName === "Work forecast" ? { topicName } : { topicName, delivery };
        if (write === "apply") {
          await applySessionEntryPatch({ ...scope, patch });
        } else {
          await prepareSessionEntryPatch({ ...scope, prepare: () => patch });
        }
        const work = await read("work");
        expect.soft(work?.topicName).toBe(topicName);
        expect.soft(Boolean(work?.topicNameRoute)).toBe(Boolean(topicName));
        expect.soft((await read("alerts"))?.topicName).toBe("Budget");
        expect.soft((await read("other"))?.topicName).toBeUndefined();
        await select("alerts");
        expect.soft((await read("alerts"))?.topicName).toBe("Budget");
        await select("work");
        expect.soft((await read("work"))?.topicName).toBe(topicName);
      }
    },
  );

  it.each([
    { combined: true, write: "apply" },
    { combined: true, write: "prepare" },
    { combined: false, write: "apply" },
    { combined: false, write: "prepare" },
  ])(
    "restores the saved topic after a local edit without delivery ($write, combined=$combined)",
    async ({ combined, write }) => {
      const scope = { sessionKey: "agent:main:main:thread:456:77", storePath };
      const latest = { ...scope, readConsistency: "latest" } as const;
      const read = (accountId: string) =>
        getSessionEntryAsync({
          ...latest,
          threadTitleFor: { channel: "telegram", accountId, peerId: "456", threadId: 77 },
        });
      await seedMirroredTopic(scope.sessionKey);
      const delivery = (await read("alerts"))?.delivery;
      expect(delivery?.kind).toBe("external");
      const clear = { delivery: { kind: "none" } } as const;
      if (!combined) {
        await applySessionEntryPatch({ ...scope, patch: clear });
      }
      const patch = { topicName: "Offline", ...(combined ? clear : {}) };
      if (write === "apply") {
        await applySessionEntryPatch({ ...scope, patch });
      } else {
        await prepareSessionEntryPatch({ ...scope, prepare: () => patch });
      }
      expect.soft(loadInternalSessionEntry(scope)).toMatchObject({
        topicName: "Offline",
        topicNameRoute: null,
        topicNameSource: "explicit",
      });
      expect.soft((await read("alerts"))?.topicName).toBe("Budget");
      expect.soft((await read("work"))?.topicName).toBeUndefined();
      await applySessionEntryPatch({ ...scope, patch: { delivery } });
      const restored = await getSessionEntryAsync(latest);
      expect.soft(restored?.topicName).toBe("Budget");
      expect.soft(resolveGatewaySessionDisplayName(scope.sessionKey, restored)).toBe("Budget");
      expect.soft((await read("alerts"))?.topicName).toBe("Budget");
      expect.soft((await read("work"))?.topicName).toBeUndefined();
      expect.soft(loadInternalSessionEntry(scope)?.otherThreadTitles).toEqual({
        unattributed: { topicName: "Offline", topicNameSource: "explicit" },
      });
    },
  );

  it.each(["apply", "prepare", "rename", "event"])(
    "binds a replacement without transferring an unattributed title (%s)",
    async (write) => {
      const scope = { sessionKey: "agent:main:main:thread:456:77", storePath };
      const read = (accountId: string) =>
        getSessionEntryAsync({
          ...scope,
          readConsistency: "latest",
          threadTitleFor: { channel: "telegram", accountId, peerId: "456", threadId: 77 },
        });
      await seedSessionEntry(scope.sessionKey, {
        sessionId: "unassigned",
        updatedAt: 1,
        topicName: "Unassigned",
        displayName: "Local label",
        delivery: normalizeSessionDeliveryState({
          origin: { provider: "telegram", chatType: "direct", to: "telegram:456", threadId: 77 },
        }),
      });
      const select = (accountId: string) =>
        updateLastRoute({
          ...scope,
          channel: "telegram",
          to: "telegram:456",
          threadId: 77,
          accountId,
        });
      await select("work");
      expect(loadInternalSessionEntry(scope)).toMatchObject({
        topicName: "Unassigned",
        topicNameRoute: null,
      });
      const before = await read("work");
      const delivery = before?.delivery;
      if (write === "apply") {
        await applySessionEntryPatch({ ...scope, patch: { topicName: "Forecast" } });
      } else if (write === "prepare") {
        await prepareSessionEntryPatch({
          ...scope,
          prepare: () => ({ topicName: "Forecast", delivery }),
        });
      } else {
        const record = (accountId: string, source: "created" | "quoted" | "explicit") =>
          recordSessionMetaFromInbound({
            ...scope,
            createIfMissing: false,
            keepDeliveryRoute: write === "rename",
            ctx: {
              Provider: "telegram",
              ChatType: "direct",
              AccountId: accountId,
              To: "telegram:456",
              MessageThreadId: 77,
              ThreadLabel: source === "explicit" ? "Forecast" : "Original",
              ThreadLabelSource: source,
            },
          });
        await record("alerts", "explicit");
        await record("work", "created");
        await record("work", "quoted");
        expect(await read("work")).toEqual(before);
        expect((await read("alerts"))?.topicName).toBeUndefined();
        await record("work", "explicit");
        const renamed = await read("work");
        expect(renamed).toMatchObject({
          sessionId: "unassigned",
          updatedAt: before?.updatedAt,
          topicName: "Forecast",
          topicNameSource: "explicit",
        });
        if (write === "rename") {
          expect(renamed?.delivery).toEqual(delivery);
        }
        expect(resolveGatewaySessionDisplayName(scope.sessionKey, renamed)).toBe("Forecast");
      }
      expect.soft((await read("work"))?.topicName).toBe("Forecast");
      await select("alerts");
      expect((await read("alerts"))?.topicName).toBeUndefined();
      await select("work");
      expect
        .soft(await read("work"))
        .toMatchObject({ topicName: "Forecast", displayName: "Local label" });
      expect(loadInternalSessionEntry(scope)?.otherThreadTitles).toMatchObject({
        unattributed: { topicName: "Unassigned" },
      });
    },
  );

  it.each(["mirrored", "untitled", "route"])(
    "keeps a rename from the previous bot out of the active Gateway session (%s)",
    async (previous) => {
      const scope = { sessionKey: "agent:main:main:thread:456:77", storePath };
      const ctx = {
        Provider: "telegram",
        From: "telegram:direct:456",
        To: "telegram:456",
        MessageThreadId: 77,
      };
      if (previous === "mirrored") {
        await seedMirroredTopic(scope.sessionKey);
      } else {
        await recordSessionMetaFromInbound({
          ...scope,
          ctx: { ...ctx, ChatType: "direct", AccountId: "alerts" },
        });
        if (previous === "route") {
          await updateLastRoute({
            ...scope,
            channel: "telegram",
            to: ctx.To,
            accountId: "work",
            threadId: 77,
          });
        }
      }
      await recordSessionMetaFromInbound({
        ...scope,
        ctx: { ...ctx, AccountId: "work", ConversationLabel: "Taylor" },
      });
      const active = () => getSessionEntryAsync({ ...scope, readConsistency: "latest" });
      const before = await active();
      expect.soft(before?.delivery).toMatchObject({ context: { accountId: "work" } });
      expect.soft(resolveGatewaySessionDisplayName(scope.sessionKey, before)).toBe("Taylor");
      for (const AccountId of ["unseen", "alerts"]) {
        await recordSessionMetaFromInbound({
          ...scope,
          keepDeliveryRoute: true,
          createIfMissing: false,
          ctx: {
            ...ctx,
            AccountId,
            ChatType: "direct",
            ThreadLabel: "Invoices",
            ThreadLabelSource: "explicit",
          },
        });
      }
      const unseen = await getSessionEntryAsync({
        ...scope,
        readConsistency: "latest",
        threadTitleFor: { channel: "telegram", accountId: "unseen", peerId: "456", threadId: 77 },
      });
      expect(unseen?.topicName).toBeUndefined();
      const after = await active();
      expect.soft(resolveGatewaySessionDisplayName(scope.sessionKey, after)).toBe("Taylor");
      expect.soft(after).toEqual(before);
      await expect(
        getSessionEntryAsync({
          ...scope,
          readConsistency: "latest",
          threadTitleFor: { channel: "telegram", accountId: "alerts", peerId: "456", threadId: 77 },
        }),
      ).resolves.toMatchObject({ topicName: "Invoices" });
      const restore = (accountId: string) =>
        updateLastRoute({
          ...scope,
          channel: "telegram",
          to: "telegram:456",
          accountId,
          threadId: 77,
        });
      await restore("alerts");
      expect(resolveGatewaySessionDisplayName(scope.sessionKey, await active())).toBe("Invoices");
      await restore("work");
      expect(resolveGatewaySessionDisplayName(scope.sessionKey, await active())).toBe("Taylor");
    },
  );

  it.each([
    { owner: "alerts", write: "upsert", local: undefined },
    { owner: "alerts", write: "patch", local: "Local title" },
    { owner: undefined, write: "prepare", local: undefined },
    { owner: undefined, write: "upsert", local: "Local title" },
    { owner: undefined, write: "upsert", local: undefined },
    { owner: null, write: "upsert", local: undefined },
    { owner: null, write: "patch", local: "Local title" },
  ])(
    "keeps ownership on a public $write from $owner with $local",
    async ({ owner, write, local }) => {
      const scope = { sessionKey: "agent:main:main:thread:456:77", storePath };
      const latest = { ...scope, readConsistency: "latest" } as const;
      const route = (accountId?: string, label?: string) =>
        normalizeSessionDeliveryState({
          origin: {
            provider: "telegram",
            chatType: "direct",
            accountId,
            to: "telegram:456",
            threadId: 77,
            label,
          },
        });
      await seedSessionEntry(scope.sessionKey, {
        sessionId: "moved-topic",
        updatedAt: Date.now(),
        topicName: "Budget",
        displayName: local ?? "Budget",
        delivery: owner === null ? { kind: "none" } : route(owner, "Budget"),
      });
      const prior = await getSessionEntryAsync(latest);
      if (!prior) {
        throw new Error("Missing saved session");
      }
      if (owner === null) {
        expect.soft(prior.topicNameRoute).toBeNull();
        expect.soft(prior.topicNameSnapshot?.name).toBe("Budget");
      }
      const delivery = route("work", "Taylor");
      const entry = { ...prior, delivery };
      for (let attempt = 0; attempt < 2; attempt++) {
        if (write === "upsert") {
          await upsertSessionEntry({ ...scope, entry });
        } else if (write === "patch") {
          await applySessionEntryPatch({ ...scope, patch: entry });
        } else {
          await prepareSessionEntryPatch({ ...scope, prepare: () => ({ delivery }) });
        }
        const current = await getSessionEntryAsync(latest);
        expect.soft(current?.delivery).toEqual(delivery);
        expect.soft(current?.displayName).toBe(local);
        expect
          .soft(resolveGatewaySessionDisplayName(scope.sessionKey, current))
          .toBe(local ?? "Taylor");
        expect.soft(current?.topicName).toBe(owner ? undefined : "Budget");
        expect.soft(current?.topicNameRoute).toBe(owner ? undefined : null);
        for (const accountId of ["work", "alerts"]) {
          const scoped = await getSessionEntryAsync({
            ...latest,
            threadTitleFor: { channel: "telegram", accountId, peerId: "456", threadId: 77 },
          });
          expect.soft(scoped?.topicName).toBe(accountId === owner ? "Budget" : undefined);
          if (owner === null) {
            expect.soft(scoped?.displayName).toBe(local);
          }
        }
      }
    },
  );

  it.each(["apply", "prepare", "upsert"] as const)(
    "keeps an independent display name supplied during a public account switch (%s)",
    async (write) => {
      const scope = { sessionKey: "agent:main:main:thread:456:77", storePath };
      await seedMirroredTopic(scope.sessionKey);
      const read = (accountId: string) =>
        getSessionEntryAsync({
          ...scope,
          readConsistency: "latest",
          threadTitleFor: { channel: "telegram", accountId, peerId: "456", threadId: 77 },
        });
      const prior = await read("alerts");
      if (!prior) {
        throw new Error("Missing original topic");
      }
      const delivery = normalizeSessionDeliveryState({
        origin: {
          provider: "telegram",
          chatType: "direct",
          accountId: "work",
          to: "telegram:456",
          threadId: 77,
          label: "Taylor",
        },
      });
      const patch = { delivery, displayName: "Local title" };
      if (write === "apply") {
        await applySessionEntryPatch({ ...scope, patch });
      } else if (write === "prepare") {
        await prepareSessionEntryPatch({ ...scope, prepare: () => patch });
      } else {
        await upsertSessionEntry({ ...scope, entry: { ...prior, ...patch } });
      }
      expect.soft((await read("work"))?.displayName).toBe("Local title");
      await upsertSessionEntry({ ...scope, entry: { ...prior, delivery } });
      const work = await read("work");
      expect.soft(work?.displayName).toBe("Local title");
      expect.soft(work?.topicName).toBeUndefined();
      expect.soft((await read("alerts"))?.topicName).toBe("Budget");
      expect.soft(resolveGatewaySessionDisplayName(scope.sessionKey, work)).toBe("Local title");
      await applySessionEntryPatch({ ...scope, patch: { displayName: undefined } });
      expect((await read("work"))?.displayName).toBeUndefined();
    },
  );

  function seedMirroredTopic(sessionKey: string) {
    return seedSessionEntry(sessionKey, {
      sessionId: "private-title",
      updatedAt: 123,
      topicName: "Budget",
      displayName: "Budget",
      delivery: normalizeSessionDeliveryState({
        origin: {
          provider: "telegram",
          chatType: "direct",
          accountId: "alerts",
          from: "telegram:direct:456",
          to: "telegram:456",
          threadId: 77,
          label: "Budget",
        },
      }),
    });
  }

  it.each([
    { sender: undefined, legacy: false },
    { sender: "Alex", legacy: false },
    { sender: "Budget", legacy: false },
    { sender: "Forecast", legacy: false },
    { sender: "Budget", legacy: false, nameOnly: true },
    { sender: undefined, legacy: true },
  ])(
    "keeps private titles out of other accounts before and after renames ($sender, $legacy, $nameOnly)",
    async ({ sender, legacy, nameOnly }) => {
      const sessionKey = "agent:main:main:thread:456:77";
      const scope = { sessionKey, storePath };
      const ctx = {
        Provider: "telegram",
        AccountId: "alerts",
        From: "telegram:direct:456",
        To: "telegram:456",
        ChatType: "direct",
        MessageThreadId: 77,
        ConversationLabel: nameOnly ? undefined : sender,
        SenderName: nameOnly ? sender : undefined,
      };
      const read = (accountId: string) =>
        getSessionEntryAsync({
          ...scope,
          readConsistency: "latest",
          threadTitleFor: { channel: "telegram", accountId, peerId: "456", threadId: 77 },
        });
      if (legacy) {
        await seedMirroredTopic(sessionKey);
      } else {
        await recordSessionMetaFromInbound({ ...scope, ctx: { ...ctx, ThreadLabel: "Budget" } });
      }
      const checkTitle = async (title: string) => {
        const other = await read("work");
        expect(other?.topicName).toBeUndefined();
        expect(resolveGatewaySessionDisplayName(sessionKey, other)).toBe(sender);
        const owner = await read("alerts");
        expect(owner?.topicName).toBe(title);
        expect(resolveGatewaySessionDisplayName(sessionKey, owner)).toBe(title);
        return owner;
      };
      const before = await checkTitle("Budget");
      await recordSessionMetaFromInbound({
        ...scope,
        createIfMissing: false,
        keepDeliveryRoute: true,
        ctx: { ...ctx, ThreadLabelSource: "explicit", ThreadLabel: "Forecast" },
      });
      const renamed = await checkTitle("Forecast");
      expect(renamed?.updatedAt).toBe(before?.updatedAt);
      expect(renamed?.delivery).toMatchObject({
        kind: "external",
        context: { accountId: "alerts" },
        origin: { accountId: "alerts", to: ctx.To, threadId: 77 },
      });
      expect(sessionDeliveryOrigin(renamed)?.label).toBe(legacy ? undefined : (sender ?? ctx.From));
      await recordSessionMetaFromInbound({
        ...scope,
        ctx: { ...ctx, ThreadLabelSource: "quoted", ThreadLabel: "Budget" },
      });
      await checkTitle("Forecast");
    },
  );

  it("drops only the old mirrored label when a legacy route changes before a rename", async () => {
    const scope = { sessionKey: "agent:main:main:thread:456:77", storePath };
    await seedMirroredTopic(scope.sessionKey);
    await updateLastRoute({
      ...scope,
      channel: "telegram",
      to: "telegram:456",
      accountId: "work",
      createIfMissing: false,
    });
    const switched = await getSessionEntryAsync({
      ...scope,
      readConsistency: "latest",
      threadTitleFor: { channel: "telegram", accountId: "work", peerId: "456", threadId: 77 },
    });
    expect(switched?.topicName).toBeUndefined();
    expect(sessionDeliveryOrigin(switched)?.label).not.toBe("Budget");
  });

  it.each([undefined, "Work forecast"])(
    "keeps the new delivery when clearing a mirrored title (%s)",
    async (title) => {
      const sessionKey = "agent:main:main:thread:456:77";
      const scope = { sessionKey, storePath };
      await seedMirroredTopic(sessionKey);
      const recorded = await recordSessionMetaFromInbound({
        ...scope,
        ctx: {
          Provider: "telegram",
          AccountId: "work",
          From: "telegram:direct:456",
          To: "telegram:456",
          ChatType: "direct",
          MessageThreadId: 77,
          ThreadLabel: title,
          ConversationLabel: "Taylor",
        },
      });
      const read = (accountId: string) =>
        getSessionEntryAsync({
          ...scope,
          readConsistency: "latest",
          threadTitleFor: { channel: "telegram", accountId, peerId: "456", threadId: 77 },
        });
      expect(recorded).not.toHaveProperty("otherThreadTitles");
      const entry = await read("work");
      expect(entry?.delivery).toMatchObject({
        context: { accountId: "work" },
        origin: { accountId: "work", label: "Taylor", threadId: 77 },
      });
      expect(entry?.topicName).toBe(title);
      expect(resolveGatewaySessionDisplayName(sessionKey, entry)).toBe(title ?? "Taylor");
      expect(entry).not.toHaveProperty("otherThreadTitles");
      expect(
        await getSessionEntryAsync({ ...scope, readConsistency: "latest" }),
      ).not.toHaveProperty("otherThreadTitles");
      expect((await read("alerts"))?.topicName).toBe("Budget");
      await recordSessionMetaFromInbound({
        ...scope,
        createIfMissing: false,
        keepDeliveryRoute: true,
        ctx: {
          Provider: "telegram",
          AccountId: "alerts",
          ChatType: "direct",
          To: "telegram:456",
          MessageThreadId: 77,
          ThreadLabel: "Invoices",
          ThreadLabelSource: "explicit",
        },
      });
      expect(await read("work")).toEqual(entry);
      expect(await read("alerts")).toMatchObject({
        topicName: "Invoices",
        topicNameSource: "explicit",
        delivery: entry?.delivery,
      });
      expect((await read("unrelated"))?.topicName).toBeUndefined();
      for (const source of ["unrelated", "alerts"]) {
        const view = await read(source);
        if (!view) {
          throw new Error("Missing saved session");
        }
        const label = "Local label from " + source;
        await upsertSessionEntry({ ...scope, entry: { ...view, label } });
        const canonical = await getSessionEntryAsync({ ...scope, readConsistency: "latest" });
        expect.soft(canonical?.topicName).toBe(title);
        expect.soft(canonical?.topicNameRoute).toBe(entry?.topicNameRoute);
        expect.soft(canonical?.topicNameSource).toBe(entry?.topicNameSource);
        expect.soft(canonical?.delivery).toEqual(entry?.delivery);
        expect.soft(canonical?.label).toBe(label);
        expect.soft((await read("work"))?.topicName).toBe(title);
        expect.soft((await read("alerts"))?.topicName).toBe("Invoices");
      }
      const changed = await updateLastRoute({
        ...scope,
        channel: "telegram",
        to: "telegram:456",
        accountId: "work",
        threadId: 77,
      });
      expect(changed).not.toHaveProperty("otherThreadTitles");
      await upsertSessionEntry({ ...scope, entry: { ...changed!, label: "Operator label" } });
      expect(await read("alerts")).toMatchObject({
        label: "Operator label",
        topicName: "Invoices",
      });
    },
  );

  it("reads a private topic peer from a saved outbound origin without a title reference", async () => {
    const sessionKey = "agent:main:main:thread:456:77";
    await seedSessionEntry(sessionKey, {
      sessionId: "outbound-topic",
      updatedAt: Date.now(),
      topicName: "Saved",
      displayName: "Saved",
      delivery: normalizeSessionDeliveryState({
        origin: {
          provider: "telegram",
          chatType: "direct",
          accountId: "default",
          nativeDirectUserId: "456",
          to: "telegram:456:topic:77",
          threadId: 77,
        },
      }),
    });
    const threadTitleFor = {
      channel: "telegram",
      accountId: "default",
      peerId: "456",
      threadId: "77",
    };
    const scope = { sessionKey, storePath, threadTitleFor };
    expect((await getSessionEntryAsync(scope))?.topicName).toBe("Saved");
    for (const other of [{ accountId: "work" }, { peerId: "457" }, { threadId: "78" }]) {
      const entry = await getSessionEntryAsync({
        ...scope,
        threadTitleFor: { ...threadTitleFor, ...other },
      });
      expect(entry?.sessionId).toBe("outbound-topic");
      expect(entry?.topicName).toBeUndefined();
      expect(entry?.displayName).toBeUndefined();
    }
    const work = { ...scope, threadTitleFor: { ...threadTitleFor, accountId: "work" } };
    const delivery = normalizeSessionDeliveryState({
      origin: {
        provider: "telegram",
        chatType: "direct",
        to: "telegram:456",
        accountId: "work",
        threadId: 77,
      },
    });
    await prepareSessionEntryPatch({ ...scope, prepare: () => ({ delivery }) });
    expect.soft((await getSessionEntryAsync(work))?.topicName).toBeUndefined();
    expect.soft((await getSessionEntryAsync(scope))?.topicName).toBe("Saved");
    await seedSessionEntry(sessionKey, {
      sessionId: "unknown-owner",
      updatedAt: Date.now(),
      topicName: "Unassigned",
      displayName: "Local label",
      delivery: normalizeSessionDeliveryState({
        origin: { provider: "telegram", chatType: "direct", to: "telegram:456", threadId: 77 },
      }),
    });
    const unattributed = await getSessionEntryAsync(scope);
    expect(unattributed?.topicName).toBeUndefined();
    expect(unattributed?.displayName).toBe("Local label");
    if (!unattributed) {
      throw new Error("Missing saved session");
    }
    await upsertSessionEntry({
      sessionKey,
      storePath,
      entry: { ...unattributed, label: "Personal" },
    });
    const canonical = () =>
      getSessionEntryAsync({ sessionKey, storePath, readConsistency: "latest" });
    expect.soft(await canonical()).toMatchObject({ label: "Personal", topicName: "Unassigned" });
    await prepareSessionEntryPatch({ ...scope, prepare: () => ({ delivery }) });
    expect.soft(await canonical()).toMatchObject({ topicName: "Unassigned", topicNameRoute: null });
    expect((await getSessionEntryAsync(work))?.topicName).toBeUndefined();
    expect((await getSessionEntryAsync(scope))?.topicName).toBeUndefined();
    const ctx = {
      Provider: "telegram",
      From: "telegram:direct:456",
      To: "telegram:456",
      AccountId: "work",
      ChatType: "direct",
      MessageThreadId: 77,
    };
    for (const ThreadLabel of [undefined, undefined, "Work topic"]) {
      await recordSessionMetaFromInbound({ sessionKey, storePath, ctx: { ...ctx, ThreadLabel } });
      const active = await canonical();
      expect(active?.topicName).toBe(ThreadLabel);
      expect(active?.label).toBe("Personal");
      expect(active).not.toHaveProperty("otherThreadTitles");
      expect((await getSessionEntryAsync(work))?.topicName).toBe(ThreadLabel);
      expect((await getSessionEntryAsync(scope))?.topicName).toBeUndefined();
      expect(loadInternalSessionEntry({ sessionKey, storePath })).toMatchObject({
        otherThreadTitles: { unattributed: { topicName: "Unassigned" } },
      });
    }
  });

  it.each([
    { sessionKey: "agent:main:Delete:Guarded" },
    { sessionKey: "Delete:Guarded", agentId: "main" },
  ])("guards entry deletion and removes the row written as $sessionKey", async (request) => {
    const scope = { ...request, storePath };
    const entry = { sessionId: "session-delete-guarded", updatedAt: Date.now() };
    await upsertSessionEntry({ ...scope, entry });
    await expect(
      deleteSessionEntry({
        ...scope,
        expectedSessionId: "older-session",
        expectedUpdatedAt: entry.updatedAt - 1,
      }),
    ).resolves.toBe(false);
    expect(await getSessionEntryAsync(scope)).toMatchObject(entry);

    await expect(
      deleteSessionEntry({
        ...scope,
        expectedSessionId: entry.sessionId,
        expectedUpdatedAt: entry.updatedAt,
      }),
    ).resolves.toBe(true);
    expect(await getSessionEntryAsync(scope)).toBeUndefined();
    expect(
      await getSessionEntryAsync({ sessionKey: "agent:main:delete:guarded", storePath }),
    ).toBeUndefined();
    await expect(deleteSessionEntry(scope)).resolves.toBe(false);
  });

  it("keeps the case-distinct Matrix sibling when deleting a room", async () => {
    const sessionKey = "agent:main:matrix:channel:!MixedRoom:example.org";
    const siblingKey = sessionKey.toLowerCase();
    for (const [key, sessionId] of [
      [sessionKey, "mixed-room"],
      [siblingKey, "lower-room"],
    ] as const) {
      await upsertSessionEntry({
        sessionKey: key,
        storePath,
        entry: { sessionId, updatedAt: Date.now() },
      });
    }

    await expect(deleteSessionEntry({ sessionKey, storePath })).resolves.toBe(true);
    expect(await getSessionEntryAsync({ sessionKey, storePath })).toBeUndefined();
    expect(await getSessionEntryAsync({ sessionKey: siblingKey, storePath })).toMatchObject({
      sessionId: "lower-room",
    });
  });

  it("guards entry deletion when the earlier snapshot had no session id", async () => {
    const sessionKey = "agent:main:delete-guarded-absent-id";
    const updatedAt = Date.now();
    await seedSessionEntry(sessionKey, { sessionId: "replacement-session", updatedAt });

    await expect(
      deleteSessionEntry({
        expectedSessionId: null,
        expectedUpdatedAt: updatedAt,
        sessionKey,
        storePath,
      }),
    ).resolves.toBe(false);
    expect(getSessionEntry({ sessionKey, storePath })).toMatchObject({
      sessionId: "replacement-session",
      updatedAt,
    });
  });

  it("resolves agent-scoped custom SQLite stores for backups", () => {
    const customStorePath = path.join(tempDir, "custom", "sessions.json");

    expect(
      resolveSessionStoreBackupPaths({
        agentId: "support",
        storePath: customStorePath,
      }),
    ).toContain(path.join(tempDir, "custom", "openclaw-agent.support.sqlite"));
  });

  it("cleans lifecycle artifacts through the accessor-backed SDK wrapper", async () => {
    const sessionId = "lifecycle-owned-old";
    const sessionKey = `agent:main:${sessionId}`;
    const oldTimestamp = Date.now() - 600_000;
    await seedSessionEntry(sessionKey, { sessionId, updatedAt: oldTimestamp });
    await seedSessionEntry("agent:main:regular", { sessionId: "regular", updatedAt: Date.now() });
    assignOwner(sessionKey);
    await appendTranscriptEvent(
      { agentId: "main", sessionKey, sessionId, storePath },
      {
        runId: sessionId,
        timestamp: new Date(oldTimestamp).toISOString(),
        type: "metadata",
      },
    );

    await expect(
      cleanupSessionLifecycleArtifacts({
        agentId: "main",
        storePath,
        sessionKeySegmentPrefix: "lifecycle-owned-",
        transcriptContentMarker: '"runId":"lifecycle-owned-',
        orphanTranscriptMinAgeMs: 300_000,
      }),
    ).resolves.toEqual({
      archivedTranscriptArtifacts: 1,
      removedEntries: 1,
    });

    expect(getSessionEntry({ sessionKey, storePath })).toBeUndefined();
    expect(getSessionEntry({ sessionKey: "agent:main:regular", storePath })).toMatchObject({
      sessionId: "regular",
    });
    expect(
      fs
        .readdirSync(tempDir)
        .filter((file) => file.startsWith("lifecycle-owned-old.jsonl.deleted.")),
    ).toHaveLength(1);
  });
});

describe("plugin session store maintenance", () => {
  const maintenanceSessionDirs = useSessionStoreTempDirs(afterAll, "openclaw-sdk-maintenance-");

  beforeEach(() => {
    setRuntimeConfigSnapshot({});
  });

  afterEach(() => {
    clearRuntimeConfigSnapshot();
  });

  it("keeps lifecycle cleanup in the explicit environment while its executor is live", async () => {
    await withOpenClawTestState({ layout: "state-only", applyEnv: false }, async ({ env }) => {
      expect(resolveOpenClawStateSqlitePath(env)).not.toBe(resolveOpenClawStateSqlitePath());
      const scope = { agentId: "main", env };
      const expiredKey = "agent:main:sdk-cleanup-env-expired";
      const retainedKey = "agent:main:retained";
      const seed = (sessionKey: string, sessionId: string) => {
        const entry = { sessionId, updatedAt: 1 };
        return patchSessionEntry({
          ...scope,
          sessionKey,
          fallbackEntry: entry,
          replaceEntry: true,
          skipMaintenance: true,
          requireWriteSuccess: true,
          update: () => entry,
        });
      };
      await seed(expiredKey, "expired");
      const execution = captureOpenClawAgentDatabaseExecution(scope);
      try {
        await seed(retainedKey, "retained");
        await prepareSessionEntryReplacementDatabase(
          { ...scope, path: execution.path },
          () => execution.assertCurrent(),
          execution,
        );
        expect(execution.fileIdentity).toBeDefined();
        await expect(
          cleanupSessionLifecycleArtifacts({
            ...scope,
            archiveRemovedEntryTranscripts: false,
            sessionKeySegmentPrefix: "sdk-cleanup-env-",
            transcriptContentMarker: "sdk-cleanup-env-",
            orphanTranscriptMinAgeMs: 0,
            nowMs: 10_000,
          }),
        ).resolves.toEqual({ removedEntries: 1, archivedTranscriptArtifacts: 0 });
        expect(getSessionEntry({ ...scope, sessionKey: expiredKey })).toBeUndefined();
        expect(getSessionEntry({ ...scope, sessionKey: retainedKey })?.sessionId).toBe("retained");
        execution.assertCurrent();
      } finally {
        await execution.release();
      }
    });
  });

  it.each([
    { modelRunPruneAfterMs: DAY_MS, modelRunSessionPresent: false },
    { modelRunPruneAfterMs: 0, modelRunSessionPresent: true },
    { modelRunPruneAfterMs: -DAY_MS, modelRunSessionPresent: true },
  ])(
    "applies model-run retention $modelRunPruneAfterMs through entry patches",
    async ({ modelRunPruneAfterMs, modelRunSessionPresent }) => {
      const storePath = path.join(maintenanceSessionDirs.make(), "sessions.json");
      const modelRunSessionKey =
        "agent:main:explicit:model-run-123e4567-e89b-12d3-a456-426614174000";
      const oldSessionKey = "agent:main:old";
      const activeSessionKey = "agent:main:active";
      const now = Date.now();
      const seed = (sessionKey: string, sessionId: string, updatedAt: number) =>
        replaceSessionEntrySync(
          { agentId: "main", sessionKey, storePath },
          { sessionId, updatedAt },
        );
      seed(modelRunSessionKey, "session-model-run", now - 2 * DAY_MS);
      seed(oldSessionKey, "session-old", now - 3 * DAY_MS);
      seed(activeSessionKey, "session-active", now);

      const done = observeSessionMaintenanceCompletion(
        path.join(path.dirname(storePath), "openclaw-agent.sqlite"),
      );
      await patchSessionEntry({
        sessionKey: activeSessionKey,
        storePath,
        maintenanceConfig: {
          mode: "enforce",
          pruneAfterMs: 30 * DAY_MS,
          modelRunPruneAfterMs,
          maxEntries: 2,
          resetArchiveRetentionMs: 7 * DAY_MS,
          maxDiskBytes: null,
          highWaterBytes: null,
        },
        update: () => ({ model: "gpt-5.6-luna" }),
      });

      await done;
      expect(getSessionEntry({ sessionKey: modelRunSessionKey, storePath }) != null).toBe(
        modelRunSessionPresent,
      );
    },
  );
});
