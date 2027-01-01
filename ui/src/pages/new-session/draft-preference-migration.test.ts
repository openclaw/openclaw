import { afterEach, expect, it, vi } from "vitest";
import { createDeferred } from "../../../../test/helpers/promise.ts";
import { invalidateChatMetadataStore } from "../../lib/chat/chat-metadata-cache.ts";
import { identityPreferences } from "./draft-worktree-preferences.test-support.ts";
import { replaceBrowserPreference } from "./preferences.ts";

afterEach(() => {
  vi.restoreAllMocks();
  localStorage.clear();
  sessionStorage.clear();
});

it("does not restore an accepted name when an older first-load browser migration commits last", async () => {
  const prefs = migration();
  const migrationStarted = createDeferred();
  const releaseMigration = createDeferred();
  let heldMigration = false;
  prefs.beforeSave.mockImplementation(async (params) => {
    if (!heldMigration && params.entries["new-session.migration.v1"] === true) {
      heldMigration = true;
      migrationStarted.resolve();
      await releaseMigration.promise;
    }
  });
  const first = prefs.make();
  let acceptedPreference: unknown;
  try {
    await migrationStarted.promise;
    const next = prefs.make();
    await prefs.ready(next);
    expect(next.place.worktreeName).toBe("first-task");
    vi.mocked(next.context.sessions.createResult).mockResolvedValue({
      key: "agent:main:dashboard:next",
      initialRun: { status: "started", runId: "next-run" },
    });
    next.flow.setMessage("next task");
    await next.flow.submit(undefined, true);
    expect(next.flow.error).toBeNull();
    expect(prefs.stored()).toMatchObject({ worktreeName: "" });
    acceptedPreference = structuredClone(prefs.stored());
  } finally {
    releaseMigration.resolve();
    await prefs.ready(first);
  }
  expect(prefs.stored()).toEqual(acceptedPreference);
});

const migrationKey = "new-session.migration.v1";
const mainKey = "new-session.v1:main";
type DraftFixture = ReturnType<ReturnType<typeof identityPreferences>["make"]>;

function setEntries(draft: DraftFixture, entries: Record<string, unknown>) {
  return draft.context.gateway.snapshot.client!.request("users.prefs.set", { entries });
}

function getEntries(draft: DraftFixture) {
  return draft.context.gateway.snapshot.client!.request("users.prefs.get", {});
}

function migration(extraAgents = 0, entries: Record<string, unknown> = {}) {
  const preference = {
    workspace: "/repo",
    folder: "/repo",
    worktree: true,
    baseRef: "main",
    worktreeName: "first-task",
  };
  const agents = [
    "main",
    ...Array.from({ length: extraAgents }, (_, index) => `agent-${String(index).padStart(2, "0")}`),
  ];
  for (const agent of agents) {
    expect(replaceBrowserPreference("ws://gateway.example", agent, preference)).toBe(true);
  }
  return { ...identityPreferences(true, undefined, entries), preference };
}

it("imports bounded batches, compares raw undecodable values, and completes the marker last", async () => {
  const prefs = migration(33, { [mainKey]: "legacy" });
  const first = prefs.make();
  await prefs.ready(first);
  const batches = prefs.beforeSave.mock.calls.map(([params]) => params);
  expect(batches).toHaveLength(2);
  for (const batch of batches) {
    expect(Object.keys(batch.entries).length).toBeLessThanOrEqual(32);
    expect(Object.keys(batch.expectedEntries ?? {}).length).toBeLessThanOrEqual(32);
    expect(batch.expectedEntries).toHaveProperty(migrationKey, null);
  }
  expect(batches[0]!.entries).not.toHaveProperty(migrationKey);
  expect(batches[1]!.entries).toHaveProperty(migrationKey, true);
  expect(batches[1]!.expectedEntries).toHaveProperty("new-session.v1:main", "legacy");
  expect(prefs.stored()).toMatchObject({ worktreeName: "first-task" });
  expect(prefs.stored("agent-32")).toMatchObject({ worktreeName: "first-task" });
});

it("honors another completed marker before a later non-final import batch", async () => {
  const prefs = migration(65);
  let batches = 0;
  prefs.beforeSave.mockImplementation(async (params) => {
    if (Object.hasOwn(params.expectedEntries ?? {}, migrationKey)) {
      batches += 1;
      if (batches === 2) {
        expect(params.entries).not.toHaveProperty(migrationKey);
        await setEntries(first, {
          [migrationKey]: true,
          [mainKey]: { ...prefs.preference, worktreeName: "" },
        });
      }
    }
  });
  const first = prefs.make();
  await prefs.ready(first);
  expect(batches).toBe(2);
  expect(prefs.stored("agent-00")).toMatchObject({ worktreeName: "first-task" });
  expect(prefs.stored("agent-31")).toBeUndefined();
  expect(prefs.stored()).toMatchObject({ worktreeName: "" });
  expect(first.gateway.readPreference("main")).not.toHaveProperty("worktreeName");
});

it.each(["recover", "exhaust", "reread failure", "partial failure"] as const)(
  "preserves authoritative migration state after %s",
  async (scenario) => {
    const exhausted = scenario === "exhaust";
    const partial = scenario === "partial failure";
    const reread = scenario === "reread failure";
    const prefs = migration(partial ? 33 : reread ? 0 : 1);
    let attempts = 0;
    prefs.beforeSave.mockImplementation(async (params) => {
      if (params.entries[migrationKey] === true && (exhausted || attempts === 0)) {
        if (partial) {
          throw new Error("preference save unavailable");
        }
        attempts += 1;
        await setEntries(first, {
          ...(exhausted || reread ? { [migrationKey]: reread || attempts } : {}),
          [mainKey]: { ...prefs.preference, worktreeName: reread ? "" : `newer-${attempts}` },
        });
        if (reread) {
          prefs.beforeRead.mockRejectedValue(new Error("preference read unavailable"));
        }
      }
    });
    const first = prefs.make();
    await prefs.ready(first);
    if (partial) {
      expect(prefs.stored("agent-00")).toMatchObject({ worktreeName: "first-task" });
      expect(prefs.stored()).toBeUndefined();
      expect(first.gateway.readPreference("main")).toMatchObject({ worktreeName: "first-task" });
      return;
    }
    if (reread) {
      expect(prefs.stored()).toMatchObject({ worktreeName: "" });
      expect(first.gateway.readPreference("main")).toBeNull();
      return;
    }
    expect(attempts).toBe(exhausted ? 3 : 1);
    expect(prefs.stored()).toMatchObject({ worktreeName: exhausted ? "newer-3" : "newer-1" });
    if (exhausted) {
      expect(first.gateway.readPreference("main")).toMatchObject({ worktreeName: "newer-3" });
      expect(first.gateway.readPreference("agent-00")).toBeNull();
      expect(prefs.stored("agent-00")).toBeUndefined();
    } else {
      expect(prefs.stored("agent-00")).toMatchObject({ worktreeName: "first-task" });
      expect(await getEntries(first)).toMatchObject({ entries: { [migrationKey]: true } });
    }
  },
);

it("does not publish a rejected old migration into a replacement identity scope", async () => {
  const prefs = migration();
  const started = createDeferred();
  const release = createDeferred();
  prefs.beforeSave.mockImplementationOnce(async () => {
    started.resolve();
    await release.promise;
    throw new Error("old preference save unavailable");
  });
  const first = prefs.make();
  await started.promise;
  first.gateway.disconnect();
  const replacement = identityPreferences(true, undefined, {
    [migrationKey]: true,
    [mainKey]: { ...prefs.preference, worktreeName: "replacement-task" },
  }).make();
  first.context.gateway.snapshot.client = replacement.context.gateway.snapshot.client;
  first.context.gateway.snapshot.selfUser = { id: "person-b" };
  first.gateway.synchronize(first.context.gateway);
  await vi.waitFor(() => expect(first.gateway.preferenceLoading).toBe(false));
  expect(first.gateway.readPreference("main")).toMatchObject({ worktreeName: "replacement-task" });
  release.resolve();
  await Promise.allSettled(first.request.mock.results.map((result) => result.value));
  await new Promise<void>((resolve) => {
    setTimeout(resolve, 0);
  });
  expect(first.gateway.readPreference("main")).toMatchObject({ worktreeName: "replacement-task" });
});

it("keeps a private repository with person A instead of importing its browser mirror into person B", async () => {
  const privateChoice = {
    folder: "/repo",
    remoteProject: {
      identity: "acme/private",
      cloneUrl: "https://ghe.example.test/acme/private.git",
    },
    defaultRepositoryOptOut: true,
  };
  const alice = identityPreferences(
    true,
    undefined,
    { [migrationKey]: true, "new-session.v1:main": privateChoice },
    "person-a",
  );
  const first = alice.make();
  await alice.ready(first);
  expect(alice.stored()).toEqual(privateChoice);
  const bob = identityPreferences(true, undefined, {}, "person-b");
  const second = bob.make();
  await bob.ready(second);
  expect(bob.stored()).toEqual({ folder: "/repo" });
});

it.each([
  ["a remembered model", { model: "openai/late", thinkingLevel: "high" }, undefined, "high"],
  [
    "a model other than the cached one",
    { model: "openai/late", thinkingLevel: "high" },
    "openai/cached",
    "high",
  ],
  ["Default with Fast", { thinkingLevel: "high", fastMode: true }, undefined, "low"],
  [
    "the cached model with another runtime",
    { model: "openai/cached", agentRuntime: "codex", thinkingLevel: "high" },
    "openai/cached",
    "high",
  ],
])(
  "applies an Effort edit made before the profile arrives only when it holds the same model: %s",
  async (_name, saved, cached, expected) => {
    const model = (id: string) => ({
      id,
      name: id,
      provider: "openai",
      reasoning: true,
      thinkingLevels: ["low", "high"].map((level) => ({ id: level, label: level })),
    });
    if (cached) {
      replaceBrowserPreference("ws://gateway.example", "main", { model: cached });
    }
    const prefs = identityPreferences(
      true,
      async () => ({
        models: [model("gpt-5.6-luna"), model("cached")],
        pendingProviders: ["late"],
      }),
      { [migrationKey]: true, [mainKey]: saved },
    );
    const release = createDeferred();
    prefs.beforeRead.mockImplementationOnce(() => release.promise);
    const draft = prefs.make();
    const control = draft.place.modelControl;
    await vi.waitFor(() => expect(control.selected).toBe(cached ?? ""));
    await vi.waitFor(() => expect(control.metadataRead).toBeDefined());
    await control.metadataRead;
    const props = control.renderProps({
      context: draft.context,
      agentId: "main",
      sending: false,
    });
    props.onThinkingSelect?.("low", props.sessionKey);
    expect(control.thinkingLevel).toBe("low");
    release.resolve();
    await prefs.ready(draft);
    await draft.gateway.persistModelPreference("main", {});
    expect(prefs.stored()).toEqual({ ...saved, thinkingLevel: expected });
  },
);

it("skips an Effort edit that the catalog withdraws before the profile arrives", async () => {
  const model = (...efforts: string[]) => ({
    id: "gpt-5.6-luna",
    name: "gpt-5.6-luna",
    provider: "openai",
    reasoning: true,
    thinkingLevels: efforts.map((level) => ({ id: level, label: level })),
  });
  let catalog: object = { models: [model("low", "xhigh")], pendingProviders: ["late"] };
  const saved = { thinkingLevel: "low" };
  const prefs = identityPreferences(true, async () => catalog as never, {
    [migrationKey]: true,
    [mainKey]: saved,
  });
  const release = createDeferred();
  prefs.beforeRead.mockImplementationOnce(() => release.promise);
  const draft = prefs.make();
  const control = draft.place.modelControl;
  await vi.waitFor(() => expect(control.metadataRead).toBeDefined());
  await control.metadataRead;
  const props = control.renderProps({ context: draft.context, agentId: "main", sending: false });
  props.onThinkingSelect?.("xhigh", props.sessionKey);
  expect(control.thinkingLevel).toBe("xhigh");
  catalog = { models: [model("low")] };
  invalidateChatMetadataStore(draft.context.gateway.snapshot.client!);
  props.onModelPickerOpen?.();
  await vi.waitFor(() => expect(control.thinkingLevel).toBe(""));
  release.resolve();
  await prefs.ready(draft);
  await draft.gateway.persistModelPreference("main", {});
  expect(prefs.stored()).toEqual(saved);
});
