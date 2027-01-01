import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { afterEach, expect, it, vi } from "vitest";
import { createApplicationConfigCapability } from "../../app/config.ts";
import { createConnectionBootstrapCoordinator } from "../../app/connection-bootstrap.ts";
import { createStore } from "../../components/sidebar-attention-store.test-support.ts";
import { SidebarAttentionStoreOwner } from "../../components/sidebar-attention-store.ts";
import { automationRecovery } from "../../lib/cron/reset-recovery.ts";
import { cleanupSolid } from "../../test-helpers/mount-solid.ts";
import { waitForSolid } from "../../test-helpers/solid-settle.ts";
import { cronListResponse, operatorHello } from "./cron-page.test-support.tsx";
import { cronRpc, emitEvent, mountCronPage } from "./cron-rpc.test-support.ts";
import { createCronViewJob } from "./view.test-support.ts";

const jobs = [
  { id: "one", name: "Morning digest", revision: "rev1", wasEnabled: true },
  { id: "two", name: "Travel report", revision: "rev2", wasEnabled: false },
  { id: "three", name: "Expenses", revision: "rev3", wasEnabled: true },
];

function click(selector: string) {
  const button = document.querySelector<HTMLButtonElement>(selector);
  expect(button?.disabled).toBe(false);
  button?.click();
}

const defaults = createApplicationConfigCapability({ resourceBasePath: "" }).current;
const openclawIdEnabled = {
  current: { ...defaults, openclawIdEnabled: true },
  subscribe: () => () => undefined,
};
const restore = '[data-test-id="automation-reset-restore"]';
const confirm = ".confirm-dialog button.primary";
const review = '[data-test-id="automation-reset-jobs"]';
const shown = (selector: string) =>
  waitForSolid(() => expect(document.querySelector(selector)).not.toBeNull());

afterEach(() => {
  cleanupSolid();
  document.body.replaceChildren();
  vi.restoreAllMocks();
});

it("shares the owner review with attention, confirms the exact revisions and reports skipped work", async () => {
  let remaining = jobs;
  const request = cronRpc({
    "models.authStatus": () => ({ ts: 0, providers: [] }),
    "cron.listSuspended": () => ({ jobs: remaining }),
    "cron.reauthorize": () => {
      remaining = [{ ...jobs[2]!, revision: "updated" }];
      return {
        restored: [
          { id: "one", enabled: true },
          { id: "two", enabled: false },
        ],
        skipped: [{ id: "three", reason: "changed" }],
      };
    },
  });
  const { page, gateway } = mountCronPage(request);
  const attention = createStore(gateway, undefined, undefined, openclawIdEnabled);
  attention.activate(SidebarAttentionStoreOwner);
  try {
    await shown(review);
    expect(request.mock.calls.filter(([method]) => method === "cron.listSuspended")).toEqual([
      ["cron.listSuspended", {}],
    ]);
    expect(attention.entries).toContainEqual(
      expect.objectContaining({
        label: "3 automations paused by the reset",
        action: { kind: "navigate", routeId: "cron", search: "?paused" },
      }),
    );
    expect([...page.querySelectorAll(`${review} li`)].map((row) => row.textContent)).toEqual([
      "Morning digest — Previously on",
      "Travel report — Previously off",
      "Expenses — Previously on",
    ]);
    click(restore);
    await shown(confirm);
    expect(document.querySelector(".confirm-dialog")?.textContent).toContain("will stay off");
    click(".confirm-dialog button[autofocus]");
    await waitForSolid(() =>
      expect(document.querySelector<HTMLButtonElement>(restore)?.disabled).toBe(false),
    );
    expect(request.mock.calls.some(([method]) => method === "cron.reauthorize")).toBe(false);
    click(restore);
    await shown(confirm);
    click(confirm);
    await waitForSolid(() =>
      expect(page.textContent).toContain("Turned on: 1. Kept off: 1. Skipped: 1."),
    );
    expect(page.textContent).toContain("Expenses — Changed since you reviewed it");
    expect(request.mock.calls.filter(([method]) => method === "cron.reauthorize")).toEqual([
      ["cron.reauthorize", { jobs: jobs.map(({ id, revision }) => ({ id, revision })) }],
    ]);
    expect(attention.entries).toContainEqual(
      expect.objectContaining({ label: "1 automation paused by the reset" }),
    );
    expect(page.querySelector(review)?.textContent).not.toContain("Travel report");
    remaining = [];
    gateway.emitRetiredEvent({ type: "event", event: "cron.inventory.changed" });
    await waitForSolid(() => expect(page.querySelector(review)).toBeNull());
    expect(
      attention.entries.some(
        (entry) => entry.type === "attention" && entry.kind === "automationReset",
      ),
    ).toBe(false);
  } finally {
    attention.dispose();
    page.remove();
  }
});

it("keeps sandbox streams out of bulk restore and asks the owner to recreate them", async () => {
  const sandbox = {
    id: "stream",
    name: "Build monitor",
    revision: "rev4",
    wasEnabled: true,
    recreate: true,
  };
  let remaining = [jobs[0]!, sandbox];
  const request = cronRpc({
    "cron.listSuspended": () => ({ jobs: remaining }),
    "cron.reauthorize": () => {
      remaining = [sandbox];
      return { restored: [{ id: "one", enabled: true }], skipped: [] };
    },
  });
  const { page } = mountCronPage(request);
  await shown(review);
  expect(page.querySelector(review)?.textContent).toContain(
    "Build monitor — Recreate this automation",
  );
  expect(page.querySelector(`${review} a`)).toBeNull();
  click(restore);
  await shown(confirm);
  click(confirm);
  await waitForSolid(() => expect(page.querySelector(restore)).toBeNull());
  expect(request.mock.calls.filter(([method]) => method === "cron.reauthorize")).toEqual([
    ["cron.reauthorize", { jobs: [{ id: "one", revision: "rev1" }] }],
  ]);
  expect(page.querySelector(review)?.textContent).toBe("Build monitor — Recreate this automation");
});

it("keeps host jobs out of a writer's restore and refreshes for the original profile's admin access", async () => {
  const candidates = ["ordinary", "stale", "unavailable", "incomplete"].map((id) => ({
    id,
    name: id,
    revision: "reviewed",
    wasEnabled: true,
  }));
  const definitions = [
    createCronViewJob("one", {
      enabled: false,
      configRevision: "rev1",
      payload: { kind: "command", argv: ["fixture"] },
    }),
    createCronViewJob("two", {
      enabled: false,
      configRevision: "rev2",
      schedule: { kind: "stream", command: ["fixture"] },
      streamExecutionHost: "gateway",
    }),
    createCronViewJob("three", {
      enabled: false,
      configRevision: "rev3",
      schedule: { kind: "on-exit", command: "fixture" },
    }),
    createCronViewJob("ordinary", { enabled: false, configRevision: "reviewed" }),
    createCronViewJob("stale", {
      enabled: false,
      configRevision: "changed",
      schedule: { kind: "on-exit", command: "fixture" },
    }),
  ];
  let remaining = [...jobs, ...candidates];
  const request = cronRpc({
    "cron.listSuspended": () => ({ jobs: remaining }),
    "cron.get": (params) => {
      if (isRecord(params) && params.id === "incomplete") {
        return { id: "incomplete", configRevision: "reviewed", schedule: {}, payload: {} };
      }
      const definition = definitions.find((job) => isRecord(params) && params.id === job.id);
      if (!definition) {
        throw new Error("Unavailable");
      }
      return definition;
    },
    "cron.reauthorize": () => {
      remaining = remaining.filter(({ id }) => id !== "ordinary");
      return { restored: [{ id: "ordinary", enabled: true }], skipped: [] };
    },
  });
  const { gateway, page } = mountCronPage(request);
  gateway.emitSnapshot({ hello: operatorHello(["operator.write", "operator.read"]) });
  await shown(review);
  for (const { name } of jobs) {
    expect(page.querySelector(review)?.textContent).toContain(
      `${name} — Sign in with the original profile and administrator access`,
    );
  }
  for (const { name } of candidates.slice(1)) {
    expect(page.querySelector(review)?.textContent).toContain(
      `${name} — Couldn’t verify this automation`,
    );
  }
  expect(page.querySelector(restore)?.textContent).toContain("Restore eligible automations");
  click(restore);
  await shown(confirm);
  click(confirm);
  await waitForSolid(() => expect(page.querySelector(restore)).toBeNull());
  expect(request.mock.calls.filter(([method]) => method === "cron.reauthorize")).toEqual([
    ["cron.reauthorize", { jobs: [{ id: "ordinary", revision: "reviewed" }] }],
  ]);
  expect(page.querySelector(review)?.textContent).toContain("administrator access");
  definitions.push(
    createCronViewJob("unavailable", { enabled: false, configRevision: "reviewed" }),
  );
  click('[data-test-id="automation-reset-retry"]');
  await shown(restore);
  expect(page.querySelector(review)?.textContent).not.toContain("unavailable — Couldn’t verify");
  gateway.emitSnapshot({ hello: operatorHello(["operator.admin"]) });
  await shown(restore);
  expect(page.querySelector(review)?.textContent).not.toContain("administrator access");
  page.remove();
});

it("retires the review and its pending confirmation on access loss", async () => {
  const request = cronRpc({
    "cron.listSuspended": () => ({ jobs }),
    "cron.get": () => createCronViewJob("one", { enabled: false, configRevision: "rev1" }),
  });
  const { gateway, page } = mountCronPage(request);
  gateway.emitSnapshot({ hello: operatorHello(["operator.write"]) });
  await shown(review);
  click(restore);
  await shown(confirm);
  gateway.emitSnapshot({ hello: operatorHello(["operator.read"]) });
  await waitForSolid(() => expect(document.querySelector(confirm)).toBeNull());
  expect(page.textContent).not.toContain("Morning digest");
  expect(request.mock.calls.some(([method]) => method === "cron.reauthorize")).toBe(false);
});

it.each(["reply finishes", "explicit review", "access lost"])(
  "defers automatic suspended reads on reconnect: %s",
  async (outcome) => {
    const list = vi.fn(() => ({ jobs }));
    const { client, gateway, page } = mountCronPage(cronRpc({ "cron.listSuspended": list }), {
      render: false,
    });
    const bootstrap = createConnectionBootstrapCoordinator();
    const owner = automationRecovery(gateway);
    const stop = owner.subscribe(() => {});
    try {
      await vi.waitFor(() => expect(owner.state.jobs).toEqual(jobs));
      gateway.emitSnapshot({ phase: "reconnecting", hello: null });
      bootstrap.setForegroundRoute("main");
      bootstrap.setForegroundPane(page, {
        client,
        sessionKey: "main",
        ready: true,
        replyRunId: () => "reply",
      });
      bootstrap.prioritizeReconnect(client);
      gateway.emitSnapshot({ phase: "connected", hello: operatorHello(["operator.cron"]) });
      expect(list).toHaveBeenCalledOnce();
      emitEvent(gateway);
      emitEvent(gateway, "openclawId.people.changed");
      expect(list).toHaveBeenCalledOnce();
      if (outcome === "explicit review") {
        page.routeSearch = "?paused";
        await vi.waitFor(() => expect(owner.state.jobs).toEqual(jobs));
      } else if (outcome === "access lost") {
        gateway.emitSnapshot({ hello: operatorHello(["operator.read"]) });
      }
      bootstrap.completeReply(["main"], "reply");
      await page.settle();
      if (outcome === "access lost") {
        expect(list).toHaveBeenCalledOnce();
        return;
      }
      await vi.waitFor(() => expect(owner.state.jobs).toEqual(jobs));
      expect(list).toHaveBeenCalledTimes(2);
      emitEvent(gateway, "openclawId.people.changed", { activityOnly: true });
      expect(list).toHaveBeenCalledTimes(2);
    } finally {
      stop();
      bootstrap.reset();
      page.remove();
    }
  },
);

it("ignores a delayed list from a previous owner on the same client", async () => {
  const stale = Promise.withResolvers<{ jobs: typeof jobs }>();
  const list = vi.fn().mockReturnValueOnce(stale.promise).mockResolvedValue({ jobs: [] });
  const request = cronRpc({
    "cron.listSuspended": list,
    "models.authStatus": () => ({ ts: 0, providers: [] }),
  });
  const { gateway, page } = mountCronPage(request, { render: false });
  gateway.emitSnapshot({ selfUser: { id: "alice", name: "Alice" } });
  const attention = createStore(gateway, undefined, undefined, openclawIdEnabled);
  try {
    attention.activate(SidebarAttentionStoreOwner);
    await vi.waitFor(() => expect(list).toHaveBeenCalledOnce());
    gateway.emitSnapshot({ selfUser: { id: "bob", name: "Bob" } });
    expect(list).toHaveBeenCalledTimes(2);
    stale.resolve({ jobs });
    await page.settle();
    expect(
      attention.entries.some(
        (entry) => entry.type === "attention" && entry.kind === "automationReset",
      ),
    ).toBe(false);
  } finally {
    attention.dispose();
    page.remove();
  }
});

it("retries a failed read and settles a lost restore answer without repeating it", async () => {
  const list = vi
    .fn()
    .mockRejectedValueOnce(new Error("unavailable"))
    .mockResolvedValueOnce({ jobs })
    .mockResolvedValue({ jobs: [] });
  const request = cronRpc({
    "cron.listSuspended": list,
    "cron.reauthorize": () => {
      throw new Error("lost response");
    },
  });
  const { page } = mountCronPage(request);
  const panel = '[data-test-id="automation-reset-review"]';
  await shown(`${panel} [role=alert]`);
  click(`${panel} button`);
  await shown(restore);
  click(restore);
  await shown(confirm);
  click(confirm);
  await waitForSolid(() => {
    expect(list).toHaveBeenCalledTimes(3);
    expect(page.querySelector(panel)).toBeNull();
  });
  expect(page.textContent).not.toContain("still paused");
  expect(request.mock.calls.filter(([method]) => method === "cron.reauthorize")).toHaveLength(1);
});

it("keeps a lost restore answer away from the next profile", async () => {
  const stale = Promise.withResolvers<{ jobs: typeof jobs }>();
  const list = vi
    .fn()
    .mockResolvedValueOnce({ jobs })
    .mockReturnValueOnce(stale.promise)
    .mockResolvedValue({ jobs: jobs.slice(0, 1) });
  const request = cronRpc({
    "cron.listSuspended": list,
    "cron.reauthorize": () => {
      throw new Error("lost response");
    },
  });
  const { gateway, page } = mountCronPage(request, { render: false });
  gateway.emitSnapshot({ selfUser: { id: "alice", name: "Alice" } });
  const owner = automationRecovery(gateway);
  const stop = owner.subscribe(() => {});
  try {
    await vi.waitFor(() => expect(owner.state.jobs).toEqual(jobs));
    const restoring = owner.restore(async () => true);
    await vi.waitFor(() => expect(list).toHaveBeenCalledTimes(2));
    gateway.emitSnapshot({ selfUser: { id: "bob", name: "Bob" } });
    await vi.waitFor(() => expect(owner.state.jobs).toEqual(jobs.slice(0, 1)));
    stale.resolve({ jobs });
    await restoring;
    expect(owner.state.error).toBeUndefined();
  } finally {
    stop();
    page.remove();
  }
});

it("keeps reset pauses in attention after OpenClaw ID is turned off", async () => {
  const request = cronRpc({
    "cron.list": () => cronListResponse([createCronViewJob("one", { enabled: false })]),
    "cron.listSuspended": () => ({ jobs: jobs.slice(0, 1) }),
    "models.authStatus": () => ({ ts: 0, providers: [] }),
  });
  const { gateway, page } = mountCronPage(request, { render: false });
  const attention = createStore(gateway);
  try {
    attention.activate(SidebarAttentionStoreOwner);
    await waitForSolid(() =>
      expect(attention.entries).toContainEqual(
        expect.objectContaining({ label: "1 automation paused by the reset" }),
      ),
    );
  } finally {
    attention.dispose();
    page.remove();
  }
});

it("leaves the reset review unloaded while OpenClaw ID is off and no automation is off", async () => {
  const list = vi.fn(() => ({ jobs }));
  const request = cronRpc({
    "cron.listSuspended": list,
    "models.authStatus": () => ({ ts: 0, providers: [] }),
  });
  const { gateway, page } = mountCronPage(request, { render: false });
  const attention = createStore(gateway);
  try {
    attention.activate(SidebarAttentionStoreOwner);
    await page.settle();
    expect(list).not.toHaveBeenCalled();
    expect(
      attention.entries.some(
        (entry) => entry.type === "attention" && entry.kind === "automationReset",
      ),
    ).toBe(false);
  } finally {
    attention.dispose();
    page.remove();
  }
});

it("lets a member with cron scope review and restore their own suspended automation without admin scope", async () => {
  const own = jobs.slice(0, 1);
  const request = cronRpc({
    "cron.listSuspended": () => ({ jobs: own }),
    "cron.reauthorize": () => {
      own.splice(0);
      return { restored: [{ id: "one", enabled: true }], skipped: [] };
    },
  });
  const { gateway, page } = mountCronPage(request);
  gateway.emitSnapshot({
    hello: operatorHello(["operator.read", "operator.cron"]),
    selfUser: { id: "member-river", name: "River" },
  });
  await shown(review);
  expect(page.querySelector(review)?.textContent).toContain("Morning digest");
  expect(page.querySelector(review)?.textContent).not.toContain("Travel report");
  click(restore);
  await shown(confirm);
  click(confirm);
  await waitForSolid(() => expect(page.textContent).toContain("Turned on: 1"));
  expect(request.mock.calls.filter(([method]) => method === "cron.reauthorize")).toEqual([
    ["cron.reauthorize", { jobs: [{ id: "one", revision: "rev1" }] }],
  ]);
});
