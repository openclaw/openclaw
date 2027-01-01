import { afterEach, describe, expect, it, vi } from "vitest";
import { createDeferred } from "../../../../test/helpers/promise.ts";
import { invalidateChatMetadataStore } from "../../lib/chat/chat-metadata-cache.ts";
import { loadModelCatalog } from "../../lib/model-catalog-store.ts";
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

describe("a preference write that waits while the catalog changes", () => {
  const model = (ref: string, ...efforts: string[]) => {
    const [provider, id] = ref.split("/");
    const thinkingLevels = efforts.map((level) => ({ id: level, label: level }));
    const agentRuntime = { id: "codex", source: "model" };
    return {
      id,
      name: id,
      provider,
      reasoning: true,
      supportsFastMode: true,
      thinkingLevels,
      agentRuntime,
    };
  };
  type Reply = { models: ReturnType<typeof model>[]; pendingProviders?: string[] };
  const fallback = "openai/gpt-5.6-luna";

  async function open(saved: Record<string, unknown>, first: Reply) {
    let reply: Reply | undefined = first;
    const catalog = vi.fn(async () => {
      if (!reply) {
        throw new Error("refresh failed");
      }
      return reply;
    });
    const prefs = identityPreferences(true, catalog, { [migrationKey]: true, [mainKey]: saved });
    const read = createDeferred();
    const save = createDeferred();
    prefs.beforeRead.mockImplementationOnce(() => read.promise);
    prefs.beforeSave.mockImplementationOnce(() => save.promise);
    const draft = prefs.make();
    const control = draft.place.modelControl;
    await vi.waitFor(() => expect(control.metadataRead).toBeDefined());
    await control.metadataRead;
    const props = () =>
      control.renderProps({ context: draft.context, agentId: "main", sending: false });
    return {
      control,
      prefs,
      read,
      saveElsewhere: (change: Record<string, unknown>) =>
        setEntries(draft, { [mainKey]: { ...(prefs.stored() as object), ...change } }),
      effort: (level: string) => props().onThinkingSelect?.(level, props().sessionKey),
      speed: () => props().onFastModeSelect?.("on", props().sessionKey),
      adopt: async () => {
        read.resolve();
        await prefs.ready(draft);
        await vi.waitFor(() => expect(prefs.beforeSave).toHaveBeenCalledOnce());
      },
      leave: async () => {
        draft.place.selectAgentId("work");
        await vi.waitFor(() => expect(draft.place.agentId).toBe("work"));
        await control.metadataRead?.catch(() => undefined);
      },
      publish: async (next?: Reply) => {
        const calls = catalog.mock.calls.length;
        reply = next;
        invalidateChatMetadataStore(draft.context.gateway.snapshot.client!);
        props().onModelPickerOpen?.();
        await vi.waitFor(() => expect(catalog.mock.calls.length).toBeGreaterThan(calls));
        await control.metadataRead?.catch(() => undefined);
      },
      setDefaultModel: (primary: string) => {
        const roster = draft.context.agents.state.agentsList!;
        roster.agents = roster.agents.map((agent) =>
          agent.id === "main" ? Object.assign({}, agent, { model: { primary } }) : agent,
        );
      },
      refreshElsewhere: async (next?: Reply) => {
        const client = draft.context.gateway.snapshot.client!;
        reply = next;
        invalidateChatMetadataStore(client);
        await loadModelCatalog(client, { agentId: "main" }).catch(() => undefined);
      },
      settle: async () => {
        read.resolve();
        save.resolve();
        await prefs.ready(draft);
        await draft.gateway.persistModelPreference("main", {});
        return prefs.stored();
      },
    };
  }

  const withdrawn = { models: [model(fallback, "low")] };

  it.each([
    { name: "a complete list", replies: [withdrawn] },
    {
      name: "a later list with another provider pending",
      replies: [withdrawn, { ...withdrawn, pendingProviders: ["other"] }],
    },
    { name: "a list before a rejected refresh", replies: [withdrawn, undefined] },
  ])("skips every queued Effort level withdrawn by $name", async ({ replies }) => {
    const saved = { thinkingLevel: "low" };
    for (const adopted of [false, true]) {
      const draft = await open(saved, {
        models: [model(fallback, "low", "high", "xhigh")],
        pendingProviders: ["late"],
      });
      draft.speed();
      draft.effort("high");
      draft.effort("xhigh");
      if (adopted) {
        await draft.adopt();
      }
      for (const reply of replies) {
        await draft.publish(reply);
      }
      expect(await draft.settle()).toEqual({ ...saved, fastMode: true });
    }
  });

  const listed = [model(fallback, "low", "high")];
  const remembered = (ref = "remembered/a", ...efforts: string[]) => ({
    models: [...listed, model(ref, ...(efforts.length ? efforts : ["low", "high"]))],
  });
  const savedHigh = { model: "remembered/a", thinkingLevel: "high" };

  const pending = { pendingProviders: ["other"] };
  const twoProviders = [...remembered().models, model("other/a", "low", "high")];

  it.each<[list: string, reply: Reply | undefined, full: string, short: string]>([
    ["a complete list", remembered(), "low", "low"],
    ["a complete list without the model", { models: listed }, "high", "high"],
    ["a complete list without the level", remembered("remembered/a", "high"), "high", "high"],
    ["a complete list with another provider's model", remembered("other/a"), "high", "high"],
    ["a complete list with two such models", { models: twoProviders }, "low", "high"],
    ["a partial list", { ...remembered(), ...pending }, "low", "high"],
    ["a partial list without the model", { models: listed, ...pending }, "low", "high"],
    [
      "a partial list without the level",
      { ...remembered("remembered/a", "high"), ...pending },
      "high",
      "high",
    ],
    ["a rejected refresh", undefined, "low", "high"],
  ])("settles a queued Effort edit after %s", async (_list, reply, full, short) => {
    for (const [saved, thinkingLevel] of [
      [{ model: "remembered/a" }, full],
      [{ model: "remembered/a", agentRuntime: "codex" }, full],
      [{ model: "a" }, short],
    ] as const) {
      for (const order of ["stays", "list, then leaves", "leaves, then list"]) {
        const draft = await open({ ...saved, thinkingLevel: "high" }, remembered());
        draft.speed();
        await draft.adopt();
        draft.effort("low");
        if (order === "leaves, then list") {
          await draft.leave();
          await draft.refreshElsewhere(reply);
        } else {
          await draft.publish(reply);
        }
        if (order === "list, then leaves") {
          await draft.leave();
        }
        expect({ order, saved: await draft.settle() }).toEqual({
          order,
          saved: { ...saved, thinkingLevel, fastMode: true },
        });
      }
    }
  });

  it.each([
    { name: "clears a removed model", elsewhere: {}, expected: {} },
    {
      name: "clears a removed model of the agent just left",
      elsewhere: {},
      left: true,
      expected: {},
    },
    {
      name: "clears a removed model whose Effort changed elsewhere",
      elsewhere: { thinkingLevel: "low" },
      expected: {},
    },
    {
      name: "keeps another model picked elsewhere",
      elsewhere: { model: fallback, thinkingLevel: "low" },
      expected: { model: fallback, thinkingLevel: "low", fastMode: true },
    },
    {
      name: "keeps a model that returned",
      elsewhere: {},
      returned: true,
      expected: { ...savedHigh, fastMode: true },
    },
    {
      name: "keeps a model that returned for the agent just left",
      elsewhere: {},
      left: true,
      returned: true,
      expected: { ...savedHigh, fastMode: true },
    },
  ])("$name while the repair waits", async ({ elsewhere, returned, left, expected }) => {
    const draft = await open(savedHigh, { models: listed, pendingProviders: ["remembered"] });
    draft.speed();
    await draft.adopt();
    await draft.publish({ models: listed });
    await draft.saveElsewhere(elsewhere);
    if (left) {
      await draft.leave();
    }
    if (returned) {
      await (left ? draft.refreshElsewhere : draft.publish)(remembered());
    }
    expect(await draft.settle()).toEqual(expected);
  });

  it("checks a queued Default edit against the default model of the agent just left", async () => {
    const models = [model(fallback, "low", "high"), model("openai/other", "low")];
    const draft = await open({ thinkingLevel: "low" }, { models });
    draft.speed();
    await draft.adopt();
    draft.effort("high");
    await draft.leave();
    draft.setDefaultModel("openai/other");
    expect(await draft.settle()).toEqual({ thinkingLevel: "low", fastMode: true });
  });

  const [, onCodex] = remembered().models;
  const onOpenClaw = { ...onCodex!, agentRuntime: { id: "openclaw", source: "model" } };
  const onEither = { ...onOpenClaw, runtimeChoices: [{ ...onCodex!, available: true }] };

  it.each([
    { name: "only another runtime", row: onOpenClaw, automatic: "high", codex: "high" },
    { name: "another default runtime", row: onEither, automatic: "high", codex: "low" },
  ])("checks the runtime of a queued Effort edit against $name", async (expected) => {
    const models = [...listed, expected.row];
    for (const replies of [[{ models }], [{ models, ...pending }], [{ models }, undefined]]) {
      for (const [saved, thinkingLevel] of [
        [{ model: "remembered/a" }, expected.automatic],
        [{ model: "remembered/a", agentRuntime: "codex" }, expected.codex],
      ] as const) {
        const draft = await open({ ...saved, thinkingLevel: "high" }, remembered());
        draft.speed();
        await draft.adopt();
        draft.effort("low");
        for (const reply of replies) {
          await draft.publish(reply);
        }
        expect({ replies, saved: await draft.settle() }).toEqual({
          replies,
          saved: { ...saved, thinkingLevel, fastMode: true },
        });
      }
    }
  });

  it("keeps the level of a short ID that now means another provider's model", async () => {
    const saved = { model: "a", thinkingLevel: "high" };
    const draft = await open(saved, remembered());
    draft.speed();
    await draft.adopt();
    await draft.publish();
    expect(draft.control.selected).toBe("a");
    draft.effort("low");
    await draft.publish(remembered("other/a"));
    expect(await draft.settle()).toEqual({ ...saved, fastMode: true });
  });

  it("saves a queued Effort level that is still offered", async () => {
    const draft = await open(
      { thinkingLevel: "low" },
      { models: [model(fallback, "low", "xhigh")], pendingProviders: ["late"] },
    );
    draft.effort("xhigh");
    await draft.publish({ models: [model(fallback, "low", "xhigh")] });
    expect(await draft.settle()).toEqual({ thinkingLevel: "xhigh" });
  });
});
