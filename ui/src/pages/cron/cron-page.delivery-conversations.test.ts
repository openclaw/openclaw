import type { ConversationListItem } from "@openclaw/gateway-protocol";
import { afterEach, expect, it, vi } from "vitest";
import { createDeferred } from "../../../../test/helpers/promise.js";
import { createRequireRecord } from "../../../../test/helpers/record.js";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import type { CronJob } from "../../api/types.ts";
import { showConfirmDialog } from "../../components/confirm-dialog.ts";
import { getCronFeedback } from "../../lib/cron/index.ts";
import { click, expectCalls, inputValue, waitForElement } from "./cron-assertions.test-support.ts";
import { cronListResponse, operatorHello, waitForCronPage } from "./cron-page.test-support.tsx";
import { cronRpc, mountCronPage } from "./cron-rpc.test-support.ts";
import { createCronViewJob } from "./view.test-support.ts";
import "./cron-page.tsx";

vi.mock("../../components/confirm-dialog.ts", () => ({ showConfirmDialog: vi.fn() }));

function conversationTarget(
  target: string,
  overrides: Partial<ConversationListItem> = {},
): ConversationListItem {
  return {
    conversationRef: `conv_${target}`,
    channel: "telegram",
    accountId: "default",
    kind: "group",
    target,
    firstSeenAt: 0,
    lastSeenAt: 0,
    ...overrides,
  };
}

type DirectoryResult = { conversations: ConversationListItem[] };
const pendingDirectory = () => createDeferred<DirectoryResult>();
function directoryReads() {
  const stale = pendingDirectory();
  const fresh = pendingDirectory();
  const load = vi.fn((_params?: unknown) => fresh.promise).mockReturnValueOnce(stale.promise);
  return { stale, fresh, load };
}
const directoryResult = (...conversations: ConversationListItem[]) => ({ conversations });
const announce = { deliveryMode: "announce", deliveryChannel: "telegram" } as const;
const savedForm = {
  ...announce,
  name: "Saved task",
  payloadText: "Send the digest",
  deliveryTo: "-100saved",
};
function directoryRequest(load: (params?: unknown) => DirectoryResult | Promise<DirectoryResult>) {
  return cronRpc({ "conversations.list": load });
}

function waitForTargets(page: Awaited<ReturnType<typeof mountPage>>["page"], expected: string[]) {
  return waitForCronPage(() =>
    expect(page.deliveryDirectory.conversations.map((entry) => entry.target)).toEqual(expected),
  );
}

async function mountPage(
  request: (method: string, params?: unknown) => Promise<unknown>,
  options: { render?: boolean } = {},
) {
  const mounted = mountCronPage(request, { render: false, scopeId: "writer", ...options });
  await waitForCronPage(() => expect(mounted.page.cron.connected).toBe(true));
  return mounted;
}

function digestJob(id = "daily-digest", overrides: Partial<CronJob> = {}) {
  return createCronViewJob(id, {
    configRevision: "rev-1",
    sessionTarget: "isolated",
    payload: { kind: "agentTurn", message: "Send the digest" },
    ...overrides,
  });
}

afterEach(() => {
  document.body.replaceChildren();
  vi.restoreAllMocks();
});

it("keeps primary account directory targets out of failure-alert suggestions", async () => {
  const savedJob = createCronViewJob("saved-route", {
    delivery: { mode: "announce", channel: "telegram", to: "-100saved" },
  });
  const request = cronRpc({
    "cron.list": () => cronListResponse([savedJob]),
    "conversations.list": () =>
      directoryResult(
        conversationTarget("-100work", { accountId: "work" }),
        conversationTarget("-100personal", { accountId: "personal" }),
      ),
  });
  const { page } = await mountPage(request, { render: true });
  await waitForCronPage(() => expect(page.cron.cronJobs).toHaveLength(1));
  page.selectJob(
    digestJob("editing-route", {
      delivery: { mode: "announce", channel: "telegram", accountId: "work" },
      failureAlert: { channel: "telegram", accountId: "personal", to: "-100personal" },
    }),
  );
  (await waitForElement(page, '[data-test-id="cron-edit"]')).click();
  const optionsFor = (selector: string) => {
    const input = page.querySelector<HTMLInputElement>(selector);
    expect(input).not.toBeNull();
    return Array.from(input?.list?.options ?? [], (option) => option.value);
  };
  await waitForCronPage(() => expect(optionsFor("#cron-delivery-to")).toContain("-100work"));
  expect(request).toHaveBeenCalledWith("conversations.list", {
    agentId: "writer",
    channel: "telegram",
    limit: 100,
  });
  expect(optionsFor("#cron-failure-alert-to")).toEqual(["-100saved"]);
  expect(inputValue(page, "#cron-failure-alert-to")).toBe("-100personal");
});

it("keeps account and topic routing operator-authored without rediscovering cached targets", async () => {
  const request = directoryRequest(() =>
    directoryResult(
      conversationTarget("-100personal", { accountId: "personal" }),
      conversationTarget("-100work", { accountId: "work", threadId: "42" }),
    ),
  );
  const { page } = await mountPage(request);
  page.patchForm(announce);
  await waitForCronPage(() => expect(page.deliveryDirectory.conversations).toHaveLength(2));
  page.patchForm({ deliveryAccountId: "work" });
  await page.settle();
  expectCalls(request, ["conversations.list"], 1);
  expect(page.deliveryDirectory.conversations).toHaveLength(2);
  expect(page.cron.cronForm.deliveryAccountId).toBe("work");
  page.patchForm({ deliveryTo: "-100work" });
  const workRoute = { deliveryAccountId: "work", deliveryThreadId: undefined };
  expect(page.cron.cronForm).toMatchObject(workRoute);
  page.patchForm({ deliveryThreadId: "42" });
  page.patchForm({ deliveryTo: "-100new" });
  expect(page.cron.cronForm).toMatchObject(workRoute);
});

it.each([
  [undefined, undefined],
  ["tg-reports", "tg-alerts"],
  ["reports", undefined],
  [undefined, "reports"],
  ["", ""],
] as const)(
  "saves explicit accounts after a channel change (report: %s, alert: %s)",
  async (report, alert) => {
    const job = digestJob("account-intent", {
      delivery: {
        mode: "announce",
        channel: "slack",
        to: "C123",
        accountId: "reports",
        failureDestination: { accountId: "slack-backup" },
      },
      failureAlert: { after: 1, cooldownMs: 0, accountId: "reports" },
    });
    const request = cronRpc({
      "cron.list": () => cronListResponse([job]),
      "cron.update": () => job,
      "conversations.list": () => directoryResult(),
    });
    const { page } = await mountPage(request);
    page.selectJob(job);
    page.patchForm({ deliveryChannel: "telegram", deliveryTo: "42" });
    if (report !== undefined) {
      page.patchForm({ deliveryAccountId: report });
    }
    if (alert !== undefined) {
      page.patchForm({ failureAlertAccountId: alert });
    }
    page.submitForm();
    await waitForCronPage(() =>
      expect(request).toHaveBeenCalledWith("cron.update", expect.anything()),
    );
    const requireRecord = createRequireRecord("record", "expected-routing-record");
    const savedPatch = () => {
      const params = request.mock.calls.findLast(([method]) => method === "cron.update")?.[1];
      // oxlint-disable-next-line unicorn/prefer-structured-clone -- verify omitted fields on the wire
      const wire = requireRecord(JSON.parse(JSON.stringify(params)), "cron.update request");
      return requireRecord(wire.patch, "cron.update patch");
    };
    const patch = savedPatch();
    expect(patch.delivery).toMatchObject({
      mode: "announce",
      channel: "telegram",
      to: "42",
      ...(report !== undefined ? { accountId: report || null } : {}),
    });
    if (report === undefined) {
      expect(patch.delivery).not.toHaveProperty("accountId");
    }
    expect(patch.delivery).not.toHaveProperty("failureDestination");
    expect(patch.failureAlert).toEqual({
      after: 1,
      cooldownMs: 0,
      ...(alert !== undefined ? { accountId: alert || null } : {}),
    });
    await waitForCronPage(() => expect(page.cron.cronMutations.size).toBe(0));
    if (report === "reports") {
      page.patchForm({ description: "Next edit" });
      page.submitForm();
      await waitForCronPage(() => expectCalls(request, ["cron.update"], 2));
      expect(savedPatch().delivery).not.toHaveProperty("accountId");
      expect(savedPatch().failureAlert).not.toHaveProperty("accountId");
      await waitForCronPage(() => expect(page.cron.cronMutations.size).toBe(0));
    }
    page.remove();
  },
);

it("restores saved recipient suggestions when canceling an edit with a directory read pending", async () => {
  const pending = pendingDirectory();
  const request = directoryRequest((params) =>
    (params as { agentId: string }).agentId === "temporary"
      ? pending.promise
      : directoryResult(conversationTarget("-100saved")),
  );
  const { page } = await mountPage(request, { render: true });
  page.selectJob(
    digestJob("saved-route", {
      agentId: "writer",
      delivery: { mode: "announce", channel: "telegram", to: "-100saved" },
    }),
  );
  (await waitForElement(page, '[data-test-id="cron-edit"]')).click();
  await waitForTargets(page, ["-100saved"]);

  page.patchForm({ agentId: "temporary" });
  expect(request).toHaveBeenCalledWith("conversations.list", {
    agentId: "temporary",
    channel: "telegram",
    limit: 100,
  });
  (await waitForElement(page, '[data-test-id="cron-cancel"]')).click();
  pending.resolve(directoryResult(conversationTarget("-100discarded")));

  (await waitForElement(page, '[data-test-id="cron-edit"]')).click();
  await waitForTargets(page, ["-100saved"]);
  expect(inputValue(page, "#cron-delivery-to")).toBe("-100saved");
});

it("drops an in-flight directory response after administrator access is lost", async () => {
  const pending = pendingDirectory();
  const request = directoryRequest(() => pending.promise);
  const { gateway, page } = await mountPage(request);
  page.patchForm(announce);
  gateway.emitSnapshot({ hello: operatorHello(["operator.read"]) });
  pending.resolve(directoryResult(conversationTarget("-100private", { accountId: "private" })));
  await Promise.resolve();
  expect(page.deliveryDirectory.conversations).toEqual([]);
});

it.each([
  { exit: "close", published: false },
  { exit: "save", published: false },
  { exit: "delete", published: false },
  { exit: "delete", published: true },
] as const)(
  "retires directory failures on $exit (published=$published)",
  async ({ exit, published }) => {
    const pending = pendingDirectory();
    const request = directoryRequest(() => pending.promise);
    const { page } = await mountPage(request, { render: published });
    const job = digestJob();
    if (exit === "delete") {
      page.selectJob(job);
    }
    if (exit === "save") {
      page.cron.cronCreateOpen = true;
    }
    page.patchForm(savedForm);
    await waitForCronPage(() => expectCalls(request, ["conversations.list"], 1));
    if (published) {
      pending.reject(new Error("temporary directory failure"));
      await waitForCronPage(() => expect(page.deliveryDirectory.error).toContain("temporary"));
    }
    if (exit === "close") {
      page.closePanel();
    } else if (exit === "save") {
      page.submitForm();
      await waitForCronPage(() =>
        expect(request).toHaveBeenCalledWith("cron.add", expect.anything()),
      );
      await waitForCronPage(() => expect(page.cron.cronCreateOpen).toBe(false));
    } else {
      vi.mocked(showConfirmDialog).mockResolvedValue(true);
      await page.removeJob(job);
      await waitForCronPage(() => {
        expect(page.cron.cronEditingJob).toBeNull();
        expect(page.cron.cronRunsScope).toBe("all");
      });
      expect(request).toHaveBeenCalledWith("cron.remove", { id: "daily-digest" });
    }
    if (!published) {
      pending.reject(new Error("late directory failure"));
    }
    await Promise.resolve();
    await Promise.resolve();
    expect(page.deliveryDirectory).toMatchObject({ conversations: [], error: null });
    if (published) {
      await waitForCronPage(() =>
        expect(page.querySelector(".cron-overview-empty")).not.toBeNull(),
      );
    }
  },
);

it("prioritizes scheduler errors and clears the directory error after retry", async () => {
  let calls = 0;
  const request = directoryRequest(() => {
    calls += 1;
    if (calls === 1) {
      throw new Error("temporary directory failure");
    }
    return directoryResult(conversationTarget("-100recovered", { accountId: "work" }));
  });
  const { page } = await mountPage(request, { render: true });
  page.patchForm(announce);
  await waitForCronPage(() => expect(page.deliveryDirectory.error).toContain("temporary"));

  page.cron.cronError = "scheduler save failed";
  page.refreshView();
  await page.settle();
  expect(page.textContent).toContain("scheduler save failed");
  expect(page.textContent).not.toContain("temporary directory failure");
  page.cron.cronError = null;

  page.patchForm({ deliveryChannel: "discord" });
  page.patchForm({ deliveryChannel: "telegram" });
  await waitForCronPage(() => expect(page.deliveryDirectory.conversations).toHaveLength(1));

  expect(page.deliveryDirectory.error).toBeNull();
});

it("keeps recipient discovery when the deletion is rejected", async () => {
  const pending = pendingDirectory();
  const request = cronRpc({
    "conversations.list": () => pending.promise,
    "cron.remove": () => {
      throw new Error("cron.remove rejected");
    },
  });
  vi.mocked(showConfirmDialog).mockResolvedValue(true);
  const { page } = await mountPage(request);
  const job = digestJob();
  page.selectJob(job);
  page.patchForm(announce);
  await waitForCronPage(() => expectCalls(request, ["conversations.list"], 1));

  await page.removeJob(job);
  await waitForCronPage(() =>
    expect(getCronFeedback(page.cron, "cronError")).toContain("cron.remove rejected"),
  );
  expect(page.cron.cronEditingJob?.id).toBe("daily-digest");

  pending.resolve(directoryResult(conversationTarget("@ops-room")));
  await waitForTargets(page, ["@ops-room"]);
  expect(page.deliveryDirectory.error).toBeNull();
});

it.each([
  ["a reconnect", "reconnect"],
  ["an agent scope change", "scope"],
] as const)(
  "leaves the replacement page's directory alone when a save outlives %s",
  async (_label, rotation) => {
    const save = createDeferred<{ id: string }>();
    const { stale, fresh, load } = directoryReads();
    const request = cronRpc({ "cron.add": () => save.promise, "conversations.list": load });
    const { page, gateway, context } = await mountPage(request);
    page.cron.cronCreateOpen = true;
    page.patchForm(savedForm);
    await waitForCronPage(() => expect(load).toHaveBeenCalledTimes(1));
    stale.resolve(directoryResult(conversationTarget("-100stale")));
    await waitForTargets(page, ["-100stale"]);

    page.submitForm();
    await waitForCronPage(() =>
      expect(request).toHaveBeenCalledWith("cron.add", expect.anything()),
    );

    const retiredState = page.cron;
    if (rotation === "reconnect") {
      gateway.emitSnapshot({ phase: "stopped" });
      gateway.emitSnapshot({
        phase: "connected",
        client: { request } as unknown as GatewayBrowserClient,
      });
    } else {
      context.agentSelection.setScope("reader");
    }
    await waitForCronPage(() => expect(page.cron).not.toBe(retiredState));
    page.cron.cronCreateOpen = true;
    page.patchForm(announce);
    await waitForCronPage(() => expect(load).toHaveBeenCalledTimes(2));

    save.resolve({ id: "saved-1" });
    if (rotation === "scope") {
      await waitForCronPage(() => expect(retiredState.cronCreateOpen).toBe(false));
    }
    fresh.resolve(directoryResult(conversationTarget("-100fresh")));
    await waitForTargets(page, ["-100fresh"]);
    expect(load).toHaveBeenCalledTimes(2);
    expect(page.deliveryDirectory.error).toBeNull();
    expect(retiredState.cronCreateOpen).toBe(rotation === "reconnect");
  },
);

it("preserves a replacement editor's directory when an earlier deletion lands", async () => {
  const removal = createDeferred<Record<string, never>>();
  const { stale, fresh, load } = directoryReads();
  const request = cronRpc({
    "conversations.list": load,
    "cron.remove": () => removal.promise,
  });
  vi.mocked(showConfirmDialog).mockResolvedValue(true);
  const { page } = await mountPage(request);
  const doomed = digestJob();
  const replacement = digestJob("weekly-digest", { configRevision: "rev-2" });

  page.selectJob(doomed);
  page.patchForm(announce);
  await waitForCronPage(() => expect(load).toHaveBeenCalledTimes(1));
  stale.resolve(directoryResult(conversationTarget("-100doomed")));

  const removed = page.removeJob(doomed);
  await waitForCronPage(() =>
    expect(request).toHaveBeenCalledWith("cron.remove", { id: "daily-digest" }),
  );

  page.selectJob(replacement);
  page.patchForm(announce);
  await waitForCronPage(() => expect(load).toHaveBeenCalledTimes(2));

  removal.resolve({});
  await removed;

  expect(page.cron.cronEditingJob?.id).toBe("weekly-digest");
  fresh.resolve(directoryResult(conversationTarget("-100replacement")));
  await waitForTargets(page, ["-100replacement"]);
  expect(page.deliveryDirectory.error).toBeNull();
});

it.each(["save", "toggle"] as const)(
  "retires the pending directory when %s conflict recovery changes the channel",
  async (operation) => {
    const { page, stale, fresh, load } = await startConflictRecovery(operation);
    await waitForCronPage(() => expect(page.cron.cronForm.deliveryChannel).toBe("discord"));
    await waitForCronPage(() =>
      expect(load.mock.calls).toEqual([
        [expect.objectContaining({ channel: "telegram" })],
        [expect.objectContaining({ channel: "discord" })],
      ]),
    );
    expect(page.cron.cronForm.deliveryAccountId).toBe("default");
    stale.resolve(directoryResult(conversationTarget("-100stale")));
    await Promise.resolve();
    expect(page.deliveryDirectory).toMatchObject({ error: null, conversations: [] });
    fresh.resolve(directoryResult(conversationTarget("-100recovered")));
    await waitForTargets(page, ["-100recovered"]);
  },
);
async function startConflictRecovery(operation: "save" | "toggle" = "save") {
  const { stale, fresh, load } = directoryReads();
  const editedJob = digestJob("digest", {
    delivery: { mode: "announce", channel: "telegram", to: "-100original", accountId: "default" },
  });
  const authoritativeJob = digestJob("digest", {
    configRevision: "rev-2",
    delivery: {
      ...editedJob.delivery,
      mode: "announce",
      channel: "discord",
      to: "-100authoritative",
    },
  });

  const request = cronRpc({
    "conversations.list": load,
    "cron.update": () => {
      throw Object.assign(new Error("cron job definition changed"), {
        details: { code: "CRON_JOB_CHANGED" },
      });
    },
    "cron.get": () => authoritativeJob,
  });
  const { page } = await mountPage(request, { render: operation === "toggle" });
  page.selectJob(editedJob);
  await waitForCronPage(() =>
    expect(load.mock.calls).toEqual([[expect.objectContaining({ channel: "telegram" })]]),
  );

  if (operation === "save") {
    page.submitForm();
  } else {
    click(page, '[data-test-id="cron-toggle-enabled"] input');
  }
  await waitForCronPage(() => expect(request).toHaveBeenCalledWith("cron.get", { id: "digest" }));
  return { page, stale, fresh, load };
}
