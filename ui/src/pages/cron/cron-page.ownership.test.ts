import { afterEach, expect, it, vi } from "vitest";
import {
  OperatorRefusalError,
  type OperatorRefusalCause,
} from "../../../../src/gateway/operator-refusal.js";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import type { CronJob } from "../../api/types.ts";
import { fillInput } from "./cron-assertions.test-support.ts";
import {
  createContext,
  createGateway,
  createPage,
  cronListResponse,
  editJob,
  operatorHello,
  waitForCronPage,
} from "./cron-page.test-support.tsx";
import { cronRpc, emitEvent } from "./cron-rpc.test-support.ts";
import { scheduledJob } from "./view.test-support.ts";

const mounted: ReturnType<typeof createPage>[] = [];
const shown = (id: string) => `[data-test-id="cron-${id}"]`;
const people = () => ({
  profiles: [
    { id: "alex", displayName: "Alex", emails: ["alex@example.test"], createdAt: 1, updatedAt: 1 },
    { id: "sam", displayName: "Sam", emails: ["sam@example.test"], createdAt: 1, updatedAt: 1 },
  ],
});
const refusal = (cause: OperatorRefusalCause) =>
  new OperatorRefusalError(cause, { action: "run this automation" }).message;
afterEach(() => {
  mounted.splice(0).forEach((page) => page.remove());
  vi.restoreAllMocks();
});

it("lets a human owner edit their job but not another person's job", async () => {
  const own = { ...scheduledJob("own"), ownerProfileId: "alice" };
  const other = { ...scheduledJob("other"), ownerProfileId: "bob" };
  const request = cronRpc({
    "cron.list": () => cronListResponse([own, other]),
    "users.list": () => ({
      profiles: [
        { id: "alice", displayName: "Alice", emails: [], createdAt: 1, updatedAt: 1 },
        { id: "bob", displayName: "Bob", emails: [], createdAt: 1, updatedAt: 1 },
      ],
    }),
  });
  const { gateway, page } = await mountOwner(request, "alice", 2, ["operator.admin"]);
  const canRun = async (job: CronJob) => {
    page.selectJob(job);
    await page.settle();
    return page.querySelector('[data-test-id="cron-run-now"]') !== null;
  };
  expect([await canRun(own), await canRun(other)]).toEqual([true, true]);
  gateway.emitSnapshot({ hello: operatorHello(["operator.read", "operator.write"]) });
  await page.settle();
  expect([await canRun(own), await canRun(other)]).toEqual([true, false]);
  const identity = gateway.snapshot.selfUser!.identity!;
  identity.id = "bob";
  page.refreshView();
  expect([await canRun(own), await canRun(other)]).toEqual([false, true]);
  identity.id = "alice";
  page.refreshView();
  expect(await canRun(own)).toBe(true);
  page.selectJob(own);
  await page.settle();
  page.querySelector<HTMLButtonElement>('[data-test-id="cron-edit"]')!.click();
  await page.settle();
  await waitForCronPage(() =>
    expect(page.querySelector<HTMLInputElement>("#cron-name")?.matches(":disabled")).toBe(false),
  );
  expect(page.querySelector('[data-chat-model-select="true"]')?.getAttribute("aria-disabled")).toBe(
    "false",
  );
  page.patchForm({ name: "Edited by owner" });
  await page.settle();
  expect(page.cron.cronForm.name).toBe("Edited by owner");
  page.selectJob(other);
  await page.settle();
  page.querySelector<HTMLButtonElement>('[data-test-id="cron-edit"]')!.click();
  await page.settle();
  await waitForCronPage(() => {
    expect(page.querySelector(".cron-detail-title")?.textContent).toBe(other.name);
    expect(page.querySelector("#cron-name")).toBeNull();
    expect(page.querySelector("#cron-payload-text")?.matches(":disabled")).toBe(true);
  });
  expect(page.querySelector('[data-chat-model-select="true"]')?.getAttribute("aria-disabled")).toBe(
    "true",
  );
  page.patchForm({ name: "Unauthorized" });
  expect(page.cron.cronForm.name).toBe(other.name);
  page.closePanel();
  gateway.emitSnapshot({ hello: operatorHello(["operator.admin"]) });
  await page.settle();
  expect(await canRun(other)).toBe(true);
});

it("tells the Shared owner apart from a person with the same name", async () => {
  const job = { ...scheduledJob("shared"), ownerProfileId: "gateway-owner" };
  const request = cronRpc({
    "cron.list": () => cronListResponse([job]),
    "users.list": () => ({
      profiles: [
        { id: "alex", displayName: "Alex Morgan", emails: [], createdAt: 1, updatedAt: 1 },
        { id: "gateway-owner", displayName: "Alex Morgan", emails: [], createdAt: 1, updatedAt: 1 },
      ],
    }),
  });
  const gateway = createGateway({ request } as unknown as GatewayBrowserClient, true);
  gateway.emitSnapshot({ hello: operatorHello(["operator.admin"]) });
  const page = createPage(createContext(gateway), { render: true });
  mounted.push(page);
  await waitForCronPage(() => expect(page.cron.cronJobs).toHaveLength(1));
  page.selectJob(job);
  await page.settle();
  await waitForCronPage(() =>
    expect(page.querySelector(shown("owner"))?.textContent).toContain(
      "Owner: Alex Morgan · Shared owner",
    ),
  );
});

function usePhoneLayout() {
  const matchMedia = window.matchMedia.bind(window);
  vi.spyOn(window, "matchMedia").mockImplementation((query) => {
    const media = matchMedia(query);
    if (query === "(max-width: 640px)") {
      Object.defineProperty(media, "matches", { value: true });
    }
    return media;
  });
}

async function mountOwner(
  request: ReturnType<typeof cronRpc>,
  id: string,
  jobCount: number,
  scopes = ["operator.write"],
) {
  const gateway = createGateway({ request } as unknown as GatewayBrowserClient, true);
  gateway.emitSnapshot({
    hello: operatorHello(scopes),
    selfUser: { id, identity: { type: "profile", id } },
  });
  const page = createPage(createContext(gateway), { render: true });
  mounted.push(page);
  await waitForCronPage(() => expect(page.cron.cronJobs).toHaveLength(jobCount));
  return { gateway, page };
}

it("uses the current viewer’s access for Shared owner jobs and requires write scope", async () => {
  const id = "gateway-owner";
  const own = { ...scheduledJob("own"), ownerProfileId: id, canManage: true };
  const other = { ...scheduledJob("other"), ownerProfileId: id, canManage: false };
  const legacy = { ...scheduledJob("legacy"), ownerProfileId: id };
  const jobs = [own, other, legacy];
  const request = cronRpc({ "cron.list": () => cronListResponse(jobs) });
  const { gateway, page } = await mountOwner(request, id, 3);
  const canRun = async (job: CronJob) => {
    page.selectJob(job);
    await page.settle();
    return Boolean(page.querySelector('[data-test-id="cron-run-now"]'));
  };
  expect(await canRun(own)).toBe(true);
  expect(await canRun(other)).toBe(false);
  expect(await canRun(legacy)).toBe(false);
  gateway.emitSnapshot({ hello: operatorHello(["operator.read", "operator.cron"]) });
  await page.settle();
  expect(await canRun(own)).toBe(false);
});

it.each(["off-page", "denied", "missing", "viewer changed"])(
  "refreshes selected ownership from the current viewer’s read after pausing (%s)",
  async (scenario) => {
    const id = "gateway-owner";
    const job = scheduledJob("weekly", {
      ownerProfileId: id,
      canManage: true,
      enabled: true,
      configRevision: "initial",
    });
    const updated = scheduledJob(job.id, {
      ownerProfileId: id,
      enabled: false,
      configRevision: "paused",
    });
    const late = Promise.withResolvers<CronJob>();
    let paused = false;
    let other = false;
    const request = cronRpc({
      "cron.list": () =>
        cronListResponse(
          !paused
            ? [job]
            : scenario === "off-page" || other
              ? []
              : [{ ...updated, canManage: true }],
        ),
      "cron.get": () =>
        !paused
          ? job
          : other || scenario === "missing"
            ? updated
            : scenario === "viewer changed"
              ? late.promise
              : { ...updated, canManage: scenario === "off-page" },
      "cron.update": () => {
        paused = true;
        return updated;
      },
    });
    const { page, gateway } = await mountOwner(request, id, 1);
    page.selectJob(job);
    await page.settle();
    page.querySelector<HTMLInputElement>('[data-test-id="cron-toggle-enabled"] input')!.click();
    await waitForCronPage(() => expect(page.cron.cronEditingJob?.configRevision).toBe("paused"));
    if (scenario === "viewer changed") {
      other = true;
      gateway.emitSnapshot({ selfUser: { id: "alex", identity: { type: "profile", id: "alex" } } });
      late.resolve({ ...updated, canManage: true });
    }
    await waitForCronPage(() => expect(page.cron.cronMutations.size).toBe(0));
    await page.settle();
    expect(request.mock.calls.some(([method]) => method === "cron.get")).toBe(true);
    expect(Boolean(page.querySelector('[data-test-id="cron-run-now"]'))).toBe(
      scenario === "off-page",
    );
  },
);

it.each(["alex", "sam"])(
  "uses the full refreshed offer in clean Settings for %s",
  async (viewer) => {
    const original = scheduledJob("weekly", { ownerProfileId: "alex", configRevision: "old" });
    let current = original;
    const request = cronRpc({
      "cron.list": () => cronListResponse([current]),
      "cron.get": () => current,
      "cron.update": () => ({ ...current, pendingOwnerProfileId: undefined }),
    });
    const { page, gateway } = await mountOwner(request, viewer, 1, [
      viewer === "alex" ? "operator.write" : "operator.admin",
    ]);
    page.selectJob(original, undefined, true);
    await page.settle();
    const action = () =>
      page.querySelector<HTMLButtonElement>('[data-test-id="cron-accept-transfer"]');
    for (const revision of ["offered", "revised"]) {
      current = {
        ...original,
        pendingOwnerProfileId: "sam",
        description: revision,
        configRevision: revision,
      };
      emitEvent(gateway);
      await waitForCronPage(() => expect(page.cron.cronForm.description).toBe(revision));
      expect(action()).not.toBeNull();
    }
    action()?.click();
    await waitForCronPage(() =>
      expect(request).toHaveBeenCalledWith("cron.update", {
        id: original.id,
        expectedConfigRevision: "revised",
        patch: { ownerProfileId: viewer },
      }),
    );
  },
);

it("refreshes Shared eligibility at the same revision and retires it on reconnect", async () => {
  const offer = scheduledJob("weekly", {
    ownerProfileId: "alex",
    pendingOwnerProfileId: "gateway-owner",
    configRevision: "offered",
    canManage: true,
    canAcceptTransfer: true,
  });
  let current = offer;
  const next = Promise.withResolvers<CronJob>();
  let reconnecting = false;
  const request = cronRpc({
    "cron.list": () => cronListResponse([current]),
    "cron.get": () => (reconnecting ? next.promise : current),
  });
  const { gateway, page } = await mountOwner(request, "gateway-owner", 1, ["operator.admin"]);
  page.selectJob(offer);
  const accept = () => page.querySelector('[data-test-id="cron-accept-transfer"]');
  await waitForCronPage(() => expect(accept()).not.toBeNull());
  current = { ...offer, canAcceptTransfer: false };
  emitEvent(gateway);
  await waitForCronPage(() => expect(accept()).toBeNull());
  current = offer;
  emitEvent(gateway);
  await waitForCronPage(() => expect(accept()).not.toBeNull());
  reconnecting = true;
  current = { ...offer, canAcceptTransfer: false };
  gateway.emitSnapshot({ phase: "stopped", hello: null });
  gateway.emitSnapshot({ phase: "connected", hello: operatorHello(["operator.admin"]) });
  await page.settle();
  expect(accept()).toBeNull();
  next.resolve(current);
  await page.settle();
  expect(accept()).toBeNull();
  expect(request.mock.calls.some(([method]) => method === "cron.update")).toBe(false);
});

it.each(["accept", "cancel", "reopen", "navigate", "access loss"])(
  "keeps the active editor intact when a pending transfer settles after a change (%s)",
  async (scenario) => {
    const owner = "alex";
    const receiver = "gateway-owner";
    const job = scheduledJob("weekly", {
      ownerProfileId: owner,
      pendingOwnerProfileId: receiver,
      canManage: true,
      canAcceptTransfer: true,
      configRevision: "original",
    });
    const other = scheduledJob("other", { ownerProfileId: receiver, configRevision: "other" });
    const pending = Promise.withResolvers<CronJob>();
    let current = job;
    const request = cronRpc({
      "cron.list": () => cronListResponse([current, other]),
      "cron.get": () => (scenario === "navigate" ? other : current),
      "cron.update": () => pending.promise,
    });
    const cancel = scenario === "cancel";
    const { gateway, page } = await mountOwner(request, cancel ? owner : receiver, 2, [
      cancel ? "operator.write" : "operator.admin",
    ]);
    page.selectJob(job, undefined, true);
    const button = () =>
      page.querySelector<HTMLButtonElement>('[data-test-id="cron-accept-transfer"]');
    await waitForCronPage(() => expect(button()).not.toBeNull());
    button()!.click();
    await waitForCronPage(() => expect(page.cron.cronMutations.size).toBe(1));
    if (scenario === "reopen" || scenario === "navigate") {
      page.closePanel();
      page.selectJob(
        scenario === "navigate" ? other : { ...job, name: "New revision", configRevision: "newer" },
        undefined,
        true,
      );
    }
    if (scenario !== "reopen") {
      page.patchForm({ name: "Late draft" });
    }
    if (scenario === "access loss") {
      gateway.emitSnapshot({ hello: operatorHello(["operator.read"]) });
    }
    const selected = page.cron.cronEditingJob!;
    current = {
      ...job,
      pendingOwnerProfileId: undefined,
      ownerProfileId: cancel ? owner : receiver,
      configRevision: cancel ? "original" : "accepted",
    };
    pending.resolve(current);
    await waitForCronPage(() => expect(page.cron.cronMutations.size).toBe(0));
    await page.settle();
    const shownJob = scenario === "accept" ? current : selected;
    expect(page.cron.cronEditingJob).toMatchObject({
      id: shownJob.id,
      configRevision: shownJob.configRevision,
      ownerProfileId: shownJob.ownerProfileId,
    });
    expect(page.cron.cronForm.name).toBe(scenario === "reopen" ? "New revision" : "Late draft");
    expect(page.cron.cronFormEdited).toBe(scenario !== "reopen");
    expect(request.mock.calls.filter(([method]) => method === "cron.update")).toHaveLength(1);
    if (scenario === "accept" || cancel) {
      expect(button()).toBeNull();
    }
  },
);

it.each([
  ["on-exit", "agentTurn", false],
  ["stream", "agentTurn", false],
  ["on-exit", "systemEvent", false],
  ["stream", "systemEvent", false],
  ["on-exit", "agentTurn", true],
  ["on-exit", "systemEvent", true],
] as const)(
  "renames an active %s %s without requesting activation (admin=%s)",
  async (kind, payload, admin) => {
    const job = scheduledJob("watch", {
      ownerProfileId: "alex",
      configRevision: "initial",
      payload: { kind: "agentTurn", message: "digest", toolsAllow: [] },
      ...(kind === "stream"
        ? {
            schedule: { kind, command: ["fixture"] },
            streamExecutionHost: "gateway",
            state: { streamRestartExhausted: true },
          }
        : { schedule: { kind: "on-exit", command: "fixture" } }),
      ...(payload === "systemEvent"
        ? {
            sessionTarget: "main" as const,
            payload: { kind: "systemEvent" as const, text: "digest" },
          }
        : {}),
    });
    const labelOnly = !admin;
    const saved = {
      ...job,
      ...(labelOnly ? { displayName: "Renamed" } : { name: "Renamed" }),
      configRevision: "saved",
    };
    let current = job;
    const request = cronRpc({
      "cron.list": () => cronListResponse([current]),
      "cron.get": () => current,
      "cron.update": () =>
        (current = current === job ? saved : { ...job, configRevision: "cleared" }),
    });
    const { page, gateway } = await mountOwner(request, "alex", 1, [
      admin ? "operator.admin" : "operator.write",
    ]);
    page.selectJob(job, undefined, true);
    await page.settle();
    page.patchForm({ name: "Renamed" });
    page.submitForm();
    await waitForCronPage(() =>
      expect(request.mock.calls.some(([method]) => method === "cron.update")).toBe(true),
    );
    const patch = request.mock.calls.find(([method]) => method === "cron.update")?.[1];
    await waitForCronPage(() => expect(page.cron.cronEditingJob?.configRevision).toBe("saved"));
    await page.settle();
    page.selectJob(saved, undefined, true);
    await page.settle();
    expect(page.querySelector<HTMLInputElement>("#cron-name")?.value).toBe("Renamed");
    expect(patch).toHaveProperty(labelOnly ? "patch.displayName" : "patch.name", "Renamed");
    if (labelOnly) {
      expect(patch).not.toHaveProperty("patch.name");
      page.patchForm({ name: kind === "stream" ? job.name : "  " });
      if (kind === "stream") {
        gateway.emitSnapshot({ hello: operatorHello(["operator.admin"]) });
        await page.settle();
      }
      page.submitForm();
      await waitForCronPage(() =>
        expect(request).toHaveBeenCalledWith("cron.update", {
          id: job.id,
          expectedConfigRevision: "saved",
          patch: expect.objectContaining({ displayName: null }),
        }),
      );
      const cleared = request.mock.calls.filter(([method]) => method === "cron.update")[1]?.[1];
      expect(JSON.stringify(cleared)).toContain('"displayName":null');
      expect(cleared).not.toHaveProperty("patch.name");
      await waitForCronPage(() => expect(page.cron.cronEditingJob?.configRevision).toBe("cleared"));
      page.selectJob(current, undefined, true);
      await page.settle();
      expect(page.querySelector<HTMLInputElement>("#cron-name")?.value).toBe(job.name);
    }
    expect(patch).not.toHaveProperty("patch.enabled");
    expect(patch).not.toHaveProperty("patch.payload");
    expect(patch).not.toHaveProperty("patch.delivery");
  },
);

it("lets the owner pause a host command while only administrators can enable or run it", async () => {
  usePhoneLayout();
  const job = scheduledJob("command", {
    ownerProfileId: "alex",
    enabled: true,
    payload: { kind: "command", argv: ["fixture"] },
  });
  const paused = { ...job, id: "paused", enabled: false };
  const request = cronRpc({ "cron.list": () => cronListResponse([job, paused]) });
  const { gateway, page } = await mountOwner(request, "alex", 2);
  const controls = async (selected: CronJob) => {
    page.selectJob(selected);
    await page.settle();
    return {
      disabled: page.querySelector<HTMLInputElement>('[data-test-id="cron-toggle-enabled"] input')
        ?.disabled,
      run: Boolean(page.querySelector('[data-test-id="cron-run-now"]')),
    };
  };
  expect(await controls(job)).toEqual({ disabled: false, run: false });
  expect(await controls(paused)).toEqual({ disabled: true, run: false });
  page.querySelector<HTMLButtonElement>('[data-test-id="cron-edit"]')!.click();
  await page.settle();
  const phoneSwitch = page.querySelector<HTMLInputElement>(".cron-editor-active input");
  expect(phoneSwitch?.disabled).toBe(true);
  phoneSwitch?.click();
  expect(request.mock.calls.some(([method]) => method === "cron.update")).toBe(false);
  page.closePanel();
  gateway.emitSnapshot({ hello: operatorHello(["operator.admin"]) });
  await page.settle();
  expect(await controls(paused)).toEqual({ disabled: false, run: true });
});

it.each([
  { viewer: "alex", pending: "sam", action: "Cancel transfer" },
  { viewer: "sam", pending: "sam", action: "Accept and use my account" },
  { viewer: "gateway-owner", pending: "gateway-owner", action: "Accept and use my account" },
  { viewer: "kim", pending: "sam", action: undefined },
])("lets $viewer finish an offer to $pending made before the update", async (entry) => {
  const { viewer, pending, action } = entry;
  const job = scheduledJob("weekly", {
    ownerProfileId: "alex",
    pendingOwnerProfileId: pending,
    configRevision: "offered",
    canManage: viewer === "alex",
    ...(pending === "gateway-owner" ? { canAcceptTransfer: true } : {}),
  });
  let current: CronJob = job;
  const request = cronRpc({
    "users.list": people,
    "cron.list": () => cronListResponse([current]),
    "cron.get": () => current,
    "cron.update": () => ({ ...job, pendingOwnerProfileId: undefined }),
  });
  const { gateway, page } = await mountOwner(request, viewer, 1);
  page.selectJob(job);
  const button = () => page.querySelector<HTMLButtonElement>(shown("accept-transfer"));
  await waitForCronPage(() =>
    expect(page.querySelector(shown("transfer-pending"))?.textContent).toContain("Offered to"),
  );
  await page.settle();
  expect(button()?.textContent).toBe(action);
  current = { ...job, enabled: false, transferBlockedBySuspension: true, configRevision: "reset" };
  emitEvent(gateway);
  await waitForCronPage(() =>
    expect(page.querySelector(shown("review-paused"))?.textContent).toBe(
      "Review paused automations",
    ),
  );
  expect(button()).toBeNull();
  current = { ...job, configRevision: "restored" };
  emitEvent(gateway);
  await waitForCronPage(() => expect(page.querySelector(shown("review-paused"))).toBeNull());
  if (action) {
    button()!.click();
    await waitForCronPage(() =>
      expect(request).toHaveBeenCalledWith("cron.update", {
        id: job.id,
        expectedConfigRevision: "restored",
        patch: { ownerProfileId: viewer },
      }),
    );
  }
});

const hostCommand = { kind: "command" as const, argv: ["backup", "--all files"] };

async function openTakeover(
  job: CronJob,
  options: {
    viewer?: string;
    turnOn?: () => CronJob;
    taken?: Partial<CronJob>;
    scopes?: string[];
    users?: () => unknown;
  } = {},
) {
  let current = job;
  const request = cronRpc({
    "users.list": options.users ?? people,
    "cron.list": () => cronListResponse([current]),
    "cron.get": () => current,
    "cron.update": (params) => {
      const { patch } = params as { patch: { enabled?: boolean; ownerProfileId?: string } };
      if (patch.enabled) {
        return (current = options.turnOn?.() ?? {
          ...current,
          enabled: true,
          configRevision: "on",
        });
      }
      return (current = {
        ...current,
        ownerProfileId: patch.ownerProfileId,
        enabled: current.enabled && current.payload.kind !== "command",
        configRevision: "taken",
        ...options.taken,
      });
    },
  });
  const { page } = await mountOwner(
    request,
    options.viewer ?? "sam",
    1,
    options.scopes ?? ["operator.admin"],
  );
  page.selectJob(job, undefined, true);
  await page.settle();
  const updates = () =>
    request.mock.calls.filter(([method]) => method === "cron.update").map(([, params]) => params);
  const takeOver = async () => {
    page.querySelector<HTMLButtonElement>(shown("take-over"))!.click();
    await waitForCronPage(() => expect(document.querySelector(".confirm-dialog")).not.toBeNull());
    const text = document.querySelector(".confirm-dialog")!.textContent;
    document.querySelector<HTMLButtonElement>(".confirm-dialog button.primary")!.click();
    await waitForCronPage(() => expect(updates().length).toBeGreaterThan(0));
    await waitForCronPage(() => expect(page.cron.cronMutations.size).toBe(0));
    await page.settle();
    return text;
  };
  return { page, updates, takeOver };
}

const takeOverRequest = {
  id: "weekly",
  expectedConfigRevision: "initial",
  patch: { ownerProfileId: "sam" },
};
const turnOnRequest = {
  id: "weekly",
  expectedConfigRevision: "taken",
  patch: { enabled: true },
};

it.each([
  { name: "a running agent task", job: {}, on: true, turnsOn: false, says: "digest" },
  {
    name: "a running command",
    job: { payload: hostCommand },
    on: true,
    turnsOn: true,
    says: '"backup" "--all files"',
  },
  {
    name: "a watched command with its folder",
    job: {
      schedule: { kind: "on-exit" as const, command: "./backup.sh", cwd: "/srv/team-a" },
      payload: { ...hostCommand, cwd: "/srv/team-b" },
    },
    on: true,
    turnsOn: true,
    says: '/srv/team-a $ ./backup.sh\n\n/srv/team-b $ "backup" "--all files"',
  },
  {
    name: "a command that gets its script as input",
    job: {
      payload: {
        kind: "command" as const,
        argv: ["sh"],
        input: "cd /srv/garden\n./water.sh --all",
        env: { GARDEN_TOKEN: "hidden-value", GARDEN_ZONE: "north-bed" },
      },
    },
    on: true,
    turnsOn: true,
    says: '"sh"\n\nInput passed to the command:\ncd /srv/garden\n./water.sh --all\n\nEnvironment settings (values hidden): GARDEN_TOKEN, GARDEN_ZONE',
  },
  {
    name: "a command a person paused",
    job: { payload: hostCommand, enabled: false },
    on: false,
    turnsOn: false,
    says: "stays off until you turn it on",
  },
  {
    name: "an automation switched off when its guest left",
    job: { enabled: false, state: { lastError: refusal("invitation-ended") } },
    on: true,
    turnsOn: true,
    says: "From now on, this runs with your access",
  },
  {
    name: "an automation switched off by a run failure",
    job: { enabled: false, state: { lastError: "The provider failed." } },
    on: false,
    turnsOn: false,
    says: "stays off until you turn it on",
  },
])("takes over $name with one confirmed click", async ({ job, on, turnsOn, says }) => {
  const { page, updates, takeOver } = await openTakeover(
    scheduledJob("weekly", { ownerProfileId: "alex", configRevision: "initial", ...job }),
  );
  page.patchForm({ description: "Unsaved words" });
  await page.settle();
  const confirmation = await takeOver();
  expect(confirmation).toContain(says);
  expect(confirmation).not.toContain("hidden-value");
  expect(updates()).toEqual(turnsOn ? [takeOverRequest, turnOnRequest] : [takeOverRequest]);
  expect(page.cron.cronEditingJob).toMatchObject({ ownerProfileId: "sam", enabled: on });
  expect(page.cron.cronForm.description).toBe("Unsaved words");
  expect(page.cron.cronFormEdited).toBe(true);
  expect(page.querySelector(shown("take-over"))).toBeNull();
});

it.each([true, false])(
  "drops the previous owner's model after a takeover (unsaved text: %s)",
  async (unsaved) => {
    const { page, takeOver } = await openTakeover(
      scheduledJob("weekly", {
        ownerProfileId: "alex",
        configRevision: "initial",
        payload: { kind: "agentTurn", message: "digest", model: "openai/previous-owner" },
        state: { lastRunStatus: "error", lastError: refusal("requester-access-ended") },
      }),
      { taken: { payload: { kind: "agentTurn", message: "digest" }, state: {} } },
    );
    expect(page.cron.cronForm.payloadModel).toBe("openai/previous-owner");
    expect(page.querySelector(shown("lost-access"))).not.toBeNull();
    if (unsaved) {
      page.patchForm({ payloadText: "My unsaved prompt" });
      await page.settle();
    }
    await takeOver();
    expect(page.cron.cronForm).toMatchObject({
      payloadModel: "",
      payloadText: unsaved ? "My unsaved prompt" : "digest",
    });
    expect(page.cron.cronFormEdited).toBe(unsaved);
    expect(page.querySelector(shown("lost-access"))).toBeNull();
  },
);

it("says why a command taken over is still off when it can't be turned on", async () => {
  const { page, takeOver } = await openTakeover(
    scheduledJob("weekly", {
      ownerProfileId: "alex",
      configRevision: "initial",
      payload: hostCommand,
    }),
    {
      turnOn: () => {
        throw new Error("The command needs approval.");
      },
    },
  );
  await takeOver();
  expect(page.cron.cronEditingJob).toMatchObject({ ownerProfileId: "sam", enabled: false });
  await waitForCronPage(() =>
    expect(page.querySelector(".callout.danger")?.textContent).toContain(
      "You’re the owner now, but the automation is still off.",
    ),
  );
  expect(page.querySelector(".callout.danger")?.textContent).toContain(
    "The command needs approval.",
  );
});

it.each([
  { name: "their own", job: { ownerProfileId: "sam" }, says: "Owner: Sam", button: false },
  { name: "another person's", job: {}, says: "Owner: Alex", button: true },
  { name: "an ownerless", job: { ownerProfileId: undefined }, says: "Unassigned", button: true },
  {
    name: "a sandboxed stream",
    job: {
      schedule: { kind: "stream" as const, command: ["watch"] },
      canAcceptTransfer: false,
    },
    says: "Create it again from your own chat.",
    button: false,
  },
  {
    name: "a reset-paused",
    job: { enabled: false, transferBlockedBySuspension: true as const },
    says: "Review paused automations",
    button: false,
  },
  {
    name: "another person's",
    viewer: "gateway-owner",
    job: {},
    says: "To take over this automation, sign in with your own profile.",
    button: false,
  },
  {
    name: "a switched-off ownerless",
    viewer: "gateway-owner",
    job: {
      ownerProfileId: undefined,
      enabled: false,
      state: { lastError: "This automation has no owner. An administrator can take it over." },
    },
    says: "To take over this automation, sign in with your own profile.",
    button: false,
  },
  {
    name: "another person's (verified)",
    viewer: "gateway-owner",
    job: { canAcceptTransfer: true },
    says: "Owner: Alex",
    button: true,
  },
  {
    name: "another person's",
    viewer: "sam",
    scopes: ["operator.write"],
    job: {},
    says: "Email Alex",
    button: false,
  },
])("tells $viewer what they can do with $name automation", async (entry) => {
  const { job, viewer, scopes, says, button } = entry;
  const { page } = await openTakeover(
    scheduledJob("weekly", { ownerProfileId: "alex", configRevision: "initial", ...job }),
    { viewer, scopes },
  );
  await waitForCronPage(() =>
    expect(page.querySelector(shown("owner"))?.textContent).toContain(says),
  );
  expect(page.querySelector(shown("take-over")) !== null).toBe(button);
});

it("offers the paused automations when the Gateway has one person", async () => {
  const { page } = await openTakeover(
    scheduledJob("weekly", {
      ownerProfileId: "sam",
      configRevision: "initial",
      enabled: false,
      transferBlockedBySuspension: true,
    }),
    { viewer: "sam", users: () => ({ profiles: people().profiles.slice(1) }) },
  );
  await waitForCronPage(() =>
    expect(page.querySelector(shown("review-paused"))?.textContent).toBe(
      "Review paused automations",
    ),
  );
});

it("shows no name field to someone who can only look", async () => {
  const job: CronJob = {
    ...scheduledJob("weekly", { name: "Weekly report", displayName: "Team digest" }),
    ownerProfileId: "sam",
    canManage: false,
  };
  const request = cronRpc({
    "users.list": people,
    "cron.list": () => cronListResponse([job]),
    "cron.get": () => job,
  });
  const { page } = await mountOwner(request, "alex", 1);
  await editJob(page, job.id);
  expect(page.querySelector("#cron-payload-text")).not.toBeNull();
  expect(page.querySelector("#cron-name")).toBeNull();
});

it.each([
  { change: "took over", canManage: false },
  { change: "took over but still lets them edit", canManage: true },
])("explains a refused save after someone $change", async ({ canManage }) => {
  const reason = "Save this change first, then turn the automation on.";
  let current: CronJob = {
    ...scheduledJob("weekly", { ownerProfileId: "alex", configRevision: "first" }),
    canManage: true,
  };
  const request = cronRpc({
    "users.list": people,
    "cron.list": () => cronListResponse([current]),
    "cron.get": () => current,
    "cron.update": () => {
      throw new Error(reason);
    },
  });
  const { page } = await mountOwner(request, "alex", 1);
  await editJob(page, current.id);
  fillInput(page, "#cron-name", "My unsaved text");
  await page.settle();
  current = { ...current, ownerProfileId: "sam", canManage, configRevision: "second" };
  page.querySelector<HTMLButtonElement>(shown("submit"))!.click();
  const takenOver =
    "Sam took over this automation while you were editing, so your changes weren’t saved.";
  await waitForCronPage(() => expect(page.textContent).toContain(canManage ? reason : takenOver));
  expect(page.textContent).not.toContain(canManage ? takenOver : reason);
  expect(page.querySelector<HTMLInputElement>("#cron-name")?.value).toBe("My unsaved text");
  expect(page.querySelector(shown("submit")) !== null).toBe(canManage);
  if (!canManage) {
    expect(page.querySelector(shown("owner"))?.textContent).toContain("Owner: Sam");
  }
});

const stream = { kind: "stream" as const, command: ["watch"] };
it.each([
  { cause: refusal("requester-access-ended"), job: {}, says: "continues by itself when they have" },
  { cause: refusal("sign-in-ended"), job: {}, says: "continues by itself when they have" },
  {
    cause: refusal("channel-access-ended"),
    job: {},
    says: "continues by itself when they can again",
  },
  { cause: refusal("role-denies"), job: {}, says: "Alex’s role no longer allows" },
  {
    cause: refusal("requester-access-ended"),
    job: { schedule: stream },
    says: "continues by itself when they have",
  },
  {
    cause: refusal("role-denies"),
    job: { schedule: stream },
    says: "Alex’s role no longer allows",
  },
  {
    cause: refusal("agent-not-in-role"),
    job: { schedule: stream },
    says: "Alex’s role no longer allows",
  },
  { cause: refusal("automation-owner-removed"), job: {}, says: "profile no longer exists" },
  {
    cause: refusal("automation-owner-removed"),
    job: { ownerProfileId: "deleted-profile" },
    says: "profile no longer exists",
  },
  { cause: refusal("invitation-ended"), job: { enabled: false }, says: "invitation has ended" },
  {
    cause:
      "This automation has no owner. An administrator can take it over on the Automations page, then turn it on.",
    job: { enabled: false, ownerProfileId: undefined },
    says: "This automation has no owner.",
  },
  {
    cause:
      "OpenClaw did not run this automation. The automation's human owner no longer exists. Ask an administrator to select a new owner on the Automations page before running it again.",
    job: {},
    says: "profile no longer exists",
  },
  {
    cause:
      "This automation stopped because its owner can no longer run it. Restore the owner's access, then turn it off and on again. If they’ve left, an administrator can create it again.",
    job: { schedule: stream },
    says: "Stopped: Alex",
  },
])("explains the wait and offers Take over beside it: $says", async ({ cause, job, says }) => {
  const { page } = await openTakeover(
    scheduledJob("weekly", {
      ownerProfileId: "alex",
      configRevision: "initial",
      state: { lastRunStatus: "error", lastError: cause },
      ...job,
    }),
  );
  await waitForCronPage(() =>
    expect(page.querySelector(shown("lost-access"))?.textContent).toContain(says),
  );
  expect(page.querySelector(shown("take-over"))).not.toBeNull();
});
