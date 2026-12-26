/* @vitest-environment jsdom */
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { expect, it, vi } from "vitest";
import type { CronJob } from "../../../api/types.ts";
import type { AutomationCreationRow } from "../../../lib/chat/automation-creation-card.ts";
import { showToast } from "../../../lib/toast.ts";
import { createCronJob } from "../../../test-helpers/cron.ts";
import { gatewayRequestError } from "../../../test-helpers/gateway-errors.test-support.ts";
import { gatewayEventFrame } from "../../../test-helpers/gateway-frames.test-support.ts";
import { flush, waitForSolid } from "../../../test-helpers/solid-settle.ts";
import { mountPlan } from "./chat-created-automations.test-support.tsx";

vi.mock(import("../../../lib/toast.ts"), async (original) => ({
  ...(await original()),
  showToast: vi.fn(() => true),
}));

type Card = ReturnType<typeof mountPlan>;

function createdSlot(jobId: string): AutomationCreationRow {
  return { slotId: "slot-" + jobId, name: "Saved job", jobId };
}
const triggers = (card: Card) => [
  ...card.container.querySelectorAll<HTMLButtonElement>(".chat-created-automations__menu-trigger"),
];
const subtitle = (card: Card) =>
  card.container.querySelector(".chat-created-automations__link small")?.textContent;
async function action(card: Card, value: "toggle" | "run" | "open", index = 0) {
  triggers(card)[index]!.click();
  return waitForSolid(() => {
    const item = card.container.querySelector<HTMLElement>(`[data-value="${value}"]`);
    expect(item).not.toBeNull();
    return item!;
  });
}
const menuValues = (card: Card) =>
  [...card.container.querySelectorAll<HTMLElement>("[data-value]")].map((item) =>
    item.getAttribute("data-value"),
  );

it("keeps the first saved job focused when another is confirmed", async () => {
  const alpha = createCronJob("a", "Morning digest");
  const beta = createCronJob("b", "Evening digest");
  const first = createdSlot(alpha.id);
  const card = mountPlan(
    [first],
    (_method, params) => (asOptionalRecord(params)?.id === alpha.id ? alpha : beta),
    undefined,
    true,
  );
  await waitForSolid(() => expect(triggers(card)).toHaveLength(1));
  const group = card.getByRole("group");
  const row = card.getByRole("listitem");
  const trigger = triggers(card)[0]!;
  trigger.focus();
  card.setPlan({ grouped: true, rows: [createdSlot(beta.id), { ...first }] });
  await waitForSolid(() => expect(triggers(card)).toHaveLength(2));
  expect(card.getByRole("group")).toBe(group);
  expect(card.getAllByRole("listitem")[1]).toBe(row);
  expect(document.activeElement).toBe(trigger);
  expect(card.request).toHaveBeenCalledTimes(2);
});

it("restores current automation names, schedules and menus without rereading on scroll back", async () => {
  const renamed = createCronJob("a", "Daily digest", { displayName: "Evening digest" });
  const unchanged = createCronJob("b", "Saved job", { enabled: false });
  const card = mountPlan([createdSlot("a"), createdSlot("b")], (_method, params) =>
    asOptionalRecord(params)?.id === "a" ? renamed : unchanged,
  );
  await waitForSolid(() => expect(triggers(card)).toHaveLength(2));
  card.unmount();
  const history = card.render();
  expect(history.queryAllByRole("status")).toHaveLength(0);
  const actions = history.getByRole("button", { name: "More actions for Evening digest" });
  expect(actions.hasAttribute("title")).toBe(false);
  expect(history.getByRole("link", { name: /Saved job/ }).textContent).toContain("Paused");
  expect(card.request).toHaveBeenCalledTimes(2);
});

it("rechecks visibility after changes while the card is offscreen", async () => {
  const job = createCronJob("a", "Evening digest");
  const later = Promise.withResolvers<CronJob>();
  const card = mountPlan(
    [createdSlot(job.id)],
    vi.fn().mockResolvedValueOnce(job).mockReturnValue(later.promise),
  );
  await waitForSolid(() => expect(triggers(card)).toHaveLength(1));
  card.unmount();
  card.source.publishEvent(gatewayEventFrame("sessions.changed", { reason: "sharing" }));
  const history = card.render();
  expect(history.queryByRole("link")).toBeNull();
  expect(history.queryByText(job.name)).toBeNull();
  expect(card.request).toHaveBeenCalledTimes(2);
  later.resolve({ ...job, name: "Updated digest" });
  await waitForSolid(() =>
    expect(history.getByRole("link").textContent).toContain("Updated digest"),
  );
  history.unmount();
  const snapshot = card.source.gateway.snapshot;
  card.source.publish({ ...snapshot, phase: "reconnecting" });
  card.source.publish(snapshot);
  const reconnected = card.render();
  expect(reconnected.queryByRole("link")).toBeNull();
  expect(card.request).toHaveBeenCalledTimes(3);
});

it("shows a saved job immediately but requires an exact read before offering actions", async () => {
  const check = Promise.withResolvers<CronJob>();
  const job = createCronJob("a", "Saved title", { enabled: false });
  const card = mountPlan([createdSlot(job.id)], () => check.promise);
  expect(card.getByRole("status").textContent).toContain("Created");
  expect(triggers(card)).toHaveLength(0);
  expect(card.queryByRole("link")).toBeNull();
  expect(card.queryByRole("switch")).toBeNull();
  expect(card.request).toHaveBeenCalledWith("cron.get", { id: job.id }, expect.anything());
  check.resolve(job);
  await waitForSolid(() =>
    expect(card.getByRole("button", { name: "More actions for Saved title" })).toBeDefined(),
  );
  expect(subtitle(card)).toMatch(/^Paused · /);
  expect((await action(card, "toggle")).textContent).toBe("Resume");
});

it("opens the job from the whole card and pauses or resumes it from the menu", async () => {
  let job = createCronJob("job/1", "Morning digest", {
    enabled: false,
    schedule: { kind: "cron", expr: "0 9 * * 1-5", tz: "America/Chicago" },
  });
  const card = mountPlan([createdSlot(job.id)], (method) => {
    if (method === "cron.update") {
      job = { ...job, enabled: true, configRevision: "enabled" };
    }
    return job;
  });
  await waitForSolid(() => expect(triggers(card)).toHaveLength(1));
  expect(card.queryByRole("heading")).toBeNull();
  expect(card.container.querySelectorAll(".chat-created-automations__clock")).toHaveLength(1);
  const link = card.getByRole("link", { name: /Morning digest/ });
  expect(link.textContent).toMatch(/paused.*weekdays.*9:00.*America\/Chicago/i);
  expect(link.getAttribute("href")).toBe("/automations?job=job%2F1&tab=settings");
  const resume = await action(card, "toggle");
  expect(resume.textContent).toBe("Resume");
  resume.click();
  await waitForSolid(() => {
    expect(card.request).toHaveBeenCalledWith("cron.update", {
      id: job.id,
      patch: { enabled: true },
      expectedConfigRevision: "config-revision-1",
    });
    expect(subtitle(card)).not.toMatch(/Paused/);
  });
  expect(card.context.navigate).not.toHaveBeenCalled();
  link.click();
  expect(card.context.navigate).toHaveBeenCalledExactlyOnceWith("cron", {
    search: "?job=job%2F1&tab=settings",
  });
  const open = await action(card, "open");
  expect(open.getAttribute("href")).toBe("/automations?job=job%2F1&tab=settings");
  open.click();
  await waitForSolid(() => expect(card.context.navigate).toHaveBeenCalledTimes(2));
  expect(card.context.navigate).toHaveBeenLastCalledWith("cron", {
    search: "?job=job%2F1&tab=settings",
  });
  job = { ...job, name: "Edited by agent", enabled: false, configRevision: "paused" };
  card.invalidate();
  await waitForSolid(() => {
    expect(card.getByRole("link").textContent).toContain("Edited by agent");
    expect(subtitle(card)).toMatch(/^Paused · /);
  });
  card.unmount();
  const history = card.render();
  await waitForSolid(() =>
    expect(history.getByRole("button", { name: "More actions for Edited by agent" })).toBeDefined(),
  );
});

it("runs the job now once and reports the Gateway's answer", async () => {
  const job = createCronJob("notes", "Weekly notes");
  const run = Promise.withResolvers<unknown>();
  const card = mountPlan([createdSlot(job.id)], (method) =>
    method === "cron.run" ? run.promise : job,
  );
  await waitForSolid(() => expect(triggers(card)).toHaveLength(1));
  (await action(card, "run")).click();
  await waitForSolid(() =>
    expect(card.request).toHaveBeenCalledWith("cron.run", { id: job.id, mode: "force" }),
  );
  expect((await action(card, "run")).hasAttribute("disabled")).toBe(true);
  run.resolve({ ok: true, ran: true });
  await waitForSolid(() =>
    expect(showToast).toHaveBeenCalledWith({
      severity: "success",
      message: "Started Weekly notes",
    }),
  );
  expect(card.request.mock.calls.filter(([method]) => method === "cron.run")).toHaveLength(1);
});

it.each([true, false])(
  "lets a write-scoped owner pause a command without running or enabling it (enabled=%s)",
  async (enabled) => {
    const job = createCronJob("notes", "Weekly notes", {
      enabled,
      ownerProfileId: "gateway-owner",
      canManage: true,
      payload: { kind: "command", argv: ["fixture"] },
    });
    const card = mountPlan([createdSlot(job.id)], async () => job, ["operator.write"]);
    await waitForSolid(() => expect(triggers(card)).toHaveLength(1));
    const toggle = await action(card, "toggle");
    expect(toggle.hasAttribute("disabled")).toBe(!enabled);
    expect(card.container.querySelector('[data-value="run"]')?.hasAttribute("disabled")).toBe(true);
  },
);

it("does not offer Run now for a paused script copy", async () => {
  const job = createCronJob("copy", "Copied script", {
    enabled: false,
    payloadSource: { kind: "scriptCopy" } as CronJob["payloadSource"],
  });
  const card = mountPlan([createdSlot(job.id)], () => job);
  await waitForSolid(() => expect(triggers(card)).toHaveLength(1));
  await action(card, "toggle");
  expect(menuValues(card)).toEqual(["toggle", "open"]);
});

it("keeps a removed job in the group without actions and reconciles later visibility changes", async () => {
  const alpha = createCronJob("a", "Alpha"),
    beta = createCronJob("b", "Beta");
  const jobs = new Map([alpha, beta].map((job) => [job.id, job]));
  const card = mountPlan(
    [createdSlot(alpha.id), createdSlot(beta.id)],
    (_method, params) => {
      const job =
        params && typeof params === "object" && "id" in params && typeof params.id === "string"
          ? jobs.get(params.id)
          : undefined;
      if (!job) {
        throw gatewayRequestError("INVALID_REQUEST", "Job not found", {
          details: { code: "CRON_JOB_NOT_FOUND", jobId: alpha.id },
        });
      }
      return job;
    },
    ["operator.read"],
  );
  await waitForSolid(() => expect(triggers(card)).toHaveLength(2));
  expect(card.getByRole("heading").textContent).toBe("Automations");
  expect(card.container.querySelectorAll(".chat-created-automations__clock")).toHaveLength(1);
  const pause = await action(card, "toggle");
  expect(pause.hasAttribute("disabled")).toBe(true);
  expect(card.container.querySelector('[data-value="run"]')?.hasAttribute("disabled")).toBe(true);
  expect(card.container.querySelector('[data-value="open"]')?.getAttribute("href")).toBe(
    "/automations?job=a&tab=settings",
  );
  pause.click();
  expect(card.request.mock.calls.some(([method]) => method === "cron.update")).toBe(false);
  jobs.delete(alpha.id);
  card.invalidate();
  await waitForSolid(() => {
    expect(triggers(card)).toHaveLength(1);
    expect(card.queryByRole("link", { name: /Alpha/ })).toBeNull();
    expect(card.getByText("Removed", { exact: true })).toBeDefined();
    expect(card.queryByRole("button", { name: "Retry" })).toBeNull();
  });
  jobs.set(alpha.id, alpha);
  card.invalidate();
  await waitForSolid(() => expect(card.getByRole("link", { name: /Alpha/ })).toBeDefined());
  expect(triggers(card)).toHaveLength(2);
});

it("offers Retry when reading the job fails temporarily", async () => {
  const job = createCronJob("notes", "Weekly notes");
  const card = mountPlan(
    [createdSlot(job.id)],
    vi.fn().mockRejectedValueOnce(new Error("Timed out")).mockResolvedValue(job),
  );
  const retry = await waitForSolid(() => card.getByRole("button", { name: "Retry" }));
  expect(card.getByText("Couldn’t load automation details", { exact: true })).toBeDefined();
  retry.click();
  await waitForSolid(() => expect(card.getByRole("link", { name: /Weekly notes/ })).toBeDefined());
});

it("does not restore a pre-write revision when the card leaves during a pause", async () => {
  const job = createCronJob("a", "Morning digest");
  const pause = Promise.withResolvers<CronJob>();
  const card = mountPlan(
    [createdSlot(job.id)],
    vi.fn().mockResolvedValueOnce(job).mockReturnValue(pause.promise),
  );
  await waitForSolid(() => expect(triggers(card)).toHaveLength(1));
  (await action(card, "toggle")).click();
  card.unmount();
  const history = card.render();
  expect(history.queryByRole("button")).toBeNull();
  expect(card.request.mock.calls.map(([method]) => method)).toEqual([
    "cron.get",
    "cron.update",
    "cron.get",
  ]);
  pause.resolve({ ...job, enabled: false, configRevision: "paused" });
  await waitForSolid(() => expect(history.getByRole("link").textContent).toContain("Paused"));
});

it("keeps the confirmed state while its reconciliation read is in flight", async () => {
  const paused = createCronJob("a", "Morning digest", { enabled: false });
  const resumed = { ...paused, enabled: true, configRevision: "resumed" };
  const reconcile = Promise.withResolvers<CronJob>();
  const handler = vi
    .fn()
    .mockResolvedValueOnce(paused)
    .mockResolvedValueOnce(resumed)
    .mockReturnValueOnce(reconcile.promise);
  const card = mountPlan([createdSlot(paused.id)], handler);
  await waitForSolid(() => expect(triggers(card)).toHaveLength(1));
  (await action(card, "toggle")).click();
  await waitForSolid(() =>
    expect(card.request.mock.calls.map(([method]) => method)).toEqual([
      "cron.get",
      "cron.update",
      "cron.get",
    ]),
  );
  const pause = await action(card, "toggle");
  expect(pause.textContent).toBe("Pause");
  expect(pause.hasAttribute("disabled")).toBe(true);
  expect(subtitle(card)).not.toMatch(/Paused/);
  handler.mockReturnValueOnce(reconcile.promise);
  card.invalidate();
  await waitForSolid(() => expect(card.request).toHaveBeenCalledTimes(4));
  expect(subtitle(card)).not.toMatch(/Paused/);
  expect(pause.hasAttribute("disabled")).toBe(true);
  reconcile.resolve(resumed);
  await waitForSolid(() => expect(pause.hasAttribute("disabled")).toBe(false));
});

it("reconciles a conflicted pause without replaying it", async () => {
  let job = createCronJob("notes", "Weekly notes");
  const card = mountPlan([createdSlot(job.id)], (method) => {
    if (method === "cron.update") {
      job = { ...job, name: "Changed elsewhere", configRevision: "newer" };
      throw new Error("Automation changed on the Gateway");
    }
    return job;
  });
  await waitForSolid(() => expect(triggers(card)).toHaveLength(1));
  (await action(card, "toggle")).click();
  await waitForSolid(() => {
    expect(card.getByRole("alert").textContent).toContain("Automation changed");
    expect(card.getByRole("link").textContent).toContain("Changed elsewhere");
    expect(subtitle(card)).not.toMatch(/Paused/);
  });
  expect(card.request.mock.calls.filter(([method]) => method === "cron.update")).toHaveLength(1);
});

it("retires an in-flight exact read on disconnect, even when the reconnect reuses the client", async () => {
  const stale = Promise.withResolvers<CronJob>();
  const current = createCronJob("a", "Current", { enabled: false });
  const card = mountPlan(
    [createdSlot(current.id)],
    vi.fn().mockReturnValueOnce(stale.promise).mockResolvedValue(current),
  );
  await waitForSolid(() => expect(card.request).toHaveBeenCalledTimes(1));
  const snapshot = card.source.gateway.snapshot;
  card.source.publish({ ...snapshot, phase: "reconnecting" });
  flush();
  expect(card.getByText("Couldn’t load automation details", { exact: true })).toBeDefined();
  expect(card.queryByRole("button", { name: "Retry" })).toBeNull();
  expect(triggers(card)).toHaveLength(0);
  card.source.publish(snapshot);
  await waitForSolid(() =>
    expect(card.getByRole("button", { name: "More actions for Current" })).toBeDefined(),
  );
  stale.resolve({ ...current, name: "Obsolete", enabled: true });
  await stale.promise;
  flush();
  expect(card.getByRole("link").textContent).toContain("Current");
  expect(subtitle(card)).toMatch(/^Paused · /);
});
