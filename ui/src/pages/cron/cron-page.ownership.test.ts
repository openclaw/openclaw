import { afterEach, expect, it, vi } from "vitest";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import type { CronJob } from "../../api/types.ts";
import {
  createContext,
  createGateway,
  createPage,
  cronListResponse,
  operatorHello,
  waitForCronPage,
} from "./cron-page.test-support.tsx";
import { cronRpc } from "./cron-rpc.test-support.ts";
import { scheduledJob } from "./view.test-support.ts";

const mounted: ReturnType<typeof createPage>[] = [];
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
  const gateway = createGateway({ request } as unknown as GatewayBrowserClient, true);
  gateway.emitSnapshot({
    hello: operatorHello(["operator.admin"]),
    selfUser: { id: "alice", identity: { type: "profile", id: "alice" } },
  });
  const page = createPage(createContext(gateway), { render: true });
  mounted.push(page);
  const canRun = async (job: CronJob) => {
    page.selectJob(job);
    await page.settle();
    return page.querySelector('[data-test-id="cron-run-now"]') !== null;
  };
  await waitForCronPage(() => expect(page.cron.cronJobs).toHaveLength(2));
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
  const owner = page.querySelector<HTMLButtonElement>("#cron-owner-profile-id");
  expect(owner).not.toBeNull();
  expect(page.querySelector('[data-chat-model-select="true"]')?.getAttribute("aria-disabled")).toBe(
    "false",
  );
  expect(owner?.matches(":disabled")).toBe(false);
  page.patchForm({ name: "Edited by owner", ownerProfileId: "bob" });
  await page.settle();
  expect(page.cron.cronForm.name).toBe("Edited by owner");
  expect(page.cron.cronForm.ownerProfileId).toBe("bob");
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
  page.querySelector<HTMLButtonElement>('[data-test-id="cron-edit"]')!.click();
  await waitForCronPage(() =>
    expect(page.querySelector("#cron-owner-profile-id")?.textContent).toBe(
      "Alex Morgan · Shared owner",
    ),
  );
});

function mountOwner(request: ReturnType<typeof cronRpc>, id: string, scopes = ["operator.write"]) {
  const gateway = createGateway({ request } as unknown as GatewayBrowserClient, true);
  gateway.emitSnapshot({
    hello: operatorHello(scopes),
    selfUser: { id, identity: { type: "profile", id } },
  });
  const page = createPage(createContext(gateway), { render: true });
  mounted.push(page);
  return { gateway, page };
}

it("uses the current viewer’s access for Shared owner jobs and requires write scope", async () => {
  const id = "gateway-owner";
  const own = { ...scheduledJob("own"), ownerProfileId: id, canManage: true };
  const other = { ...scheduledJob("other"), ownerProfileId: id, canManage: false };
  const legacy = { ...scheduledJob("legacy"), ownerProfileId: id };
  const jobs = [own, other, legacy];
  const request = cronRpc({ "cron.list": () => cronListResponse(jobs) });
  const { gateway, page } = mountOwner(request, id);
  await waitForCronPage(() => expect(page.cron.cronJobs).toHaveLength(3));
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

it("keeps a verified owner’s controls after an update returns only the job definition", async () => {
  const id = "gateway-owner";
  const job = scheduledJob("weekly", {
    ownerProfileId: id,
    canManage: true,
    enabled: true,
    configRevision: "initial",
  });
  const updated = scheduledJob("weekly", {
    ownerProfileId: id,
    enabled: false,
    configRevision: "paused",
  });
  let current = job;
  const request = cronRpc({
    "cron.list": () => cronListResponse([current]),
    "cron.update": () => {
      current = { ...updated, canManage: true };
      return updated;
    },
  });
  const { page } = mountOwner(request, id);
  await waitForCronPage(() => expect(page.cron.cronJobs).toHaveLength(1));
  page.selectJob(job);
  await page.settle();
  page.querySelector<HTMLInputElement>('[data-test-id="cron-toggle-enabled"] input')!.click();
  await waitForCronPage(() => expect(page.cron.cronJobs[0]?.configRevision).toBe("paused"));
  await page.settle();
  expect(page.querySelector('[data-test-id="cron-run-now"]')).not.toBeNull();
});

it("saves a paused agent turn for Shared owner without enabling it or asking for acceptance", async () => {
  const id = "gateway-owner";
  const job = scheduledJob("weekly", {
    ownerProfileId: "alex",
    enabled: false,
    configRevision: "initial",
  });
  let current = job;
  const request = cronRpc({
    "cron.list": () => cronListResponse([current]),
    "cron.update": () => (current = { ...job, ownerProfileId: id, configRevision: "saved" }),
  });
  const { page } = mountOwner(request, id, ["operator.admin"]);
  await waitForCronPage(() => expect(page.cron.cronJobs).toHaveLength(1));
  page.selectJob(job);
  await page.settle();
  page.querySelector<HTMLButtonElement>('[data-test-id="cron-edit"]')!.click();
  await page.settle();
  page.patchForm({ ownerProfileId: id });
  page.submitForm();
  await waitForCronPage(() => expect(page.cron.cronEditingJob?.ownerProfileId).toBe(id));
  const changes = request.mock.calls.filter(
    ([method]) => method === "cron.update" || method === "cron.run",
  );
  expect(changes).toEqual([
    [
      "cron.update",
      expect.objectContaining({
        id: job.id,
        expectedConfigRevision: job.configRevision,
        patch: expect.objectContaining({
          ownerProfileId: id,
          payload: expect.objectContaining(job.payload),
        }),
      }),
    ],
  ]);
  expect(changes[0]?.[1]).not.toHaveProperty("patch.enabled");
  expect(page.cron.cronEditingJob?.enabled).toBe(false);
  expect(page.querySelector('[data-test-id="cron-accept-transfer"]')).toBeNull();
});

it("lets the owner pause a host command while only administrators can enable or run it", async () => {
  const matchMedia = window.matchMedia.bind(window);
  vi.spyOn(window, "matchMedia").mockImplementation((query) => {
    const media = matchMedia(query);
    if (query === "(max-width: 640px)") {
      Object.defineProperty(media, "matches", { value: true });
    }
    return media;
  });
  const job = scheduledJob("command", {
    ownerProfileId: "alex",
    enabled: true,
    payload: { kind: "command", argv: ["fixture"] },
  });
  const paused = { ...job, id: "paused", enabled: false };
  const request = cronRpc({ "cron.list": () => cronListResponse([job, paused]) });
  const { gateway, page } = mountOwner(request, "alex");
  await waitForCronPage(() => expect(page.cron.cronJobs).toHaveLength(2));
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
