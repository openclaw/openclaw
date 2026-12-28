/* @vitest-environment jsdom */

import type * as UI from "openclaw/plugin-sdk/control-ui";
import { expect, it, onTestFinished, vi } from "vitest";
import plugin from "./control-ui.js";
import type { MaintenanceStatus } from "./maintenance-contract.js";
import type { ScribeJob } from "./scribes-state.js";
import type { StoresSnapshot } from "./stores-contract.js";

const answers: Record<string, unknown> = {
  stores_snapshot: { defaultAgent: "main", agents: [], stores: [] },
  status: {
    agent: "main",
    vault: "vault-1",
    scope: "private",
    store: "ready",
    snapshot: "s1",
    records: 614,
    writesEnabled: true,
  },
  ontology: {
    view: "catalog",
    nextOffset: null,
    definitions: [{ name: "person", label: "Person", primitive: "entity", recordCount: 410 }],
  },
  recent: { items: [], upperSequence: 0, nextBefore: null },
  records_detail: { records: [], total: 0, offset: 0, nextOffset: null },
};

function mount(
  held: string[] = [],
  failing: string[] = [],
  props: Record<string, string> = {},
  fixture?: {
    actions: Record<string, unknown>;
    page?: { sessions: unknown[]; hasMore: boolean };
    roster?: unknown[];
    admin?: boolean;
    jobs?: Pick<
      ScribeJob,
      | "id"
      | "effectiveAgentId"
      | "declarationKey"
      | "enabled"
      | "sessionKey"
      | "sessionTarget"
      | "state"
    >[];
  },
) {
  const calls: string[] = [];
  const actionAnswers = { ...answers, ...fixture?.actions };
  const roster = vi.fn(() => fixture?.roster ?? []);
  const gates = new Map(held.map((name) => [name, Promise.withResolvers<void>()]));
  const request = vi.fn(
    async (
      method: string,
      params?: {
        actionId?: string;
        payload?: unknown;
        key?: string;
        search?: string;
        agentId?: string;
        includeDisabled?: boolean;
      },
    ) => {
      const name = method === "cron.list" ? "scribes" : (params?.actionId ?? method);
      calls.push(name);
      await gates.get(name)?.promise;
      gates.delete(name);
      if (method !== "plugins.sessionAction") {
        if (method === "knowledge.memoryImport.status") {
          return actionAnswers[method] ?? {};
        }
        if (method === "sessions.create") {
          return { key: "agent:main:dock:review" };
        }
        if (method === "sessions.describe") {
          return {
            session: fixture?.page?.sessions.find(
              (row) =>
                typeof row === "object" && row !== null && "key" in row && row.key === params?.key,
            ),
          };
        }
        return method === "cron.list"
          ? {
              jobs: (fixture?.jobs ?? []).filter(
                (job) =>
                  (!params?.agentId || params.agentId === job.effectiveAgentId) &&
                  (job.enabled || params?.includeDisabled),
              ),
            }
          : method === "sessions.list" && !params?.search && fixture
            ? (fixture.page ?? { sessions: [], hasMore: false })
            : { sessions: [] };
      }
      const answer = actionAnswers[name];
      return name in actionAnswers && !failing.includes(name)
        ? { ok: true, result: typeof answer === "function" ? answer(params?.payload) : answer }
        : { ok: false, error: `${name} failed` };
    },
  );
  const registerPage = vi.fn<(page: UI.ControlUiPage) => () => void>(() => () => {});
  const controller = new AbortController();
  const host = {
    pluginId: "knowledge",
    signal: controller.signal,
    connection: {
      connected: true,
      canRead: true,
      canWrite: fixture?.admin ?? false,
      canAdmin: fixture?.admin ?? false,
    },
    redact: (text: string) => text,
    request,
    onEvent: () => () => {},
    subscribe: vi.fn<UI.ControlUiHost["subscribe"]>(() => () => {}),
    sessions: {
      get rows() {
        return roster();
      },
    },
    agents: { rows: [{ id: "main", name: "Main" }], selectedId: "main", defaultId: "main" },
    navigation: { openPage: vi.fn() },
    ui: {
      registerPage,
      registerNavigation: () => () => {},
      registerPanel: () => () => {},
    },
  } as unknown as UI.ControlUiHost;
  void plugin.activate(host);
  const context: UI.ControlUiViewContext = {
    host,
    props,
    signal: controller.signal,
    presented: true,
    mountDefault: () => () => {},
  };
  const view = registerPage.mock.calls[0]![0].mount(document.body, context);
  onTestFinished(() => {
    controller.abort();
    view?.dispose?.();
    document.body.replaceChildren();
  });
  const release = (name: string) => gates.get(name)?.resolve();
  const update = (nextProps: Record<string, string>) =>
    view?.update?.({ ...context, props: nextProps });
  return { calls, release, gates, request, roster, host, update };
}

const mountView = (props: Record<string, string>, actions: Record<string, unknown> = {}) =>
  mount([], [], props, { actions });

const $ = (selector: string) => document.querySelector<HTMLElement>(selector);
const tab = (name: string) =>
  [...document.querySelectorAll<HTMLButtonElement>(".knowledge-tab")].find((node) =>
    node.textContent!.startsWith(name),
  )!;
const shows = (text: string) =>
  vi.waitFor(() => expect($(".knowledge-content")!.textContent).toContain(text));

it("uses the same agent names for import failures as the Knowledge page", async () => {
  const { host } = mount(
    [],
    [],
    {},
    {
      admin: true,
      actions: {
        "knowledge.memoryImport.status": { agents: [{ id: "main", status: "failed" }] },
      },
    },
  );
  Object.assign(host.agents, { rows: [{ id: "main", name: "main" }] });
  const failure = () => $(".knowledge-memory-import")?.textContent;
  await vi.waitFor(() => expect(failure()).toContain("main couldn’t copy all memories."));
  Object.assign(host.agents, { rows: [{ id: "main", name: "Ember" }] });
  for (const [notify] of vi.mocked(host.subscribe).mock.calls) {
    notify();
  }
  await vi.waitFor(() => expect(failure()).toContain("Ember couldn’t copy all memories."));
});

it("schedules only weekly consolidation for a new writable store without running it at setup", async () => {
  const { request, calls } = mount(
    [],
    [],
    {},
    {
      admin: true,
      actions: {
        stores_snapshot: {
          defaultAgent: "main",
          agents: [{ id: "main", name: "Main", supported: true, binding: "agent:main" }],
          stores: [
            {
              binding: "agent:main",
              kind: "isolated",
              owner: "main",
              members: ["main"],
              state: "unprovisioned",
            },
          ],
        },
        status: { agent: "main", writesEnabled: true, store: "unprovisioned", vault: "" },
        scribe_preflight: { missing: [] },
      },
    },
  );
  await vi.waitFor(() => expect(calls).toContain("cron.add"));
  expect(request).toHaveBeenCalledWith(
    "cron.add",
    expect.objectContaining({
      agentId: "main",
      sessionKey: "agent:main:dock:review",
      sessionTarget: "current",
      enabled: true,
      declarationKey: "knowledge:scribe:claim-consolidation",
      schedule: expect.objectContaining({ expr: "45 3 * * 0" }),
      payload: expect.objectContaining({ message: expect.stringContaining("review 6 pages") }),
    }),
  );
  expect(calls.filter((name) => name.startsWith("cron."))).toEqual(["cron.add"]);
});

it.each([
  { owner: "main", enabled: false },
  { owner: "research", enabled: true },
])(
  "keeps the shared store's consolidation under $owner and an explicit Browse kind across agents",
  async ({ owner, enabled }) => {
    const members = ["main", "research"];
    const { calls, request, host } = mount(
      [],
      [],
      {},
      {
        admin: true,
        actions: {
          stores_snapshot: {
            defaultAgent: "main",
            agents: members.map((id) => ({ id, binding: "named:team", name: id, supported: true })),
            stores: [
              { binding: "named:team", kind: "named", label: "Team", members, state: "ready" },
            ],
          },
          status: {
            agent: "main",
            writesEnabled: true,
            store: "ready",
            vault: "vault-1",
            records: 614,
          },
          scribe_preflight: { missing: [] },
        },
        jobs: [
          {
            id: "review",
            effectiveAgentId: owner,
            declarationKey: "knowledge:scribe:claim-consolidation",
            enabled,
            state: {},
          },
        ],
      },
    );
    await shows("No recent activity");
    expect(calls.filter((name) => name.startsWith("cron."))).toEqual([]);
    expect(calls).not.toContain("sessions.create");
    const original = request.getMockImplementation()!;
    request.mockImplementation(async (method, params) => {
      if (method === "plugins.sessionAction" && params?.actionId === "agent_query") {
        const { operation } = params.payload as { operation: string };
        return operation === "status"
          ? { ok: true, result: { ...(answers.status as object), agent: "research" } }
          : original(method, { ...params, actionId: operation });
      }
      return original(method, params);
    });
    tab("Browse").click();
    await shows("Nothing here yet");
    [...document.querySelectorAll<HTMLButtonElement>(".knowledge-kind-switch button")]
      .find((button) => button.textContent === "Connections")!
      .click();
    await vi.waitFor(() => expect($(".knowledge-browse")!.dataset.kind).toBe("relationship"));
    const agent = document.querySelector<HTMLSelectElement>(".knowledge-agent-select select")!;
    agent.value = "research";
    agent.dispatchEvent(new Event("change"));
    await shows("No recent activity");
    tab("Browse").click();
    await shows("Nothing here yet");
    expect($(".knowledge-browse")!.dataset.kind).toBe("relationship");
    expect(vi.mocked(host.navigation.openPage).mock.lastCall?.[0].params).toMatchObject({
      agent: "research",
      kind: "relationship",
    });
  },
);

it("reports unsuccessful links as counts on a completed maintenance result", async () => {
  const finishedAt = "2026-12-04T03:30:00Z";
  const status: MaintenanceStatus = {
    enabled: true,
    writesEnabled: true,
    schedule: "30 3 * * *",
    timezone: "UTC",
    nextRunAt: "2026-12-05T03:30:00Z",
    running: false,
    jobs: ["relink"],
    lastRun: {
      trigger: "scheduled",
      slot: finishedAt,
      startedAt: finishedAt,
      finishedAt,
      linked: 0,
      vaults: [1, 3].map((failed) => ({
        binding: "named:garden-" + failed,
        label: "Garden " + failed,
        outcome: "ok" as const,
        partitions: 1,
        scanned: failed,
        linked: 0,
        ambiguous: 0,
        noSubject: 0,
        failed,
      })),
    },
  };
  const { request } = mountView(
    { view: "settings", section: "maintenance" },
    { maintenance_status: status },
  );
  await vi.waitFor(() => {
    const rows = [...document.querySelectorAll(".knowledge-findings p")].map(
      (row) => row.textContent,
    );
    expect(rows).toEqual([
      "Garden 1 · Done · 0 linked · 0 ambiguous · 0 no page named · 1 couldn’t be linked. Maintenance checks again on the next run. · 1 checked in 1 partition",
      "Garden 3 · Done · 0 linked · 0 ambiguous · 0 no page named · 3 couldn’t be linked. Maintenance checks again on the next run. · 3 checked in 1 partition",
    ]);
  });
  expect(
    request.mock.calls.find(([, params]) => params?.actionId === "maintenance_status")?.[1]
      ?.payload,
  ).toEqual({});
});

it("explains the available actions when a shared store name is already taken", async () => {
  const revision = "a".repeat(64);
  const snapshot: StoresSnapshot = {
    revision,
    grants: { revision, entries: [] },
    defaultAgent: "main",
    canChange: true,
    issues: [],
    agents: [
      { id: "main", name: "Main", supported: true, binding: "agent:main" },
      { id: "sprout", name: "Sprout", supported: true, binding: "named:orchard" },
    ],
    stores: [
      {
        binding: "agent:main",
        kind: "isolated",
        owner: "main",
        label: "Main",
        members: ["main"],
        retained: false,
        state: "ready",
        records: 1,
      },
      {
        binding: "named:orchard",
        kind: "named",
        key: "orchard",
        label: "Orchard Notes",
        members: ["sprout"],
        retained: false,
        state: "recovery-required",
        records: null,
      },
    ],
  };
  const { calls } = mountView({ view: "settings" }, { stores_snapshot: snapshot });
  await vi.waitFor(() =>
    expect($(".knowledge-menu-item")?.textContent).toContain("Share this store…"),
  );
  const item = $(".knowledge-menu-item")!;
  Object.assign(item.parentElement!, { hidePopover: () => {} });
  if (!HTMLDialogElement.prototype.showModal) {
    Object.defineProperty(HTMLDialogElement.prototype, "showModal", {
      configurable: true,
      value(this: HTMLDialogElement) {
        this.open = true;
      },
    });
    onTestFinished(() => {
      Reflect.deleteProperty(HTMLDialogElement.prototype, "showModal");
    });
  }
  item.click();
  const dialog = document.querySelector<HTMLDialogElement>(".knowledge-store-dialog")!;
  const name = dialog.querySelector<HTMLInputElement>(".knowledge-field input")!;
  const submit = dialog.querySelector<HTMLButtonElement>(".knowledge-primary")!;
  dialog.querySelector<HTMLInputElement>("#share-sprout")!.click();
  const fill = (value: string) => {
    name.value = value;
    name.dispatchEvent(new Event("input", { bubbles: true }));
  };
  fill("  oRCHARD nOTES  ");
  expect(dialog.querySelector(".knowledge-field small")?.textContent).toBe(
    "A store with this name already exists. Enter a different name, or close this dialog and check “Use shared store…”.",
  );
  expect(submit.disabled).toBe(true);
  fill("Seed Ledger");
  expect(dialog.querySelector(".knowledge-field .knowledge-error")).toBeNull();
  expect(submit.disabled).toBe(false);
  expect(calls).not.toContain("stores_change");
});

it.each([true, false])(
  "uses exact roster names only with a partial grant list (%s)",
  async (hasMore) => {
    const key = (name: string) => `agent:main:discord:channel:${name}`;
    const cold = key("100"),
      prefix = key("200"),
      missing = key("300"),
      current = key("400"),
      candidate = key("500");
    const grantKeys = [
      cold,
      prefix,
      missing,
      current,
      ...Array.from({ length: 496 }, (_, i) => key(`grant-${i}`)),
    ];
    const listed = {
      sessions: [
        { key: current, chatType: "channel", displayName: "Current channel name" },
        { key: prefix + ":thread:1", chatType: "channel", label: "Different thread" },
        { key: candidate, chatType: "channel", label: "New grant candidate" },
        { key: "agent:main:dashboard:unrelated", chatType: "direct" },
        ...Array.from({ length: 496 }, (_, i) => ({ key: key(`grant-${i}`), chatType: "channel" })),
      ],
      hasMore,
    };
    const { request, roster, calls } = mount(
      [],
      [],
      { view: "settings" },
      {
        actions: {
          stores_snapshot: {
            defaultAgent: "main",
            agents: [],
            stores: [],
            canChange: true,
            issues: [],
            grants: {
              revision: "a".repeat(64),
              entries: grantKeys.map((sessionKey) => ({
                sessionKey,
                agent: "main",
                access: "read",
              })),
            },
          },
          stores_grant: { outcome: "conflict", message: "Access changed" },
        },
        page: listed,
        roster: [
          { key: cold, chatType: "channel", displayName: "Operations room" },
          { key: current, chatType: "channel", label: "Old channel name" },
          {
            key: missing.replace("agent:main:", "agent:other:"),
            chatType: "channel",
            label: "Other agent",
          },
          { key: missing, chatType: "channel", derivedTitle: "Not a channel name" },
          { key: key("600"), chatType: "channel", label: "Not a picker candidate" },
        ],
      },
    );
    await shows("Session access");
    const panel = $(".knowledge-grants")!;
    const rows = [...panel.querySelectorAll("[role=listitem]")];
    expect(rows).toHaveLength(500);
    expect(rows.slice(0, 4).map((row) => row.querySelector("strong")?.textContent)).toEqual([
      hasMore ? "Operations room" : cold,
      prefix,
      missing,
      "Current channel name",
    ]);
    expect(rows[1]?.textContent).not.toContain("No known session");
    expect(rows[2]?.textContent?.includes("No known session")).toBe(!hasMore);
    expect(panel.textContent).not.toContain("Other agent");
    expect(rows[0]?.querySelector("small")?.textContent).toBe(hasMore ? cold : undefined);
    const picker = panel.querySelector<HTMLSelectElement>('select[aria-label="Session"]')!;
    expect([...picker.options].map(({ value }) => value)).toEqual(["", candidate]);
    expect(roster).toHaveBeenCalledTimes(hasMore ? 1 : 0);
    expect(
      request.mock.calls.filter(
        ([method, params]) =>
          method.startsWith("sessions.") &&
          !(method === "sessions.list" && params?.search?.startsWith("Scribe · ")),
      ),
    ).toEqual([["sessions.list", { agentId: "main", archived: "all", limit: 500 }]]);
    rows[0]?.querySelector("button")?.click();
    await vi.waitFor(() => expect(calls).toContain("stores_grant"));
    expect(
      request.mock.calls.find(([, params]) => params?.actionId === "stores_grant")?.[1]?.payload,
    ).toMatchObject({ sessionKey: cold, access: "none" });
  },
);

it("checks status beside store facts and shows both tab counts at once", async () => {
  const { calls, release, request } = mount(
    ["stores_snapshot", "status", "scribes"],
    [],
    {},
    {
      actions: {},
      page: { sessions: [{ key: "agent:main:review" }], hasMore: false },
      jobs: [
        {
          id: "review",
          effectiveAgentId: "main",
          declarationKey: "knowledge:scribe:claim-consolidation",
          enabled: true,
          sessionKey: "agent:main:review",
          sessionTarget: "current",
          state: {},
        },
      ],
    },
  );
  await vi.waitFor(() => expect(calls.toSorted()).toEqual(["status", "stores_snapshot"]));
  expect(
    request.mock.calls.find(([, params]) => params?.actionId === "stores_snapshot")?.[1]?.payload,
  ).toEqual({ includeRecordCounts: false });
  expect($(".knowledge-status")!.hidden).toBe(true);
  expect($(".knowledge-copy-pending")).not.toBeNull();
  release("stores_snapshot");
  release("status");
  await shows("No recent activity");
  expect(calls.filter((call) => call === "status")).toHaveLength(1);
  expect($(".knowledge-copy-pending")).toBeNull();
  expect(tab("Browse").querySelector(".knowledge-tab-count-pending")).not.toBeNull();
  release("scribes");
  await vi.waitFor(() => expect(tab("Browse").textContent).toBe("Browse614"));
  expect(tab("Scribes").querySelector(".knowledge-tab-count")?.textContent).toBe("1");
  expect($(".knowledge-tab-count-pending")).toBeNull();
});

it.each([false, true])(
  "opens saved claims and preserves Pages (direct Browse outage: %s)",
  async (unavailable) => {
    const failing = unavailable ? ["ontology"] : [];
    const { request, host, release, update } = mount(
      ["ontology"],
      failing,
      unavailable ? { view: "browse" } : {},
      {
        actions: {
          status: { ...(answers.status as object), records: 204 },
          ontology: { view: "catalog", nextOffset: null, definitions: [] },
        },
      },
    );
    const original = request.getMockImplementation()!;
    request.mockImplementation(async (method, params) => {
      if (
        method !== "plugins.sessionAction" ||
        params?.actionId !== "records_detail" ||
        (params.payload as { kind?: string }).kind !== "claim"
      ) {
        return original(method, params);
      }
      return {
        ok: true,
        result: {
          records: [
            {
              id: "saved_claim",
              kind: "claim",
              type: "fact",
              title: "Deliveries go to Example Garden.",
              lifecycle: "active",
            },
          ],
          total: 204,
          offset: 0,
          nextOffset: 1,
        },
      };
    });
    if (!unavailable) {
      await shows("No recent activity");
      tab("Browse").click();
      update({ agent: "main", vault: "vault-1" });
      update({ agent: "main", vault: "vault-1", view: "browse" });
    }
    release("ontology");
    await shows("Deliveries go to Example Garden.");
    expect(tab("Browse").textContent).toBe("Browse204");
    expect($(".knowledge-browse")!.dataset.kind).toBe("claim");
    expect(vi.mocked(host.navigation.openPage).mock.lastCall?.[0].params).not.toHaveProperty(
      "kind",
    );
    const pages = [
      ...document.querySelectorAll<HTMLButtonElement>(".knowledge-kind-switch button"),
    ].find((button) => button.textContent === "Pages")!;
    pages.click();
    await shows("Nothing here yet");
    expect($(".knowledge-browse")!.dataset.kind).toBe("page");
    expect(host.navigation.openPage).toHaveBeenLastCalledWith(
      expect.objectContaining({ params: expect.objectContaining({ kind: "page" }) }),
      expect.anything(),
    );
    tab("Recent").click();
    await shows("No recent activity");
    tab("Browse").click();
    await shows("Nothing here yet");
    expect($(".knowledge-browse")!.dataset.kind).toBe("page");
    expect(tab("Browse").textContent).toBe("Browse204");
  },
);

it.each([
  ["filter", "Project Orion"],
  ["type", "company"],
  ["origin", "agent_inference"],
])("distinguishes an empty filtered result from an empty store: %s", async (field, value) => {
  mount([], [], {
    view: "browse",
    [field]: value,
    ...(field === "origin" ? { kind: "claim" } : {}),
  });
  await shows("No matching records");
  expect($(".knowledge-content")!.textContent).toContain(
    "Try a different search or clear the filters.",
  );
  expect($(".knowledge-content")!.textContent).not.toContain("Tell your agent in chat");
});

it("ignores an inactive claim-origin filter when browsing pages", async () => {
  mount([], [], { view: "browse", origin: "agent_inference" });
  await shows("Nothing here yet");
});

it("shows a tab's last view again while it refreshes on return", async () => {
  const { gates } = mount();
  await shows("No recent activity");
  tab("Browse").click();
  await shows("Nothing here yet");
  gates.set("recent", Promise.withResolvers<void>());
  tab("Recent").click();
  expect($(".knowledge-content")!.textContent).toContain("No recent activity");
  expect($(".knowledge-view-data")!.inert).toBe(true);
  gates.get("recent")!.resolve();
  await vi.waitFor(() => expect($(".knowledge-view-data")!.inert).toBe(false));
});

it("explains unavailable store vocabulary and points to Review issues", async () => {
  mountView(
    { view: "settings", section: "vocab" },
    {
      ontology: { view: "definitions", available: false, definitions: [], nextOffset: null },
    },
  );
  await shows("Review issues");
  expect([
    $(".knowledge-ontology h2")?.textContent,
    $(".knowledge-ontology > p")?.textContent,
  ]).toEqual([
    "Couldn’t load this store’s vocabulary",
    "You can still read your records, but OpenClaw can’t check their types. Select Review issues for details.",
  ]);
});

it("keeps failed vocabulary out of the view's outcome", async () => {
  mount([], ["ontology"]);
  await shows("No recent activity");
  await vi.waitFor(() => expect($(".knowledge-tab-count-pending")).toBeNull());
  expect($(".knowledge-status")!.hidden).toBe(true);
  expect($(".knowledge-error")).toBeNull();
});

it("gives Browse its page types before the Scribes count arrives", async () => {
  mount(["scribes"], [], { kind: "page" });
  await shows("No recent activity");
  tab("Browse").click();
  await shows("Nothing here yet");
  expect($('[data-facet="person"]')).not.toBeNull();
});

it("lets Browse follow every returned page beyond offset 500", async () => {
  const { request } = mount();
  const original = request.getMockImplementation()!;
  request.mockImplementation(async (method, params) => {
    if (method !== "plugins.sessionAction" || params?.actionId !== "records_detail") {
      return original(method, params);
    }
    const { offset = 0 } = params.payload as { offset?: number };
    const count = Math.min(50, 551 - offset);
    return {
      ok: true,
      result: {
        records: Array.from({ length: count }, (_, index) => ({
          id: `project_${offset + index}`,
          lifecycle: "active",
          title: `Fictional project ${offset + index}`,
          kind: "page",
          type: "project",
        })),
        total: 551,
        offset,
        nextOffset: offset + count < 551 ? offset + count : null,
      },
    };
  });
  await shows("No recent activity");
  tab("Browse").click();
  const next = () =>
    [...document.querySelectorAll<HTMLButtonElement>(".knowledge-pagination button")].find(
      (button) => button.textContent === "Next",
    )!;
  const content = $(".knowledge-content")!;
  const reveal = vi.fn();
  content.scrollIntoView = reveal;
  for (let offset = 0; offset <= 550; offset += 50) {
    await shows(`${offset + 1}–${Math.min(offset + 50, 551)} of 551`);
    expect(next().disabled).toBe(offset === 550);
    if (offset > 0) {
      expect(document.activeElement).toBe(content);
      expect(reveal).toHaveBeenCalledTimes(offset / 50);
    }
    if (offset < 550) {
      next().focus();
      next().click();
    }
  }
  expect($(".knowledge-content")!.textContent).toContain("Fictional project 550");
  expect($(".knowledge-pagination")!.textContent).toContain("complete list");
  expect($(".knowledge-content")!.textContent).not.toContain("cannot page beyond");
});

it("keeps suggestions reachable until focus leaves search for the date filters", async () => {
  mountView(
    { view: "search", since: "2026-11-01" },
    {
      lookup: {
        hits: [{ record: { id: "river", title: "River project", type: "project", kind: "page" } }],
      },
    },
  );
  await shows("Search knowledge");
  const input = document.querySelector<HTMLInputElement>(".knowledge-search input")!;
  input.focus();
  input.value = "River project";
  input.dispatchEvent(new Event("input", { bubbles: true }));
  await vi.waitFor(() =>
    expect($(".knowledge-suggestion")?.textContent?.trim()).toBe("River project"),
  );
  const suggestion = $(".knowledge-suggestion")!;
  suggestion.focus();
  expect(document.activeElement).toBe(suggestion);
  const since = document.querySelector<HTMLInputElement>('input[name="since"]')!;
  since.focus();
  expect(document.activeElement).toBe(since);
  expect($(".knowledge-suggestion")).toBeNull();
  expect(input.value).toBe("River project");
  expect(since.value).toBe("2026-11-01");
  input.focus();
  input.dispatchEvent(new Event("input", { bubbles: true }));
  const escape = () =>
    input.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
    );
  expect(escape()).toBe(false);
  expect(escape()).toBe(true);
});

it("explains the ranked search display limit when another page exists", async () => {
  mountView(
    { view: "search", q: "lunar garden", offset: "500" },
    {
      grep: {
        hits: Array.from({ length: 20 }, (_, index) => ({
          record: {
            id: `garden-${501 + index}`,
            title: `Lunar garden note ${501 + index}`,
            kind: "page",
            type: "project",
            lifecycle: "active",
          },
          citation: { revision: 1, path: "project/garden.md" },
          snippet: { text: "Synthetic garden note" },
        })),
        index: { state: "ready", snapshot: "s1" },
        coverage: { complete: true },
        total: 521,
        nextOffset: 520,
      },
    },
  );
  await shows("521 matches");
  expect($(".knowledge-content .knowledge-notice")?.textContent).toBe(
    "OpenClaw shows up to 520 results per search. Narrow your search to focus the results.",
  );
});

it("names the current-store action when a link names a different store", async () => {
  mount([], [], { agent: "main", vault: "other-vault", record: "synthetic_reference" });
  await shows("This link belongs to a different knowledge store");
  expect($(".knowledge-content .knowledge-empty p")?.textContent).toBe(
    "Nothing from the linked store was opened. Select Open current store to go to this agent’s store.",
  );
});

it.each(["claim", "page"] as const)("labels unverified sources on a %s", async (kind) => {
  const evidence = {
    path: "artifacts/notes.txt",
    sha256: "a".repeat(64),
    start_line: 40,
    end_line: 40,
    verified: false,
    excerpt: "",
    excerptTruncated: false,
  };
  mountView(
    { record: "synthetic_citation" },
    {
      record_detail: {
        view: "content",
        record: {
          id: "synthetic_citation",
          kind,
          type: kind === "page" ? "meeting" : "decision",
          title: "Fictional garden notes",
          assertionOrigin: kind === "claim" ? "user_belief" : undefined,
          path: "fictional-garden.md",
          hash: "b".repeat(64),
          revision: 1,
          lifecycle: "active",
          valid: false,
          body: "The garden team will start with one seed tray.",
        },
        content: { offset: 0, totalChars: 45, nextOffset: null },
        evidence: [evidence],
        evidenceTotal: 1,
        evidenceSourceTotal: 1,
        sourceFiles: kind === "page" ? [{ evidence, citations: 0 }] : [],
      },
    },
  );
  await shows("Fictional garden notes");
  expect($(".knowledge-content")?.textContent).not.toMatch(/Learned in|Session not recorded/);
  const badge = kind === "claim" ? ".knowledge-claim-meta" : ".knowledge-source-file";
  const citation = $(".knowledge-evidence .knowledge-source-reference")?.closest("figure");
  expect([
    $(badge + " .knowledge-unverified")?.textContent?.trim(),
    citation?.querySelector(":scope > strong")?.textContent,
    citation?.querySelector(".knowledge-unverified")?.textContent,
    citation?.querySelector(":scope > p")?.textContent,
  ]).toEqual([
    "Source not verified",
    "Source not verified",
    "Source not verified",
    "OpenClaw couldn’t verify the saved file or the cited passage.",
  ]);
});

it("points to Recent or Browse when the selected record is unavailable", async () => {
  mountView(
    { record: "synthetic_missing" },
    {
      record_detail: {
        view: "content",
        record: null,
        content: { offset: 0, totalChars: 0, nextOffset: null },
        issues: [],
      },
    },
  );
  await shows("Record unavailable");
  expect($(".knowledge-content .knowledge-empty p")?.textContent).toBe(
    "This record isn’t available in the store you’re viewing. Choose Recent or Browse to find another record.",
  );
});

it.each([false, true])(
  "shows every corrected copy for a pre-existing replacement: %s",
  async (existing) => {
    const currentId = "delivery-current";
    const originals = ["delivery-old-one", "delivery-old-two"];
    const bodies = [
      "Delivery is due on May 22.",
      "Delivery on May 15.",
      "We agreed to deliver on May 15.",
    ];
    const records = [currentId, ...originals].map((id, index) => ({
      id,
      kind: "claim",
      type: "fact",
      title: bodies[index],
      body: bodies[index],
      hash: "0".repeat(64),
      revision: 1,
      lifecycle: index ? "superseded" : "active",
      valid: true,
      metadata: index ? { superseded_by: currentId } : existing ? {} : { supersedes: originals[0] },
    }));
    const { update } = mount(
      [],
      [],
      { record: currentId },
      {
        actions: {
          record_detail: ({ id }: { id: string }) => ({
            record: records.find((record) => record.id === id),
            content: { offset: 0, totalChars: 30, nextOffset: null },
          }),
          history: ({ id, offset = 0 }: { id: string; offset?: number }) => ({
            entries: [],
            mutations:
              id === currentId
                ? [
                    {
                      state: "published",
                      operation: "correct",
                      replacementId: currentId,
                      targetId: originals[offset ? 1 : 0],
                    },
                  ]
                : [],
            nextOffset: id === currentId && offset === 0 ? 50 : null,
          }),
          connections_detail: { connections: [], total: 0, nextOffset: null },
        },
      },
    );
    await vi.waitFor(() =>
      expect(
        [...document.querySelectorAll(".knowledge-version button")].map((node) => node.textContent),
      ).toEqual([bodies[0], bodies[2], bodies[1]]),
    );
    expect(document.querySelector<HTMLElement>(".knowledge-versions")!.hidden).toBe(false);
    update({ record: originals[1]! });
    await vi.waitFor(() =>
      expect(document.querySelector(".knowledge-version-viewing button")?.textContent).toBe(
        bodies[2],
      ),
    );
    expect(
      [...document.querySelectorAll(".knowledge-version button")].map((node) => node.textContent),
    ).toEqual([bodies[0], bodies[2], bodies[1]]);
  },
);

it.each([
  ["page", "active", 1],
  ["page", "active", 2],
  ["page", "withdrawn", 2],
  ["claim", "active", 2],
  ["relationship", "active", 2],
])("offers earlier versions of a %s (%s) with %i saved", async (kind, lifecycle, count) => {
  const saved = { id: "fictional_garden", path: "fictional-garden.md", provenance: "agent" };
  const current =
    "## State\nTwelve beds.\n\n## Notes\n- a\n- b\n- c\n- d\n- e\n- f\n- [Shed](old.md)\n";
  const older =
    "## State\nEight beds.\n\n## Notes\n- a\n- b\n- c\n- d\n- e\n- f\n- [Shed](new.md)\n";
  const pages = [{ attemptedChars: 30000, budgetChars: 24000 }];
  const saves = [
    () => {
      throw new Error("Edit conflict: record changed.");
    },
    () => ({ state: "rejected", message: "Nothing was saved.", budget: { pages } }),
    () => ({ state: "published" }),
  ];
  const failing = ["history"];
  const { calls, request, host, update } = mount(
    [],
    failing,
    { record: saved.id },
    {
      admin: true,
      actions: {
        record_detail: {
          view: "content",
          record: {
            ...saved,
            kind,
            type: "project",
            title: "Fictional garden",
            hash: `hash-${count}`,
            revision: count,
            lifecycle,
            valid: true,
            body: current,
          },
          content: { offset: 0, totalChars: 12, nextOffset: null },
        },
        history: {
          entries: Array.from({ length: count }, (_, index) => ({
            ...saved,
            sequence: count - index,
            at: `2026-12-11T12:00:0${count - index}.000Z`,
            revision: count - index,
            hash: `hash-${count}`,
          })),
          mutations: [],
          nextOffset: null,
        },
        revision: ({ sequence }: { sequence: number }) => ({
          title: sequence === count ? "Fictional garden" : "Old garden",
          raw: sequence === count ? current : `---\naliases: [Old name]\n---\n${older}`,
          content: { nextOffset: null },
        }),
        save_page: () => saves.shift()!(),
      },
    },
  );
  await shows("history failed");
  await shows("Twelve beds.");
  failing.pop();
  [...document.querySelectorAll("button")].find((node) => node.textContent === "Retry")!.click();
  await vi.waitFor(() =>
    expect($(".knowledge-content")!.textContent).not.toContain("history failed"),
  );
  const rename = (name: string) => {
    Object.assign(host.agents, { rows: [{ id: "main", name }] });
    vi.mocked(host.subscribe).mock.calls.forEach(([notify]) => notify());
  };
  for (const [name, fails] of [
    ["Ember", true],
    ["Main", false],
  ] as const) {
    failing.splice(0, 1, ...(fails ? ["history"] : []));
    rename(name);
    await vi.waitFor(() =>
      expect($(".knowledge-content")!.textContent!.includes("history failed")).toBe(fails),
    );
  }
  expect(document.querySelectorAll('[title="Versions"]')).toHaveLength(count - 1);
  expect($(".knowledge-inline-facts")!.hidden).toBe(false);
  if (count > 1) {
    HTMLElement.prototype.hidePopover = () => {};
    const earlier = document.querySelectorAll<HTMLElement>('[role="menuitemradio"]')[1]!;
    expect(earlier.textContent).toContain("revision 1");
    earlier.click();
    await shows("Eight beds.");
    expect($(".knowledge-entity-header h2")!.textContent).toBe("Old garden");
    expect($(".knowledge-entity-grid")!.hidden).toBe(true);
    expect($(".knowledge-inline-facts")!.hidden).toBe(true);
    expect($(".knowledge-technical-details pre")!.textContent).toContain("Old name");
    expect(request).toHaveBeenCalledWith(
      "plugins.sessionAction",
      expect.objectContaining({ payload: expect.objectContaining({ sequence: 1 }) }),
    );
    failing.splice(0, 1, "revision");
    rename("Ember");
    await vi.waitFor(() => expect($(".knowledge-page")!.textContent).toContain("Couldn’t refresh"));
    expect($(".knowledge-content")!.textContent).toContain("Eight beds.");
    const restoreButton = () =>
      [...document.querySelectorAll("button")].find(
        (node) => node.textContent === "Restore" && !node.hidden,
      );
    const restore = restoreButton();
    expect(Boolean(restore)).toBe(kind === "page" && lifecycle === "active");
    if (restore) {
      HTMLDialogElement.prototype.showModal = () => {};
      HTMLDialogElement.prototype.close = () => {};
      restore.click();
      expect($("dialog details")!.hasAttribute("open")).toBe(false);
      expect($("dialog pre")!.textContent).toBe(
        "− title: Fictional garden\n+ title: Old garden\n  ## State\n− Twelve beds.\n+ Eight beds.\n  \n  ## Notes\n  - a\n…\n  - d\n  - e\n  - f\n− - [Shed](old.md)\n+ - [Shed](new.md)\n  \n",
      );
      update({ record: "" });
      expect($("dialog")).toBeNull();
      expect(calls).not.toContain("save_page");
      failing.length = 0;
      update({ record: saved.id });
      await shows("Twelve beds.");
      await vi.waitFor(() => expect($(".knowledge-view-data")?.inert).toBeFalsy());
      document.querySelectorAll<HTMLElement>('[role="menuitemradio"]')[1]!.click();
      await vi.waitFor(() => expect(restoreButton()).toBeDefined());
      vi.stubGlobal("crypto", { getRandomValues: (bytes: Uint8Array) => bytes.fill(171) });
      restoreButton()!.click();
      vi.unstubAllGlobals();
      for (const reason of ["page just changed", "30,000 characters"]) {
        $("dialog .knowledge-primary")!.click();
        await vi.waitFor(() => expect($("dialog")!.textContent).toContain(reason));
      }
      $("dialog .knowledge-primary")!.click();
      await vi.waitFor(() =>
        expect(request).toHaveBeenCalledWith(
          "plugins.sessionAction",
          expect.objectContaining({
            actionId: "save_page",
            payload: expect.objectContaining({
              requestId: "abababab-abab-abab-abab-abababababab",
              title: "Old garden",
              body: older,
              expectedHash: "hash-2",
              expectedRevision: 2,
            }),
          }),
        ),
      );
      await shows("Twelve beds.");
    }
  }
});
