import { expect, it } from "vitest";
import { createDeferred } from "../../../../test/helpers/promise.js";
import type { CronJob } from "../../api/types.ts";
import { canReloadControlUiDocument } from "../../app/document-reload-guard.ts";
import { createTestGatewayClient } from "../../test-helpers/gateway-client.ts";
import { useMockCleanup } from "../../test-helpers/mock-cleanup.ts";
import * as dom from "./cron-assertions.test-support.ts";
import * as harness from "./cron-page.test-support.tsx";
import { cronRpc, mountCronPage } from "./cron-rpc.test-support.ts";
import { createCronViewJob, openCronMenu, scheduledJob } from "./view.test-support.ts";

const changedDefinition = () =>
  Object.assign(new Error("Definition changed"), {
    details: { code: "CRON_JOB_CHANGED" },
  });

useMockCleanup({ clearBody: true });

it.each([
  { leave: "the list", changed: false },
  { leave: "another page", changed: false },
  { leave: "the list", changed: true },
])(
  "keeps unsaved text after visiting $leave (changed meanwhile: $changed)",
  async ({ leave, changed }) => {
    let current = scheduledJob("draft-job", { name: "Saved name", configRevision: "first" });
    const request = cronRpc({
      "cron.list": () => harness.cronListResponse([current]),
      "cron.get": () => current,
    });
    const mounted = mountCronPage(createTestGatewayClient(request));
    let { page } = mounted;
    const name = () => page.querySelector<HTMLInputElement>("#cron-name")?.value;
    await harness.editJob(page, current.id);
    dom.fillInput(page, "#cron-name", "My unsaved name");
    await page.settle();
    if (leave === "the list") {
      page.routeSearch = "";
      page.closePanel();
      await page.settle();
      expect(page.cron.cronEditingJob).toBeNull();
    } else {
      page.remove();
      page = harness.createPage(harness.createContext(mounted.gateway), { render: true });
    }
    if (changed) {
      current = { ...current, configRevision: "second" };
      mounted.gateway.emitRetiredEvent({
        type: "event",
        event: "cron.inventory.changed",
        payload: {},
      });
      await harness.waitForCronPage(() =>
        expect(page.cron.cronJobs[0]?.configRevision).toBe("second"),
      );
    }
    await harness.editJob(page, current.id);
    await harness.waitForCronPage(() => expect(name()).toBe("My unsaved name"));
    const warning = "except where they clash with yours.";
    expect(page.textContent?.includes(warning)).toBe(changed);

    page.querySelector<HTMLButtonElement>(dom.testId("cron-cancel"))!.click();
    await page.settle();
    page.routeSearch = "";
    page.closePanel();
    await page.settle();
    await harness.editJob(page, current.id);
    expect(name()).toBe("Saved name");
    page.remove();
  },
);

async function leaveToList(page: ReturnType<typeof harness.createPage>) {
  page.routeSearch = "";
  page.closePanel();
  await page.settle();
}

it.each([
  { way: "back", outcome: "kept" },
  { way: "another page", outcome: "kept" },
  { way: "Cancel", outcome: "gone" },
  { way: "back while creating", outcome: "gone" },
  { way: "back before creating fails", outcome: "gone" },
])("text of a new automation after $way is $outcome", async ({ way, outcome }) => {
  const creating = way.includes("creat");
  const held = createDeferred();
  const request = cronRpc({
    "cron.list": () => harness.cronListResponse([]),
    "cron.add": async () => {
      await held.promise;
      if (way.endsWith("fails")) {
        throw new Error("offline");
      }
      return scheduledJob("created");
    },
  });
  const mounted = mountCronPage(createTestGatewayClient(request));
  let { page } = mounted;
  const openNew = async () => {
    (await dom.waitForElement(page, dom.testId("cron-new-task"))).click();
    await dom.waitForElement(page, "#cron-payload-text");
  };
  const prompt = () => page.querySelector<HTMLTextAreaElement>("#cron-payload-text")?.value;
  await openNew();
  dom.fillInput(page, "#cron-payload-text", "My new prompt");
  await page.settle();
  if (creating) {
    page.submitForm();
    await harness.waitForCronPage(() => dom.expectCalls(request, ["cron.add"], 1));
  }
  if (way === "another page") {
    page.remove();
    page = harness.createPage(harness.createContext(mounted.gateway), { render: true });
  } else if (way === "Cancel") {
    page.querySelector<HTMLButtonElement>(dom.testId("cron-cancel"))!.click();
  } else {
    await leaveToList(page);
  }
  held.resolve();
  await harness.waitForCronPage(() => expect(page.cron.cronMutations.size).toBe(0));
  await page.settle();
  await openNew();
  await harness.waitForCronPage(() =>
    expect(prompt()).toBe(outcome === "kept" ? "My new prompt" : ""),
  );
  dom.expectCalls(request, ["cron.add"], creating ? 1 : 0);
  page.remove();
});

it.each([
  { way: "the list", outcome: "kept" },
  { way: "another page", outcome: "kept" },
  { way: "the original", outcome: "kept" },
  { way: "Cancel", outcome: "gone" },
  { way: "creating it", outcome: "gone" },
])("text of a copied automation after $way is $outcome", async ({ way, outcome }) => {
  const source = scheduledJob("source", { name: "Report" });
  const other = scheduledJob("other", { name: "Backup" });
  const request = cronRpc({
    "cron.list": () => harness.cronListResponse([source, other]),
    "cron.add": () => scheduledJob("created"),
  });
  const mounted = mountCronPage(createTestGatewayClient(request));
  let { page } = mounted;
  const copy = async (id: string) => {
    await harness.openJob(page, id);
    await dom.waitForElement(page, ".cron-job-menu");
    await openCronMenu(page, ".cron-job-menu");
    dom.click(page, '.cron-job-menu [data-value="clone"]');
    await dom.waitForElement(page, "#cron-payload-text");
    await page.settle();
  };
  const name = () => page.querySelector<HTMLInputElement>("#cron-name")?.value;
  await copy(source.id);
  expect(name()).toBe("Report copy");
  dom.fillInput(page, "#cron-name", "My copy");
  await page.settle();
  if (way === "another page") {
    page.remove();
    page = harness.createPage(harness.createContext(mounted.gateway), { render: true });
  } else if (way === "the original") {
    await harness.openJob(page, source.id);
  } else if (way === "Cancel") {
    page.querySelector<HTMLButtonElement>(dom.testId("cron-cancel"))!.click();
  } else if (way === "creating it") {
    page.submitForm();
    await harness.waitForCronPage(() => dom.expectCalls(request, ["cron.add"], 1));
    await harness.waitForCronPage(() => expect(page.cron.cronMutations.size).toBe(0));
  } else {
    await leaveToList(page);
  }
  await page.settle();
  await copy(other.id);
  expect(name()).toBe("Backup copy");
  await leaveToList(page);
  await copy(source.id);
  expect(name()).toBe(outcome === "kept" ? "My copy" : "Report copy");
  page.remove();
});

it("keeps the text of a new automation with the agent it was written for", async () => {
  const request = cronRpc({ "cron.list": () => harness.cronListResponse([]) });
  const mounted = mountCronPage(createTestGatewayClient(request), {
    scopeId: null,
    selectedId: "writer",
  });
  let { page } = mounted;
  const openNew = async (selectedId?: string) => {
    if (selectedId) {
      page.remove();
      page = harness.createPage(harness.createContext(mounted.gateway, null, selectedId), {
        render: true,
      });
    }
    (await dom.waitForElement(page, dom.testId("cron-new-task"))).click();
    await dom.waitForElement(page, "#cron-payload-text");
  };
  const event = { eventServer: "calendar", eventName: "changed", eventArguments: '{"a":1}' };
  await openNew();
  page.patchForm({ scheduleKind: "event", eventServer: event.eventServer });
  page.patchForm({ eventName: event.eventName });
  page.patchForm({ eventArguments: event.eventArguments, payloadText: "For the writer" });
  expect(page.cron.cronForm).toMatchObject(event);
  await openNew("ops");
  expect(page.cron.cronForm).toMatchObject({ agentId: "ops", payloadText: "" });
  await openNew("writer");
  expect(page.cron.cronForm).toMatchObject({
    agentId: "writer",
    payloadText: "For the writer",
    ...event,
  });
  page.remove();
});

it("doesn't offer a submitted automation again when an earlier one finishes first", async () => {
  const held = [createDeferred(), createDeferred()];
  let added = 0;
  const request = cronRpc({
    "cron.list": () => harness.cronListResponse([]),
    "cron.add": async () => {
      const index = added++;
      await held[index]!.promise;
      return scheduledJob(`created-${index}`);
    },
  });
  const { page, context, gateway } = mountCronPage(createTestGatewayClient(request));
  const create = async (text: string, calls: number) => {
    (await dom.waitForElement(page, dom.testId("cron-new-task"))).click();
    await dom.waitForElement(page, "#cron-payload-text");
    dom.fillInput(page, "#cron-payload-text", text);
    await page.settle();
    page.submitForm();
    await harness.waitForCronPage(() => dom.expectCalls(request, ["cron.add"], calls));
  };
  await create("First", 1);
  const first = page.cron;
  context.agentSelection.setScope("writer");
  await page.settle();
  await create("Second", 2);
  held[0]!.resolve();
  await harness.waitForCronPage(() => expect(first.cronMutations.size).toBe(0));
  await page.settle();
  page.remove();
  held[1]!.resolve();
  const next = harness.createPage(
    harness.createContext(gateway, "writer", context.agentSelection.state.selectedId),
    { render: true },
  );
  (await dom.waitForElement(next, dom.testId("cron-new-task"))).click();
  await dom.waitForElement(next, "#cron-payload-text");
  expect(next.cron.cronForm.payloadText).toBe("");
  next.remove();
});

it("keeps your edit and takes over the other person's when both save", async () => {
  const command = scheduledJob("shared-job", {
    name: "Old name",
    payload: { kind: "command", argv: ["echo", "hi"] },
    configRevision: "first",
  });
  let current: CronJob = command;
  const request = cronRpc({
    "cron.list": () => harness.cronListResponse([current]),
    "cron.get": () => current,
    "cron.update": (params) => {
      const { expectedConfigRevision, patch } = params as {
        expectedConfigRevision?: string;
        patch: Partial<CronJob>;
      };
      if (expectedConfigRevision !== current.configRevision) {
        throw changedDefinition();
      }
      current = { ...current, ...patch, configRevision: "third" };
      return current;
    },
  });
  const { page } = mountCronPage(createTestGatewayClient(request));
  await harness.editJob(page, current.id);
  dom.fillInput(page, "#cron-name", "My name");
  await page.settle();
  current = {
    ...command,
    payload: { kind: "agentTurn", message: "Their prompt" },
    schedule: { kind: "every", everyMs: 7_200_000 },
    configRevision: "second",
  };
  page.submitForm();
  await harness.waitForCronPage(() =>
    expect(page.cron.cronEditingJob?.configRevision).toBe("second"),
  );
  expect(page.cron.cronForm).toMatchObject({
    name: "My name",
    payloadKind: "agentTurn",
    payloadText: "Their prompt",
    everyAmount: "2",
    everyUnit: "hours",
  });
  page.submitForm();
  await harness.waitForCronPage(() => expect(current.configRevision).toBe("third"));
  expect(current).toMatchObject({
    name: "My name",
    payload: { kind: "agentTurn", message: "Their prompt" },
    schedule: { kind: "every", everyMs: 7_200_000 },
  });
  page.remove();
});

it("forgets a name you typed and put back before leaving", async () => {
  let current = scheduledJob("undone-job", { name: "Old name", configRevision: "first" });
  const request = cronRpc({
    "cron.list": () => harness.cronListResponse([current]),
    "cron.get": () => current,
  });
  const { page, gateway } = mountCronPage(createTestGatewayClient(request));
  await harness.editJob(page, current.id);
  dom.fillInput(page, "#cron-name", "Something else");
  dom.fillInput(page, "#cron-name", "Old name");
  await page.settle();
  await leaveToList(page);
  current = { ...current, name: "Renamed by someone", configRevision: "second" };
  gateway.emitRetiredEvent({ type: "event", event: "cron.inventory.changed", payload: {} });
  await harness.waitForCronPage(() => expect(page.cron.cronJobs[0]?.configRevision).toBe("second"));
  await harness.editJob(page, current.id);
  await harness.waitForCronPage(() =>
    expect(page.querySelector<HTMLInputElement>("#cron-name")?.value).toBe("Renamed by someone"),
  );
  page.remove();
});

it("forgets the draft when its save finishes after you left", async () => {
  let current = scheduledJob("saving-job", { name: "Old name", configRevision: "first" });
  const held = Promise.withResolvers<void>();
  const request = cronRpc({
    "cron.list": () => harness.cronListResponse([current]),
    "cron.get": () => current,
    "cron.update": async () => {
      await held.promise;
      current = { ...current, name: "New name", configRevision: "second" };
      return current;
    },
  });
  const { page } = mountCronPage(createTestGatewayClient(request));
  await harness.editJob(page, current.id);
  dom.fillInput(page, "#cron-name", "New name ");
  await page.settle();
  page.submitForm();
  await leaveToList(page);
  held.resolve();
  await harness.waitForCronPage(() => expect(page.cron.cronJobs[0]?.name).toBe("New name"));
  await page.settle();
  await harness.editJob(page, current.id);
  expect(page.cron.cronFormEdited).toBe(false);
  expect(page.querySelector<HTMLInputElement>("#cron-name")?.value).toBe("New name");
  page.remove();
});

it("lets a former owner discard a draft with Cancel", async () => {
  let current = scheduledJob("taken-job", { configRevision: "first" });
  const request = cronRpc({
    "cron.list": () => harness.cronListResponse([current]),
    "cron.get": () => current,
  });
  const { page, gateway } = mountCronPage(createTestGatewayClient(request));
  const prompt = () => page.querySelector<HTMLTextAreaElement>("#cron-payload-text")?.value;
  await harness.editJob(page, current.id);
  const saved = prompt();
  dom.fillInput(page, "#cron-payload-text", "My unsaved prompt");
  await page.settle();
  await leaveToList(page);
  current = { ...current, ownerProfileId: "sam", canManage: false, configRevision: "second" };
  gateway.emitRetiredEvent({ type: "event", event: "cron.inventory.changed", payload: {} });
  await harness.waitForCronPage(() => expect(page.cron.cronJobs[0]?.configRevision).toBe("second"));
  await harness.editJob(page, current.id);
  await harness.waitForCronPage(() => expect(prompt()).toBe("My unsaved prompt"));
  page.querySelector<HTMLButtonElement>(dom.testId("cron-cancel"))!.click();
  await page.settle();
  await leaveToList(page);
  await harness.editJob(page, current.id);
  expect(prompt()).toBe(saved);
  page.remove();
});

it.each([
  { operation: "save", taken: false },
  { operation: "save", taken: true },
  { operation: "toggle", taken: false },
] as const)(
  "keeps the typed text through a conflicted $operation (taken over: $taken) and saves it again",
  async ({ operation, taken }) => {
    const staleJob = scheduledJob("filtered-conflict-job", {
      name: "Loaded name",
      updatedAtMs: 1,
      ownerProfileId: "alex",
      configRevision: "revision-stale",
      schedule: { kind: "cron", expr: "0 9 * * *" },
    });
    const authoritativeJob: CronJob = {
      ...staleJob,
      name: "Authoritative name",
      description: "Latest Gateway definition",
      updatedAtMs: 2,
      ...(taken ? { ownerProfileId: "sam" } : {}),
      configRevision: "revision-current",
    };
    let updates = 0;
    const request = cronRpc({
      "cron.list": (params) => {
        const query = (params as { query?: string } | undefined)?.query;
        return query === "missing from filtered results"
          ? harness.cronListResponse([])
          : harness.cronListResponse([staleJob]);
      },
      "cron.update": () => {
        updates += 1;
        if (updates === 1) {
          throw changedDefinition();
        }
        return { ...authoritativeJob, enabled: false, configRevision: "revision-retried" };
      },
      "cron.get": () => authoritativeJob,
      "cron.status": () => ({ enabled: true, jobs: 1 }),
      "users.list": () => ({
        profiles: [{ id: "sam", displayName: "Sam", emails: [], createdAt: 1, updatedAt: 1 }],
      }),
    });
    const { gateway, page } = mountCronPage(createTestGatewayClient(request));

    await harness.editJob(page, staleJob.id);
    await harness.waitForCronPage(() => expect(page.cron.cronEditingJob?.id).toBe(staleJob.id));

    page.cron.cronJobsQuery = "missing from filtered results";
    page.refreshView();
    await page.settle();
    const name = dom.fillInput(page, "#cron-name", "My stale edit");
    const action =
      operation === "save"
        ? dom.testId("cron-submit")
        : '[data-test-id="cron-toggle-enabled"] input';
    gateway.emitRetiredEvent({ type: "event", event: "cron.inventory.changed", payload: {} });
    await harness.waitForCronPage(() => expect(page.cron.cronJobs).toEqual([]));
    await page.settle();
    expect(name.value).toBe("My stale edit");
    expect(page.cron.cronEditingJob?.configRevision).toBe("revision-stale");
    dom.click(page, action);

    await harness.waitForCronPage(() =>
      expect(page.cron.cronEditingJob?.configRevision).toBe("revision-current"),
    );
    expect(page.cron.cronEditingJob).toEqual(authoritativeJob);
    expect(request).toHaveBeenCalledWith(
      "cron.list",
      expect.objectContaining({ query: "missing from filtered results" }),
      { signal: expect.any(AbortSignal) },
    );
    expect(request).toHaveBeenCalledWith("cron.get", { id: staleJob.id });
    expect(page.cron).toMatchObject({ cronJobs: [], cronJobsTotal: 0 });
    expect(dom.inputValue(page, "#cron-name")).toBe("My stale edit");
    expect(dom.text(page, ".cron-detail-title")).toBe("Edit automation");
    expect(page.querySelector('.cron-page[data-view="edit"]')).not.toBeNull();
    expect(page.textContent).toContain(
      taken
        ? "Sam took over this automation while you were editing."
        : "The owner or an administrator changed this automation while you were editing.",
    );
    expect(page.textContent).toContain("Your edits are still here");
    expect(updates).toBe(1);
    await harness.waitForCronPage(() => expect(page.cron.cronMutations.size).toBe(0));
    dom.click(page, action);
    await harness.waitForCronPage(() => expect(page.cron.cronMutations.size).toBe(0));
    expect(updates).toBe(2);
    expect(
      request.mock.calls.filter(([method]) => method === "cron.update").map(([, params]) => params),
    ).toEqual([
      expect.objectContaining({ expectedConfigRevision: "revision-stale" }),
      expect.objectContaining({
        expectedConfigRevision: "revision-current",
        ...(operation === "save"
          ? { patch: expect.objectContaining({ name: "My stale edit" }) }
          : {}),
      }),
    ]);
    expect(page.querySelector(".callout.danger")).toBeNull();
  },
);

it.each(["another automation", "reopened editor", "Gateway source"] as const)(
  "keeps %s intact when a rejected toggle's definition read settles",
  async (navigation) => {
    const job = createCronViewJob("conflict-origin", { configRevision: "stale" });
    const other = createCronViewJob("new-selection", { configRevision: "other" });
    const latest = { ...job, name: "Latest original", configRevision: "current" };
    const pending = createDeferred<CronJob>();
    const reading = createDeferred();

    let exactReads = 0;
    const request = cronRpc({
      "cron.list": () => harness.cronListResponse([job, other]),
      "cron.update": () => {
        throw changedDefinition();
      },
      "cron.get": () => {
        exactReads += 1;
        if (exactReads === 2) {
          reading.resolve();
          return pending.promise;
        }
        return job;
      },
    });
    const { page } = mountCronPage(createTestGatewayClient(request));
    try {
      await harness.openJob(page, job.id);
      const originalState = page.cron;
      dom.click(page, '[data-test-id="cron-toggle-enabled"] input');
      await reading.promise;
      if (navigation === "Gateway source") {
        page.context = harness.createContext(
          harness.createGateway(createTestGatewayClient(harness.createRequest()), true),
        );
        page.refreshView();
      } else if (navigation === "reopened editor") {
        page.closePanel();
      }
      page.selectJob(navigation === "reopened editor" ? job : other);
      await page.settle();
      page.patchForm({ name: "Newer unsaved intent" });
      page.cron.cronError = "Newer editor feedback";
      page.refreshView();
      const selected = page.cron.cronEditingJob;
      const draft = page.cron.cronForm;
      pending.resolve(latest);
      await harness.waitForCronPage(() => expect(originalState.cronMutations.size).toBe(0));
      await page.settle();
      expect(page.cron.cronEditingJob).toBe(selected);
      expect(page.cron.cronForm).toBe(draft);
      expect(page.cron.cronForm.name).toBe("Newer unsaved intent");
      expect(dom.text(page, ".callout.danger")).toBe("Newer editor feedback");
      dom.expectCalls(request, ["cron.update"], 1);
    } finally {
      pending.resolve(latest);
      page.remove();
    }
  },
);

it.each(["new", "existing"])("warns before reloading a changed %s automation", async (kind) => {
  const job = scheduledJob("edit", { name: "Morning" });
  const { page } = mountCronPage(
    createTestGatewayClient(
      cronRpc({
        "cron.list": () => harness.cronListResponse([job]),
        "cron.get": () => job,
      }),
    ),
  );
  if (kind === "new") {
    (await dom.waitForElement(page, dom.testId("cron-new-task"))).click();
    await dom.waitForElement(page, "#cron-payload-text");
  } else {
    await harness.editJob(page, job.id);
  }
  const canLeave = () => window.dispatchEvent(new Event("beforeunload", { cancelable: true }));
  expect(canLeave()).toBe(true);
  const previous = page.cron.cronForm.payloadText;
  dom.fillInput(page, "#cron-payload-text", "Unsaved change");
  await page.settle();
  expect(canReloadControlUiDocument()).toBe(false);
  expect(canLeave()).toBe(false);
  expect(canReloadControlUiDocument(false, "required-update")).toBe(false);
  await page.settle();
  expect(
    Array.from(document.querySelectorAll("dialog textarea")).some(
      (field) =>
        field instanceof HTMLTextAreaElement && field.readOnly && field.value === "Unsaved change",
    ),
  ).toBe(true);
  dom.fillInput(page, "#cron-payload-text", previous);
  await page.settle();
  expect(canLeave()).toBe(true);
  expect(canReloadControlUiDocument()).toBe(true);
  page.remove();
});
