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
import { cronRpc, emitEvent } from "./cron-rpc.test-support.ts";
import { scheduledJob } from "./view.test-support.ts";

const mounted: ReturnType<typeof createPage>[] = [];
afterEach(() => {
  mounted.splice(0).forEach((page) => page.remove());
  vi.restoreAllMocks();
});

it.each([true, false, undefined])(
  "uses Gateway account-replacement eligibility %s",
  async (eligible) => {
    const job = {
      ...scheduledJob("owned"),
      configRevision: "reviewed-revision",
      ownerProfileId: "bob",
      canUseOwnAccount: eligible,
    };
    const request = cronRpc({
      "cron.list": () => cronListResponse([job]),
      "cron.get": () => job,
    });
    const { gateway, page } = await mountOwner(request, "alice", 1, ["operator.admin"]);
    page.selectJob(job);
    await page.settle();
    page.querySelector<HTMLButtonElement>('[data-test-id="cron-edit"]')!.click();
    await page.settle();
    expect(page.querySelector('[data-test-id="cron-save-own-account"]') !== null).toBe(
      eligible === true,
    );
    gateway.emitSnapshot({ hello: operatorHello(["operator.read", "operator.write"]) });
    await page.settle();
    expect(page.querySelector('[data-test-id="cron-save-own-account"]')).toBeNull();
  },
);

it.each([true, false])(
  "shows account recovery for an eligible member owner (%s)",
  async (eligible) => {
    const job = scheduledJob("member-owned", {
      configRevision: "reviewed-revision",
      ownerProfileId: "alice",
      canManage: true,
      canUseOwnAccount: eligible,
    });
    const request = cronRpc({ "cron.list": () => cronListResponse([job]), "cron.get": () => job });
    const { page } = await mountOwner(request, "alice", 1, ["operator.read", "operator.write"]);
    page.selectJob(job);
    await page.settle();
    page.querySelector<HTMLButtonElement>('[data-test-id="cron-edit"]')!.click();
    await page.settle();
    expect(page.querySelector('[data-test-id="cron-save-own-account"]') !== null).toBe(eligible);
    if (eligible) {
      const help = page.querySelector(".cron-account-save")?.textContent;
      expect(help).toContain("Future runs use your account and permissions.");
      expect(help).not.toContain("You’ll own this automation.");
    }
  },
);

it("uses only the current draft target's account eligibility", async () => {
  const job = scheduledJob("retarget", {
    agentId: "restricted",
    ownerProfileId: "alice",
    configRevision: "reviewed-revision",
    canManage: true,
    canUseOwnAccount: false,
  });
  const slow = Promise.withResolvers<CronJob>();
  let allowMain = true;
  const request = cronRpc({
    "cron.list": () => cronListResponse([job]),
    "cron.get": (params) => {
      const target = (params as { accountTarget?: { agentId?: string; sessionKey?: string } })
        .accountTarget;
      if (target?.agentId === "slow") {
        return slow.promise;
      }
      return target
        ? { ...job, canUseOwnAccount: allowMain && target.agentId === "main" && !target.sessionKey }
        : job;
    },
  });
  const { gateway, page } = await mountOwner(request, "alice", 1, [
    "operator.read",
    "operator.write",
  ]);
  page.selectJob(job, undefined, true);
  await page.settle();
  const accountButton = () => page.querySelector('[data-test-id="cron-save-own-account"]');
  expect(accountButton()).toBeNull();
  page.patchForm({ name: "Local draft", agentId: "slow" });
  await waitForCronPage(() =>
    expect(request).toHaveBeenCalledWith("cron.get", {
      id: job.id,
      accountTarget: expect.objectContaining({ agentId: "slow" }),
    }),
  );
  page.patchForm({ agentId: "main" });
  await waitForCronPage(() => expect(accountButton()).not.toBeNull());
  page.patchForm({ sessionKey: "agent:restricted:private" });
  await waitForCronPage(() => expect(accountButton()).toBeNull());
  slow.resolve({ ...job, canUseOwnAccount: true });
  await page.settle();
  expect(accountButton()).toBeNull();
  page.patchForm({ sessionKey: "" });
  await waitForCronPage(() => expect(accountButton()).not.toBeNull());
  allowMain = false;
  emitEvent(gateway);
  await waitForCronPage(() => expect(accountButton()).toBeNull());
  expect(page.cron.cronForm.name).toBe("Local draft");
  expect(page.cron.cronEditingJob).toMatchObject({
    agentId: "restricted",
    canUseOwnAccount: false,
  });
});

it("refreshes account eligibility after a toggle and a same-revision viewer change", async () => {
  const initial = scheduledJob("eligibility", {
    ownerProfileId: "alice",
    canUseOwnAccount: true,
    enabled: true,
    configRevision: "initial",
  });
  let current = initial;
  let eligible = true;
  const request = cronRpc({
    "cron.list": () => cronListResponse([current]),
    "cron.get": () => ({ ...current, canUseOwnAccount: eligible }),
    "cron.update": () => {
      current = {
        ...initial,
        canUseOwnAccount: undefined,
        enabled: false,
        configRevision: "paused",
      };
      return current;
    },
  });
  const { gateway, page } = await mountOwner(request, "alice", 1, ["operator.admin"]);
  page.selectJob(initial);
  await page.settle();
  page.querySelector<HTMLButtonElement>('[data-test-id="cron-edit"]')!.click();
  await page.settle();
  const accountButton = () => page.querySelector('[data-test-id="cron-save-own-account"]');
  expect(accountButton()?.textContent).toContain("Save using my account");
  page.querySelector<HTMLInputElement>('[data-test-id="cron-toggle-enabled"] input')!.click();
  await waitForCronPage(() => {
    expect(page.cron.cronEditingJob?.configRevision).toBe("paused");
    expect(accountButton()).not.toBeNull();
  });
  eligible = false;
  gateway.emitSnapshot({ hello: operatorHello(["operator.admin"]) });
  await waitForCronPage(() => expect(accountButton()).toBeNull());
  eligible = true;
  emitEvent(gateway);
  await waitForCronPage(() => expect(accountButton()).not.toBeNull());
  gateway.emitSnapshot({ selfUser: { id: "bob", identity: { type: "profile", id: "bob" } } });
  await waitForCronPage(() => expect(page.cron.cronEditingJob).toBeNull());
  expect(accountButton()).toBeNull();
});

it("lets the assigned viewer authorize future runs after a profile merge and keeps the automation paused", async () => {
  const initial = scheduledJob("recipient", {
    ownerProfileId: "former-alice",
    enabled: false,
    configRevision: "assigned",
    pendingOwnerAuthorization: { canAuthorize: false },
  });
  let current = initial;
  let canAuthorize = false;
  const read = () => ({
    ...current,
    pendingOwnerAuthorization: current.pendingOwnerAuthorization ? { canAuthorize } : undefined,
  });
  const request = cronRpc({
    "cron.list": () => cronListResponse([read()]),
    "cron.get": read,
    "cron.update": () =>
      (current = {
        ...current,
        ownerProfileId: "alice",
        configRevision: "authorized",
        pendingOwnerAuthorization: undefined,
      }),
  });
  const { gateway, page } = await mountOwner(request, "bob", 1, ["operator.admin"]);
  page.selectJob(initial);
  await page.settle();
  const button = () =>
    page.querySelector<HTMLButtonElement>('[data-test-id="cron-authorize-owner-execution"]');
  expect(page.textContent).toContain("The owner must authorize future runs");
  expect(button()).toBeNull();
  expect(page.querySelector('[data-test-id="cron-run-now"]')).toBeNull();
  expect(
    page.querySelector<HTMLInputElement>('[data-test-id="cron-toggle-enabled"] input')?.disabled,
  ).toBe(true);
  canAuthorize = true;
  gateway.emitSnapshot({ selfUser: { id: "alice", identity: { type: "profile", id: "alice" } } });
  await waitForCronPage(() =>
    expect(page.cron.cronJobs[0]?.pendingOwnerAuthorization?.canAuthorize).toBe(true),
  );
  page.selectJob(page.cron.cronJobs[0]!);
  await waitForCronPage(() => expect(button()).not.toBeNull());
  expect(page.querySelector('[data-test-id="cron-run-now"]')).toBeNull();
  expect(
    page.querySelector<HTMLInputElement>('[data-test-id="cron-toggle-enabled"] input')?.disabled,
  ).toBe(false);
  button()!.click();
  await waitForCronPage(() => {
    expect(page.cron.cronEditingJob?.configRevision).toBe("authorized");
    expect(button()).toBeNull();
  });
  expect(page.cron.cronEditingJob?.enabled).toBe(false);
  expect(
    request.mock.calls.filter(([method]) => method === "cron.update" || method === "cron.run"),
  ).toEqual([
    [
      "cron.update",
      {
        id: initial.id,
        expectedConfigRevision: "assigned",
        patch: {},
        authorizeOwnerExecution: true,
      },
    ],
  ]);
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

it.each(["local", "owner", "member", "unavailable", "sender", "linked", "v2", "denied"])(
  "offers the correct pending Shared owner action to the %s viewer",
  async (kind) => {
    const job = scheduledJob("weekly", {
      ownerProfileId: kind === "v2" ? undefined : "alex",
      pendingOwnerProfileId: "gateway-owner",
      configRevision: "offered",
      ...(kind === "v2" || kind === "denied"
        ? { canManage: true, canAcceptTransfer: kind === "v2" }
        : {}),
    });
    const request = cronRpc({
      "cron.list": () => cronListResponse([job]),
      "cron.get": () => job,
      "openclawId.status": () => {
        if (kind === "unavailable") {
          throw new Error("Unavailable");
        }
        return {
          channel: kind === "local" ? "local_operator" : "tunnel",
          owner: kind !== "member" && kind !== "v2",
          connection: { kind: kind === "denied" ? "owner" : kind === "v2" ? "none" : kind },
        };
      },
      "cron.update": () => ({ ...job, pendingOwnerProfileId: undefined }),
    });
    const sender = kind === "sender";
    const id = sender ? "alex" : kind === "linked" ? "sam" : "gateway-owner";
    const { page } = await mountOwner(request, id, 1, [
      sender ? "operator.write" : "operator.admin",
    ]);
    page.selectJob(job);
    await page.settle();
    const banner = page.querySelector('[data-test-id="cron-transfer-pending"]')?.textContent;
    if (kind === "v2" || kind === "denied") {
      expect(request.mock.calls.some(([method]) => method === "openclawId.status")).toBe(false);
    }
    if (kind === "unavailable") {
      expect(banner).toContain("Couldn’t verify your OpenClaw ID");
      expect(banner).not.toContain("connect as the OpenClaw ID owner");
    } else if (kind !== "owner") {
      expect(banner).toContain("connect as the OpenClaw ID owner");
      expect(banner).not.toContain("Reopen this automation");
    }
    const button = () =>
      page.querySelector<HTMLButtonElement>('[data-test-id="cron-accept-transfer"]');
    if (sender || kind === "owner" || kind === "v2") {
      await waitForCronPage(() =>
        expect(button()?.textContent).toContain(
          sender ? "Cancel transfer" : "Accept and use my account",
        ),
      );
      button()!.click();
      await waitForCronPage(() =>
        expect(request).toHaveBeenCalledWith("cron.update", {
          id: job.id,
          expectedConfigRevision: "offered",
          patch: { ownerProfileId: id },
        }),
      );
    } else {
      expect(button()).toBeNull();
    }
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

it.each(["alex", "sam"])(
  "preserves %s's transfer draft through a conflicting Save until Cancel",
  async (viewer) => {
    const original = scheduledJob("weekly", {
      ownerProfileId: "alex",
      pendingOwnerProfileId: "sam",
      configRevision: "old",
    });
    const latest = { ...original, name: "New settings", configRevision: "new" };
    let current = original;
    let unavailable = false;
    const request = cronRpc({
      "cron.list": () => cronListResponse([current]),
      "cron.get": () => {
        if (unavailable) {
          throw new Error("Unavailable");
        }
        return current;
      },
      "cron.update": () => {
        if (current === original) {
          current = latest;
          unavailable = viewer === "sam";
          throw Object.assign(new Error("Changed"), { details: { code: "CRON_JOB_CHANGED" } });
        }
        return { ...latest, pendingOwnerProfileId: undefined };
      },
    });
    const { page } = await mountOwner(request, viewer, 1, [
      viewer === "alex" ? "operator.write" : "operator.admin",
    ]);
    page.selectJob(original, undefined, true);
    await page.settle();
    page.patchForm({ name: "Local draft" });
    const button = (id: string) =>
      page.querySelector<HTMLButtonElement>(`[data-test-id="cron-${id}"]`);
    button("submit")!.click();
    const updates = () => request.mock.calls.filter(([method]) => method === "cron.update");
    await waitForCronPage(() => expect(updates()).toHaveLength(1));
    await waitForCronPage(() => expect(page.cron.cronMutations.size).toBe(0));
    expect(updates()[0]?.[1]).toHaveProperty("expectedConfigRevision", "old");
    expect(page.cron.cronForm.name).toBe("Local draft");
    expect(page.cron.cronEditingJob?.configRevision).toBe("old");
    expect(button("accept-transfer")).toBeNull();
    expect(button("submit")?.disabled).toBe(true);
    page.submitForm();
    await page.settle();
    expect(updates()).toHaveLength(1);
    if (unavailable) {
      expect(page.textContent).toContain("retry loading");
      unavailable = false;
      button("cancel")!.click();
    }
    await waitForCronPage(() =>
      expect(page.textContent).toContain("discard your edits and review"),
    );
    expect(page.cron.cronForm.name).toBe("Local draft");
    expect(
      page.querySelector<HTMLInputElement>('[data-test-id="cron-toggle-enabled"] input')?.disabled,
    ).toBe(true);
    button("cancel")!.click();
    await waitForCronPage(() =>
      expect(page.querySelector<HTMLInputElement>("#cron-name")?.value).toBe(latest.name),
    );
    expect(page.cron.cronFormEdited).toBe(false);
    expect(page.cron.cronEditingJob?.configRevision).toBe("new");
    button("accept-transfer")!.click();
    await waitForCronPage(() => expect(updates()).toHaveLength(2));
    expect(updates()[1]?.[1]).toEqual({
      id: original.id,
      expectedConfigRevision: "new",
      patch: { ownerProfileId: viewer },
    });
  },
);

it.each(["desktop", "phone"])(
  "shows current paused and suspended switches on %s without changing a transfer draft",
  async (layout) => {
    if (layout === "phone") {
      usePhoneLayout();
    }
    const job = scheduledJob("weekly", {
      enabled: true,
      ownerProfileId: "alex",
      pendingOwnerProfileId: "sam",
      configRevision: "old",
    });
    let current = job;
    const request = cronRpc({
      "cron.list": () => cronListResponse([current]),
      "cron.get": () => current,
    });
    const { page, gateway } = await mountOwner(request, "alex", 1);
    page.selectJob(job, undefined, true);
    await page.settle();
    const toggle = () =>
      page.querySelector<HTMLInputElement>('[data-test-id="cron-toggle-enabled"] input');
    expect(toggle()?.checked).toBe(true);
    expect(toggle()?.disabled).toBe(false);
    page.patchForm({ name: "Local draft" });
    for (const suspended of [false, true]) {
      current = {
        ...job,
        enabled: false,
        configRevision: suspended ? "suspended" : "paused",
        transferBlockedBySuspension: suspended || undefined,
      };
      emitEvent(gateway);
      await waitForCronPage(() =>
        expect(page.textContent).toContain("discard your edits and review"),
      );
      await waitForCronPage(() =>
        expect(page.textContent?.includes("needs reauthorization")).toBe(suspended),
      );
      expect.soft(toggle()?.checked).toBe(false);
      expect.soft(toggle()?.disabled).toBe(true);
      toggle()?.click();
      await page.settle();
      expect(page.cron.cronEditingJob?.configRevision).toBe("old");
      expect(page.cron.cronForm.name).toBe("Local draft");
      expect(page.cron.cronForm.enabled).toBe(true);
    }
    expect(request.mock.calls.some(([method]) => method === "cron.update")).toBe(false);
  },
);

it.each(["desktop", "phone"])(
  "keeps a missing transfer draft copyable until explicit discard on %s",
  async (layout) => {
    if (layout === "phone") {
      usePhoneLayout();
    }
    const job = scheduledJob("weekly", {
      ownerProfileId: "alex",
      pendingOwnerProfileId: "sam",
      configRevision: "old",
    });
    let missing = "";
    const request = cronRpc({
      "cron.list": () => cronListResponse(missing === job.id ? [] : [job]),
      "cron.get": () => {
        if (missing) {
          throw Object.assign(new Error("Unavailable"), {
            details: { code: "CRON_JOB_NOT_FOUND", jobId: missing },
          });
        }
        return job;
      },
    });
    const { page, gateway } = await mountOwner(request, "alex", 1);
    page.routeSearch = "?job=weekly&tab=settings";
    await waitForCronPage(() => expect(page.querySelector("#cron-name")).not.toBeNull());
    page.patchForm({ name: "Keep my notes" });
    const cancel = () => page.querySelector<HTMLButtonElement>('[data-test-id="cron-cancel"]')!;
    missing = "different";
    emitEvent(gateway);
    await waitForCronPage(() => expect(page.textContent).toContain("retry loading"));
    missing = job.id;
    cancel().click();
    await waitForCronPage(() => expect(page.textContent).toContain("return to Automations"));
    expect(page.querySelector<HTMLInputElement>("#cron-name")?.value).toBe("Keep my notes");
    expect(page.cron.cronEditingJob?.configRevision).toBe("old");
    expect(page.querySelector('[data-test-id="cron-accept-transfer"]')).toBeNull();
    expect(page.querySelector<HTMLButtonElement>('[data-test-id="cron-submit"]')?.disabled).toBe(
      true,
    );
    page.submitForm();
    const reads = () => request.mock.calls.filter(([method]) => method === "cron.get").length;
    const before = reads();
    cancel().click();
    await page.settle();
    expect(page.routeSearch).toBe("");
    expect(page.cron.cronEditingJob).toBeNull();
    expect(page.cron.cronFormEdited).toBe(false);
    expect(page.querySelector("#cron-name")).toBeNull();
    expect(reads()).toBe(before);
    expect(request.mock.calls.some(([method]) => method === "cron.update")).toBe(false);
  },
);

it.each(["reconnect", "selection change"])(
  "ignores late not-found replies after a %s",
  async (scenario) => {
    const job = scheduledJob("weekly", {
      ownerProfileId: "alex",
      pendingOwnerProfileId: "sam",
      configRevision: "old",
    });
    const other = scheduledJob("other", { ownerProfileId: "alex", configRevision: "second" });
    const late = Promise.withResolvers<CronJob>();
    let slow = false;
    let current = job;
    const request = cronRpc({
      "cron.list": () => cronListResponse([job, other]),
      "cron.get": () => (slow ? late.promise : current),
    });
    const { page, gateway } = await mountOwner(request, "alex", 2);
    page.selectJob(job, undefined, true);
    await page.settle();
    page.patchForm({ name: "Local draft" });
    slow = true;
    request.mockClear();
    emitEvent(gateway);
    await waitForCronPage(() => expect(request).toHaveBeenCalledWith("cron.get", { id: job.id }));
    slow = false;
    if (scenario === "reconnect") {
      current = { ...job, configRevision: "new", name: "Fresh" };
      gateway.emitSnapshot({ phase: "stopped", hello: null });
      gateway.emitSnapshot({ phase: "connected", hello: operatorHello(["operator.write"]) });
      await waitForCronPage(() =>
        expect(page.textContent).toContain("discard your edits and review"),
      );
    } else {
      current = other;
      page.selectJob(other, undefined, true);
      page.patchForm({ name: "Local draft" });
    }
    late.reject(
      Object.assign(new Error("Unavailable"), {
        details: { code: "CRON_JOB_NOT_FOUND", jobId: job.id },
      }),
    );
    await page.settle();
    expect(page.cron.cronForm.name).toBe("Local draft");
    expect(page.textContent).not.toContain("return to Automations");
    page.querySelector<HTMLButtonElement>('[data-test-id="cron-cancel"]')!.click();
    await page.settle();
    expect(page.cron.cronEditingJob?.id).toBe(current.id);
    expect(page.cron.cronForm.name).toBe(current.name);
    expect(page.cron.cronFormEdited).toBe(false);
    expect(request.mock.calls.some(([method]) => method === "cron.update")).toBe(false);
  },
);

it("retires a changed transfer draft when opening a different job", async () => {
  const first = scheduledJob("first", { ownerProfileId: "alex", configRevision: "old" });
  const other = scheduledJob("other", {
    ownerProfileId: "alex",
    configRevision: "other",
    pendingOwnerProfileId: "sam",
  });
  let current = first;
  const request = cronRpc({
    "cron.list": () => cronListResponse([current, other]),
    "cron.get": () => current,
    "cron.update": () => ({ ...other, pendingOwnerProfileId: undefined }),
  });
  const { page, gateway } = await mountOwner(request, "alex", 2);
  page.selectJob(first, undefined, true);
  page.patchForm({ name: "Draft" });
  current = { ...first, pendingOwnerProfileId: "sam", configRevision: "changed" };
  emitEvent(gateway);
  await waitForCronPage(() => expect(page.textContent).toContain("discard your edits and review"));
  current = other;
  page.selectJob(other, undefined, true);
  await page.settle();
  expect(page.textContent).not.toContain("discard your edits and review");
  page.querySelector<HTMLButtonElement>('[data-test-id="cron-accept-transfer"]')!.click();
  await waitForCronPage(() =>
    expect(request).toHaveBeenCalledWith("cron.update", {
      id: other.id,
      expectedConfigRevision: "other",
      patch: { ownerProfileId: "alex" },
    }),
  );
});

it.each([
  "sender",
  "recipient",
  "sender to Shared",
  "Shared sender",
  "sender in settings",
  "sender with draft",
  "recipient with draft",
])("keeps the offer visible and waits for reauthorization for the %s", async (kind) => {
  const sender = !kind.startsWith("recipient");
  const ownerProfileId = kind === "Shared sender" ? "gateway-owner" : "alex";
  const pendingOwnerProfileId = kind === "sender to Shared" ? "gateway-owner" : "sam";
  const offer = scheduledJob("weekly", {
    ownerProfileId,
    pendingOwnerProfileId,
    enabled: false,
    reauthorizationRequired: true,
    configRevision: "paused",
    canManage: sender,
    ...(pendingOwnerProfileId === "gateway-owner" ? { canAcceptTransfer: false } : {}),
  });
  const blocked: CronJob = {
    ...offer,
    transferBlockedBySuspension: true,
    configRevision: "suspended",
  };
  let current = offer;
  const next = Promise.withResolvers<CronJob>();
  let reconnecting = false;
  const request = cronRpc({
    "cron.list": () => cronListResponse([current]),
    "cron.get": () => (reconnecting ? next.promise : current),
    "cron.update": () => ({ ...offer, pendingOwnerProfileId: undefined }),
  });
  const id = sender ? ownerProfileId : pendingOwnerProfileId;
  const scopes = kind === "recipient with draft" ? ["operator.admin"] : ["operator.write"];
  const { gateway, page } = await mountOwner(request, id, 1, scopes);
  const draft = kind.endsWith("with draft");
  page.selectJob(offer, undefined, draft || kind === "sender in settings" ? true : undefined);
  if (draft) {
    await page.settle();
    page.patchForm({ name: "Draft" });
  }
  const action = () =>
    page.querySelector<HTMLButtonElement>('[data-test-id="cron-accept-transfer"]');
  await waitForCronPage(() =>
    expect(action()?.textContent).toContain(
      sender ? "Cancel transfer" : "Accept and use my account",
    ),
  );
  current = blocked;
  emitEvent(gateway);
  await waitForCronPage(() => expect(action()).toBeNull());
  expect(page.cron.cronEditingJob?.configRevision).toBe(draft ? "paused" : "suspended");
  expect(page.querySelector('[data-test-id="cron-transfer-pending"]')?.textContent).toContain(
    "pending. This automation needs reauthorization",
  );
  expect(page.textContent).not.toContain("Ask the agent to save");
  reconnecting = true;
  gateway.emitSnapshot({ phase: "stopped", hello: null });
  gateway.emitSnapshot({ phase: "connected", hello: operatorHello(scopes) });
  await page.settle();
  expect(action()).toBeNull();
  expect(request.mock.calls.some(([method]) => method === "cron.update")).toBe(false);
  current = { ...offer, reauthorizationRequired: undefined, configRevision: "restored" };
  reconnecting = false;
  next.resolve(current);
  if (draft) {
    await waitForCronPage(() =>
      expect(page.querySelector('[data-test-id="cron-transfer-pending"]')?.textContent).toContain(
        "pending. The current owner",
      ),
    );
    expect(page.textContent).not.toContain("Ask the agent to save");
    expect(page.cron.cronEditingJob?.configRevision).toBe("paused");
    expect(action()).toBeNull();
    expect(page.textContent).not.toContain("Save or discard");
    expect(page.textContent).toContain("choose Cancel");
    expect(page.querySelector<HTMLButtonElement>('[data-test-id="cron-submit"]')?.disabled).toBe(
      true,
    );
    page.submitForm();
    await page.settle();
    const restored = current;
    if (sender) {
      current = blocked;
      emitEvent(gateway);
      await waitForCronPage(() => expect(page.textContent).toContain("needs reauthorization"));
    }
    current = {
      ...current,
      pendingOwnerProfileId: undefined,
      transferBlockedBySuspension: undefined,
    };
    emitEvent(gateway);
    await waitForCronPage(() =>
      expect(page.querySelector('[data-test-id="cron-transfer-pending"]')).toBeNull(),
    );
    expect(page.cron.cronForm.name).toBe("Draft");
    expect(page.cron.cronFormEdited).toBe(true);
    expect(page.cron.cronEditingJob?.configRevision).toBe("paused");
    expect(request.mock.calls.some(([method]) => method === "cron.update")).toBe(false);
    current = restored;
    emitEvent(gateway);
    await waitForCronPage(() => expect(page.textContent).toContain("pending. The current owner"));
    page.querySelector<HTMLButtonElement>('[data-test-id="cron-cancel"]')!.click();
    await waitForCronPage(() => expect(page.cron.cronEditingJob?.configRevision).toBe("restored"));
  }
  await waitForCronPage(() => expect(action()).not.toBeNull());
  action()?.click();
  await waitForCronPage(() =>
    expect(request).toHaveBeenCalledWith("cron.update", {
      id: offer.id,
      expectedConfigRevision: "restored",
      patch: { ownerProfileId: id },
    }),
  );
});

it("waits for a full read of the saved Shared offer before allowing acceptance", async () => {
  const job = scheduledJob("weekly", { ownerProfileId: "alex", configRevision: "before" });
  const saved = { ...job, pendingOwnerProfileId: "gateway-owner", configRevision: "saved" };
  let current = job;
  let failed = false;
  const request = cronRpc({
    "cron.list": () => {
      if (failed) {
        throw new Error("List unavailable");
      }
      return cronListResponse([current]);
    },
    "cron.get": () => {
      if (failed) {
        throw new Error("Job unavailable");
      }
      return current;
    },
    "cron.update": () => {
      failed = true;
      return saved;
    },
    "openclawId.status": () => ({ channel: "tunnel", owner: true, connection: { kind: "owner" } }),
  });
  const { page, gateway } = await mountOwner(request, "gateway-owner", 1, ["operator.admin"]);
  page.selectJob(job, undefined, true);
  await page.settle();
  page.patchForm({ ownerProfileId: "gateway-owner" });
  page.submitForm();
  await waitForCronPage(() => expect(page.cron.cronEditingJob?.configRevision).toBe("saved"));
  const accept = () => page.querySelector('[data-test-id="cron-accept-transfer"]');
  await page.settle();
  expect(accept()).toBeNull();
  expect(request.mock.calls.some(([method]) => method === "openclawId.status")).toBe(false);
  failed = false;
  current = { ...saved, canAcceptTransfer: true };
  emitEvent(gateway);
  await waitForCronPage(() => expect(accept()).not.toBeNull());
  failed = true;
  emitEvent(gateway);
  await waitForCronPage(() => expect(accept()).toBeNull());
  expect(request.mock.calls.filter(([method]) => method === "cron.update")).toHaveLength(1);
});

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
    "openclawId.status": () => ({ channel: "tunnel", owner: true, connection: { kind: "owner" } }),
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

it.each(["alex", "gateway-owner", "sam"])(
  "protects a draft before %s acts on a newly arrived offer",
  async (viewer) => {
    const job = scheduledJob("weekly", { ownerProfileId: "alex", configRevision: "same" });
    const sender = viewer === job.ownerProfileId;
    let current = job;
    const request = cronRpc({
      "cron.list": () => cronListResponse([current]),
      "cron.get": () => current,
      "cron.update": () => {
        current = { ...job, ownerProfileId: viewer, configRevision: sender ? "same" : "accepted" };
        return current;
      },
      "openclawId.status": () => ({
        channel: "tunnel",
        owner: true,
        connection: { kind: "owner" },
      }),
    });
    const { gateway, page } = await mountOwner(request, viewer, 1, [
      sender ? "operator.write" : "operator.admin",
    ]);
    page.selectJob(job, undefined, true);
    await page.settle();
    page.patchForm({ name: "Draft" });
    const button = () =>
      page.querySelector<HTMLButtonElement>('[data-test-id="cron-accept-transfer"]');
    const updates = () => request.mock.calls.filter(([method]) => method === "cron.update");
    const offer = { ...job, pendingOwnerProfileId: sender ? "gateway-owner" : viewer };
    current = offer;
    emitEvent(gateway);
    await waitForCronPage(() => expect(button()).not.toBeNull());
    button()!.click();
    await page.settle();
    expect(updates()).toEqual([]);
    expect(page.cron.cronForm.name).toBe("Draft");
    expect(page.cron.cronFormEdited).toBe(true);
    expect(page.textContent).toContain("Save or discard");
    current = job;
    emitEvent(gateway);
    await waitForCronPage(() => expect(button()).toBeNull());
    expect(page.cron.cronForm.name).toBe("Draft");
    current = offer;
    emitEvent(gateway);
    await waitForCronPage(() => expect(button()).not.toBeNull());
    page.querySelector<HTMLButtonElement>('[data-test-id="cron-cancel"]')!.click();
    await page.settle();
    button()!.click();
    await waitForCronPage(() => expect(button()).toBeNull());
    expect(updates()).toEqual([
      [
        "cron.update",
        { id: job.id, expectedConfigRevision: "same", patch: { ownerProfileId: viewer } },
      ],
    ]);
    expect(page.cron.cronForm).toMatchObject({ name: job.name, ownerProfileId: viewer });
    expect(page.cron.cronFormEdited).toBe(false);
  },
);

it.each(["accept", "cancel", "reopen", "navigate", "access loss"])(
  "keeps the active editor intact when a pending transfer settles after a change (%s)",
  async (scenario) => {
    const owner = "alex";
    const receiver = "gateway-owner";
    const job = scheduledJob("weekly", {
      ownerProfileId: owner,
      pendingOwnerProfileId: receiver,
      configRevision: "original",
    });
    const other = scheduledJob("other", { ownerProfileId: receiver, configRevision: "other" });
    const pending = Promise.withResolvers<CronJob>();
    let current = job;
    const request = cronRpc({
      "cron.list": () => cronListResponse([current, other]),
      "cron.get": () => (scenario === "navigate" ? other : current),
      "cron.update": () => pending.promise,
      "openclawId.status": () => ({
        channel: "tunnel",
        owner: true,
        connection: { kind: "owner" },
      }),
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
    expect(page.cron.cronEditingJob).toMatchObject({
      id: selected.id,
      configRevision: selected.configRevision,
      ownerProfileId: selected.ownerProfileId,
    });
    expect(page.cron.cronForm).toMatchObject({
      name: scenario === "reopen" ? "New revision" : "Late draft",
      ownerProfileId: selected.ownerProfileId,
    });
    expect(page.cron.cronFormEdited).toBe(scenario !== "reopen");
    expect(request.mock.calls.filter(([method]) => method === "cron.update")).toHaveLength(1);
    if (scenario === "accept" || cancel) {
      expect(button()).toBeNull();
    }
    if (scenario === "accept") {
      expect(page.textContent).toContain("Your edits are still here");
    }
  },
);

it.each(["refresh", "selection"])(
  "retries unavailable owner verification on %s",
  async (action) => {
    const first = scheduledJob("weekly", {
      ownerProfileId: "alex",
      pendingOwnerProfileId: "gateway-owner",
      configRevision: "offered",
    });
    const second = { ...first, id: "daily" };
    const status = vi
      .fn()
      .mockRejectedValueOnce(new Error("Unavailable"))
      .mockResolvedValue({
        channel: "tunnel",
        owner: true,
        connection: { kind: "owner" },
      });
    const request = cronRpc({
      "cron.list": () => cronListResponse([first, second]),
      "cron.get": () => first,
      "openclawId.status": status,
    });
    const { gateway, page } = await mountOwner(request, "gateway-owner", 2, ["operator.admin"]);
    page.selectJob(first);
    await page.settle();
    page.refreshView();
    await page.settle();
    const accept = () => page.querySelector('[data-test-id="cron-accept-transfer"]');
    expect(accept()).toBeNull();
    expect(page.textContent).toContain("Reopen this automation to try again");
    expect(request.mock.calls.some(([method]) => method === "cron.update")).toBe(false);
    expect(status).toHaveBeenCalledOnce();
    if (action === "refresh") {
      emitEvent(gateway);
    } else {
      page.selectJob(second);
    }
    await waitForCronPage(() => expect(accept()).not.toBeNull());
    expect(page.textContent).not.toContain("Reopen this automation");
    expect(status).toHaveBeenCalledTimes(2);
  },
);

it.each(["verified", "unavailable"])(
  "discards late %s owner verification after reconnecting as a local administrator",
  async (result) => {
    const job = scheduledJob("weekly", {
      ownerProfileId: "alex",
      pendingOwnerProfileId: "gateway-owner",
      configRevision: "current",
    });
    const pending = Promise.withResolvers<unknown>();
    let first = true;
    const status = vi.fn(() =>
      first
        ? pending.promise
        : { channel: "local_operator", owner: true, connection: { kind: "local" } },
    );
    const request = cronRpc({
      "cron.list": () => cronListResponse([job]),
      "cron.get": () => job,
      "openclawId.status": status,
    });
    const { gateway, page } = await mountOwner(request, "gateway-owner", 1, ["operator.admin"]);
    page.selectJob(job);
    await waitForCronPage(() => expect(status).toHaveBeenCalledOnce());
    first = false;
    gateway.emitSnapshot({ phase: "stopped", hello: null });
    gateway.emitSnapshot({ phase: "connected", hello: operatorHello(["operator.admin"]) });
    if (result === "verified") {
      pending.resolve({ channel: "tunnel", owner: true, connection: { kind: "owner" } });
    } else {
      pending.reject(new Error("Unavailable"));
    }
    await waitForCronPage(() => expect(status).toHaveBeenCalledTimes(2));
    await page.settle();
    expect(page.textContent).toContain("connect as the OpenClaw ID owner");
    expect(page.textContent).not.toContain("Reopen this automation");
    expect(page.querySelector('[data-test-id="cron-accept-transfer"]')).toBeNull();
  },
);

it.each([
  ["every", "agentTurn", true],
  ["every", "agentTurn", false],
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
        : kind === "on-exit"
          ? { schedule: { kind, command: "fixture" } }
          : { schedule: { kind, everyMs: 86_400_000 } }),
      ...(payload === "systemEvent"
        ? {
            sessionTarget: "main" as const,
            payload: { kind: "systemEvent" as const, text: "digest" },
          }
        : {}),
    });
    const saved = {
      ...job,
      displayName: "Renamed",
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
    expect(patch).toHaveProperty("patch.displayName", "Renamed");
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
    expect(patch).not.toHaveProperty("patch.enabled");
    expect(patch).not.toHaveProperty("patch.payload");
    expect(patch).not.toHaveProperty("patch.delivery");
  },
);

it.each(["edited", "unchanged", "systemEvent"])(
  "only sends changed settings with a main-session offer (%s)",
  async (scenario) => {
    const edited = scenario === "edited";
    const job = scheduledJob("weekly", {
      ownerProfileId: "alex",
      sessionTarget: "main",
      configRevision: "initial",
      ...(scenario === "systemEvent"
        ? {
            payload: { kind: "systemEvent" as const, text: "Check the report" },
            delivery: { mode: "none" as const },
            failureAlert: false as const,
          }
        : {}),
    });
    const request = cronRpc({
      "cron.list": () => cronListResponse([job]),
      "cron.get": () => job,
      "cron.update": () => ({ ...job, pendingOwnerProfileId: "gateway-owner" }),
    });
    const { page } = await mountOwner(request, "alex", 1);
    page.selectJob(job, undefined, true);
    await page.settle();
    page.patchForm({
      ownerProfileId: "gateway-owner",
      ...(edited ? { payloadText: "Updated" } : {}),
    });
    page.submitForm();
    await waitForCronPage(() =>
      expect(request.mock.calls.some(([method]) => method === "cron.update")).toBe(true),
    );
    const update = request.mock.calls.find(([method]) => method === "cron.update")?.[1];
    expect(update).toHaveProperty("patch.ownerProfileId", "gateway-owner");
    if (scenario === "systemEvent") {
      expect(update).toEqual({
        id: job.id,
        expectedConfigRevision: "initial",
        patch: {
          ownerProfileId: "gateway-owner",
          description: "",
          failureAlert: false,
        },
      });
    }
    if (edited) {
      expect(update).toHaveProperty("patch.payload.message", "Updated");
    } else {
      expect(update).not.toHaveProperty("patch.delivery");
      expect(update).not.toHaveProperty("patch.payload");
      expect(update).not.toHaveProperty("patch.agentId");
    }
  },
);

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
  const { page } = await mountOwner(request, id, 1, ["operator.admin"]);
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
  usePhoneLayout();
  const job = scheduledJob("command", {
    ownerProfileId: "alex",
    enabled: true,
    payload: { kind: "command", argv: ["fixture"] },
  });
  const paused = { ...job, id: "paused", enabled: false };
  const pending = {
    ...paused,
    id: "pending",
    pendingOwnerAuthorization: { canAuthorize: false },
  };
  const request = cronRpc({ "cron.list": () => cronListResponse([job, paused, pending]) });
  const { gateway, page } = await mountOwner(request, "alex", 3);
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
  expect(await controls(pending)).toEqual({ disabled: true, run: false });
  expect(page.textContent).toContain(
    "The owner needs administrator access to authorize future runs",
  );
  expect(page.querySelector('[data-test-id="cron-authorize-owner-execution"]')).toBeNull();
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
  expect(await controls(pending)).toEqual({ disabled: true, run: false });
  expect(page.textContent).toContain("The owner must authorize future runs using their account");
  expect(page.textContent).not.toContain("The owner needs administrator access");
  expect(page.querySelector('[data-test-id="cron-authorize-owner-execution"]')).toBeNull();
});
