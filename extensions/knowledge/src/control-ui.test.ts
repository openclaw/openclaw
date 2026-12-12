/* @vitest-environment jsdom */

import type * as UI from "openclaw/plugin-sdk/control-ui";
import { expect, it, onTestFinished, vi } from "vitest";
import plugin from "./control-ui.js";
import type { MaintenanceStatus } from "./maintenance-contract.js";
import type { StoresSnapshot } from "./stores-contract.js";

// Knowledge answers for the default agent's ready store.
const answers: Record<string, unknown> = {
  stores_snapshot: { defaultAgent: "main", agents: [], stores: [] },
  status: { agent: "main", vault: "vault-1", scope: "private", store: "ready", snapshot: "s1" },
  ontology: {
    view: "catalog",
    nextOffset: null,
    definitions: [{ name: "person", label: "Person", primitive: "entity", recordCount: 410 }],
  },
  recent: { items: [], upperSequence: 0, nextBefore: null },
  records_detail: { records: [], total: 0, offset: 0, nextOffset: null },
};

// Mounts the page on a fake host. Each `held` answer ("scribes" is the Scribes count's job
// list) waits until the test releases it; each `failing` action is refused.
function mount(
  held: string[] = [],
  failing: string[] = [],
  props: Record<string, string> = {},
  fixture?: {
    actions: Record<string, unknown>;
    page: { sessions: unknown[]; hasMore: boolean };
    roster: unknown[];
  },
) {
  const calls: string[] = [];
  const actionAnswers = { ...answers, ...fixture?.actions };
  const subscribers = new Set<() => void>();
  const agents = [{ id: "main", name: "Main" }];
  const roster = vi.fn(() => fixture?.roster ?? []);
  const gates = new Map(held.map((name) => [name, Promise.withResolvers<void>()]));
  const request = vi.fn(
    async (method: string, params?: { actionId?: string; payload?: unknown; search?: string }) => {
      const name = method === "cron.list" ? "scribes" : (params?.actionId ?? method);
      calls.push(name);
      await gates.get(name)?.promise;
      gates.delete(name);
      if (method !== "plugins.sessionAction") {
        return method === "cron.list"
          ? { jobs: [] }
          : method === "sessions.list" && !params?.search && fixture
            ? fixture.page
            : { sessions: [] };
      }
      return name in actionAnswers && !failing.includes(name)
        ? { ok: true, result: actionAnswers[name] }
        : { ok: false, error: `${name} failed` };
    },
  );
  const registerPage = vi.fn<(page: UI.ControlUiPage) => () => void>(() => () => {});
  const controller = new AbortController();
  const host = {
    pluginId: "knowledge",
    signal: controller.signal,
    connection: { connected: true, canRead: true, canWrite: false },
    redact: (text: string) => text,
    request,
    onEvent: () => () => {},
    subscribe: (listener: () => void) => {
      subscribers.add(listener);
      return () => subscribers.delete(listener);
    },
    sessions: {
      get rows() {
        return roster();
      },
    },
    agents: { rows: agents, selectedId: "main" },
    navigation: { openPage: vi.fn() },
    ui: { registerPage, registerNavigation: () => () => {}, registerPanel: () => () => {} },
  } as unknown as UI.ControlUiHost;
  void plugin.activate(host);
  const view = registerPage.mock.calls[0]![0].mount(document.body, {
    host,
    props,
    signal: controller.signal,
    presented: true,
    mountDefault: () => () => {},
  });
  onTestFinished(() => {
    controller.abort();
    view?.dispose?.();
    document.body.replaceChildren();
  });
  const release = (name: string) => gates.get(name)?.resolve();
  return {
    calls,
    release,
    gates,
    request,
    roster,
    agents,
    notify: () => subscribers.forEach((fn) => fn()),
  };
}

const $ = (selector: string) => document.querySelector<HTMLElement>(selector);
const tab = (name: string) =>
  [...document.querySelectorAll<HTMLButtonElement>(".knowledge-tab")].find((node) =>
    node.textContent!.startsWith(name),
  )!;
const shows = (text: string) =>
  vi.waitFor(() => expect($(".knowledge-content")!.textContent).toContain(text));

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
  const { request } = mount(
    [],
    [],
    { view: "settings", section: "maintenance" },
    {
      actions: { maintenance_status: status },
      page: { sessions: [], hasMore: false },
      roster: [],
    },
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
  const { calls } = mount(
    [],
    [],
    { view: "settings" },
    {
      actions: { stores_snapshot: snapshot },
      page: { sessions: [], hasMore: false },
      roster: [],
    },
  );
  await vi.waitFor(() =>
    expect($(".knowledge-menu-item")?.textContent).toContain("Share this store…"),
  );
  // jsdom has no native popover or modal methods. The bundled browser proof exercises both.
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
    // Scribes uses separate search queries for its tab count, not for grant names.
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

it("keeps an applied access result visible after refreshing the grants", async () => {
  const sessionKey = "agent:main:discord:channel:team";
  const message = "Access saved. Stopping previously started work is unconfirmed.";
  const snapshot: StoresSnapshot = {
    revision: "a".repeat(64),
    grants: {
      revision: "a".repeat(64),
      entries: [{ sessionKey, agent: "main", access: "read-write" }],
    },
    defaultAgent: "main",
    canChange: true,
    issues: [],
    agents: [],
    stores: [],
  };
  const { request, agents, notify } = mount(
    [],
    [],
    { view: "settings" },
    {
      actions: { stores_snapshot: snapshot },
      page: { sessions: [{ key: sessionKey, chatType: "channel", label: "Team" }], hasMore: false },
      roster: [],
    },
  );
  await shows("Session access");
  const original = request.getMockImplementation()!;
  request.mockImplementation(async (method, params) => {
    if (params?.actionId === "stores_grant") {
      snapshot.grants = {
        revision: "b".repeat(64),
        entries: [{ sessionKey, agent: "main", access: "read" }],
      };
      return { ok: true, result: { outcome: "applied", message, snapshot } };
    }
    return original(method, params);
  });
  const selector = '.knowledge-grants select[aria-label="Access for Team"]';
  const mode = document.querySelector<HTMLSelectElement>(selector)!;
  mode.value = "read";
  mode.dispatchEvent(new Event("change", { bubbles: true }));
  await vi.waitFor(() => {
    expect(document.querySelector<HTMLSelectElement>(selector)?.value).toBe("read");
    expect($(".knowledge-grants .knowledge-dialog-feedback")?.textContent).toBe(message);
    expect($(".knowledge-grants .knowledge-error")).toBeNull();
  });
  agents[0]!.name = "Renamed";
  notify();
  await shows("Renamed");
  expect($(".knowledge-grants .knowledge-dialog-feedback")?.textContent).toBe(message);
  expect(
    request.mock.calls.filter(([, params]) => params?.actionId === "stores_grant"),
  ).toHaveLength(1);
});

it("checks status beside store facts and shows both tab counts at once", async () => {
  const { calls, release, request } = mount(["stores_snapshot", "status", "scribes"]);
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
  await vi.waitFor(() => expect(tab("Browse").textContent).toBe("Browse410"));
  expect($(".knowledge-tab-count-pending")).toBeNull();
});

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
  mount(
    [],
    [],
    { view: "settings", section: "vocab" },
    {
      actions: {
        ontology: { view: "definitions", available: false, definitions: [], nextOffset: null },
      },
      page: { sessions: [], hasMore: false },
      roster: [],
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

it("keeps a failed page total out of the view's outcome", async () => {
  mount([], ["ontology"]);
  await shows("No recent activity");
  await vi.waitFor(() => expect($(".knowledge-tab-count-pending")).toBeNull());
  expect($(".knowledge-status")!.hidden).toBe(true);
  expect($(".knowledge-error")).toBeNull();
});

it("gives Browse its page types before the Scribes count arrives", async () => {
  mount(["scribes"]);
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
  for (let offset = 0; offset <= 550; offset += 50) {
    await shows(`${offset + 1}–${Math.min(offset + 50, 551)} of 551`);
    expect(next().disabled).toBe(offset === 550);
    if (offset < 550) {
      next().click();
    }
  }
  expect($(".knowledge-content")!.textContent).toContain("Fictional project 550");
  expect($(".knowledge-pagination")!.textContent).toContain("complete list");
  expect($(".knowledge-content")!.textContent).not.toContain("cannot page beyond");
});

it("explains the ranked search display limit when another page exists", async () => {
  mount(
    [],
    [],
    { view: "search", q: "lunar garden", offset: "500" },
    {
      actions: {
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
      page: { sessions: [], hasMore: false },
      roster: [],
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
  mount(
    [],
    [],
    { record: "synthetic_citation" },
    {
      actions: {
        record_detail: {
          view: "content",
          record: {
            id: "synthetic_citation",
            kind,
            type: kind === "page" ? "meeting" : "decision",
            title: "Fictional garden notes",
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
      page: { sessions: [], hasMore: false },
      roster: [],
    },
  );
  await shows("Fictional garden notes");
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
  mount(
    [],
    [],
    { record: "synthetic_missing" },
    {
      actions: {
        record_detail: {
          view: "content",
          record: null,
          content: { offset: 0, totalChars: 0, nextOffset: null },
          issues: [],
        },
      },
      page: { sessions: [], hasMore: false },
      roster: [],
    },
  );
  await shows("Record unavailable");
  expect($(".knowledge-content .knowledge-empty p")?.textContent).toBe(
    "This record isn’t available in the store you’re viewing. Choose Recent or Browse to find another record.",
  );
});
