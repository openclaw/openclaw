import { expect, it, onTestFinished, vi } from "vitest";
import { GatewayRequestError } from "../../api/gateway-connect-errors.ts";
import type { GatewaySessionRow } from "../../api/types.ts";
import { createTestGatewayClient } from "../../test-helpers/gateway-client.ts";
import { createGitHubPublicationOwner } from "./github-publication-owner.ts";
import { sessionRequest } from "./hydration-family.test-support.ts";
import {
  createGatewayHarness,
  createTestSessionCapability,
  sessionsResult,
} from "./session-capability.test-support.ts";

const shared = { source: "system-configured" as const, accountId: 1, login: "system-bot" };
const account = { accountId: 2, login: "alice-tools" };
const generation = "bdca439a-e787-4f9f-b5f3-a878c662cc76";
const options = {
  shared,
  personal: {
    state: "connected",
    generation,
    account,
    accessExpiresAtMs: null,
    refreshState: "available",
    pending: null,
  },
  pendingPersonal: null,
  latestShared: null,
};
const failed = {
  requestId: "request-1",
  publisher: shared,
  status: "failed" as const,
  code: "push_rejected" as const,
  message: "GitHub publication failed.",
  nextAction: "Allow pushes to openclaw/demo, then retry publication.",
};
const published = {
  requestId: "request-2",
  publisher: shared,
  status: "published" as const,
  url: "https://github.com/openclaw/openclaw/pull/42",
  repository: "openclaw/openclaw",
  branch: "openclaw/demo",
  headCommit: "a".repeat(40),
};
const row: GatewaySessionRow = {
  key: "agent:main:publication",
  kind: "direct",
  sessionId: "publication",
  updatedAt: 1,
};
const publicationEvent = {
  type: "event" as const,
  event: "sessions.changed",
  payload: { agentId: "main", reason: "github-publication", session: row },
};

function setup(replies: Record<string, (params?: unknown) => unknown>) {
  const request = sessionRequest({
    "sessions.list": () => sessionsResult([], 2),
    "sessions.subscribe": () => ({ subscribed: true }),
    ...replies,
  });
  const harness = createGatewayHarness(createTestGatewayClient(request));
  const sessions = createTestSessionCapability(harness.gateway);
  const binding = sessions.githubPublication.attach(row, createGitHubPublicationOwner)!;
  onTestFinished(() => binding.detach());
  binding.sync({ canPublishShared: true, canPublishPersonal: true, personalReady: true });
  const settled = async () => {
    await vi.waitFor(() => expect(binding.view()?.busy).toBeNull());
    return binding.view()!;
  };
  const calls = (method: string) =>
    request.mock.calls.filter(([name]) => name === `sessions.github.${method}`);
  return { binding, harness, sessions, settled, calls };
}

const sentPublishes = (calls: ReturnType<typeof setup>["calls"]) =>
  calls("publish").map(
    ([, params]) => params as { idempotencyKey: string; selection: { source: string } },
  );

it("renders the Gateway's latest receipt and retries a failure as a new request", async () => {
  const publishes: unknown[] = [];
  const { settled, calls } = setup({
    "sessions.github.options": () => ({
      ...options,
      latestShared: { result: failed, confirmation: null },
    }),
    "sessions.github.publish": (params) => {
      publishes.push(params);
      return published;
    },
  });
  const view = await settled();
  expect(view.result).toEqual(failed);
  expect(view.source).toBe("shared");

  view.publish();
  const after = await settled();
  expect(after.result).toEqual(published);
  expect(calls("publish")).toHaveLength(1);
  expect(publishes[0]).toMatchObject({
    sessionKey: row.key,
    selection: { source: "shared", expected: shared },
  });
  expect(typeof (publishes[0] as { idempotencyKey: unknown }).idempotencyKey).toBe("string");
});

it("shows a lost publish as a one-line error that Retry resends with the same key and account", async () => {
  let attempt = 0;
  const { binding, settled, calls } = setup({
    "sessions.github.options": () => options,
    "sessions.github.publish": () => {
      attempt += 1;
      if (attempt === 1) {
        throw new Error("Push rejected by GitHub");
      }
      return published;
    },
  });
  (await settled()).publish();
  const rejected = await settled();
  expect(rejected.error).toContain("Push rejected by GitHub");
  expect(rejected.result).toBeNull();

  // The uncertain attempt keeps its account; choosing another one is ignored.
  rejected.select("personal");
  expect(binding.view()?.source).toBe("shared");
  binding.view()!.retry();
  const retried = await settled();
  expect(retried.error).toBeNull();
  expect(retried.result).toEqual(published);
  const sent = calls("publish").map(
    ([, params]) => params as { idempotencyKey: string; selection: unknown },
  );
  const keys = sent.map((params) => params.idempotencyKey);
  expect(keys).toHaveLength(2);
  expect(keys[1]).toBe(keys[0]);
  expect(sent[1]?.selection).toEqual(sent[0]?.selection);
});

it("looks up a lost shared publish by its key and releases the key once found", async () => {
  const { settled, harness, calls } = setup({
    "sessions.github.options": (params) =>
      (params as { idempotencyKey?: string }).idempotencyKey
        ? { ...options, latestShared: { result: failed, confirmation: null } }
        : options,
    "sessions.github.publish": () => {
      throw new Error("connection lost");
    },
  });
  (await settled()).publish();
  await vi.waitFor(async () => expect((await settled()).error).toContain("connection lost"));
  const sent = calls("publish").at(0)?.[1] as { idempotencyKey: string } | undefined;
  const key = sent?.idempotencyKey;
  expect(key).toBeTypeOf("string");
  harness.emitEvent(publicationEvent);
  await vi.waitFor(() => expect(calls("options")).toHaveLength(2));
  expect(calls("options")[1]?.[1]).toMatchObject({ idempotencyKey: key });
  expect((await settled()).result).toEqual(failed);
  harness.emitEvent(publicationEvent);
  await vi.waitFor(() => expect(calls("options")).toHaveLength(3));
  expect(calls("options")[2]?.[1]).not.toHaveProperty("idempotencyKey");
});

it("keeps a lost publish's key after the last pane closes and resends it on return", async () => {
  let attempt = 0;
  const { binding, sessions, settled, calls } = setup({
    "sessions.github.options": () => options,
    "sessions.github.publish": () => {
      attempt += 1;
      if (attempt === 1) {
        throw new Error("connection lost");
      }
      return published;
    },
  });
  (await settled()).publish();
  await vi.waitFor(async () => expect((await settled()).error).toContain("connection lost"));
  const [lost] = sentPublishes(calls);
  binding.detach();

  const returned = sessions.githubPublication.attach(row, createGitHubPublicationOwner)!;
  onTestFinished(() => returned.detach());
  returned.sync({ canPublishShared: true, canPublishPersonal: true, personalReady: true });
  await vi.waitFor(() => expect(returned.view()?.busy).toBeNull());
  expect(calls("options").at(-1)?.[1]).toMatchObject({ idempotencyKey: lost?.idempotencyKey });
  returned.view()!.publish();
  await vi.waitFor(() => expect(returned.view()?.result).toEqual(published));
  const [, resent] = sentPublishes(calls);
  expect(resent).toEqual(lost);
});

it("drops a definitively rejected account and publishes the next choice with a new key", async () => {
  let attempt = 0;
  const { binding, settled, calls } = setup({
    "sessions.github.options": () => options,
    "sessions.github.publish": (params) => {
      attempt += 1;
      if (attempt === 1) {
        throw new GatewayRequestError({
          code: "UNAVAILABLE",
          message: "My GitHub changed. Choose an account again.",
          details: {
            code: "GITHUB_PUBLICATION_SELECTION_REJECTED",
            idempotencyKey: (params as { idempotencyKey: string }).idempotencyKey,
          },
        });
      }
      return published;
    },
  });
  (await settled()).select("personal");
  binding.view()!.publish();
  const rejected = await settled();
  expect(rejected.error).toContain("My GitHub changed");
  rejected.select("shared");
  expect(binding.view()?.source).toBe("shared");

  // Retry reads the current accounts; it never replays the rejected one.
  binding.view()!.retry();
  expect((await settled()).error).toBeNull();
  expect(calls("options").at(-1)?.[1]).not.toHaveProperty("idempotencyKey");
  binding.view()!.publish();
  expect((await settled()).result).toEqual(published);
  const [first, second] = sentPublishes(calls);
  expect(first?.selection.source).toBe("personal");
  expect(second?.selection.source).toBe("shared");
  expect(second?.idempotencyKey).not.toBe(first?.idempotencyKey);
});

it("retries a failed status read as a read, never as a publish", async () => {
  let reads = 0;
  const { settled, harness, calls } = setup({
    "sessions.github.options": () => {
      reads += 1;
      if (reads === 2) {
        throw new Error("Gateway unavailable");
      }
      return options;
    },
    "sessions.github.publish": () => published,
  });
  await settled();
  harness.emitEvent(publicationEvent);
  const failedRead = await vi.waitFor(async () => {
    const view = await settled();
    expect(view.error).toContain("Gateway unavailable");
    return view;
  });
  failedRead.retry();
  expect((await settled()).error).toBeNull();
  expect(calls("options")).toHaveLength(3);
  expect(calls("publish")).toHaveLength(0);
});

it("reads again after a completion that arrives during an earlier status read", async () => {
  const publishing = {
    requestId: published.requestId,
    publisher: shared,
    status: "publishing" as const,
    message: "Pushing.",
  };
  let release!: (value: unknown) => void;
  const { settled, harness, calls } = setup({
    "sessions.github.options": () =>
      new Promise((resolve) => {
        release = resolve;
      }),
    "sessions.github.status": () => ({ result: published, confirmation: null }),
  });
  await vi.waitFor(() => expect(calls("options")).toHaveLength(1));
  // The publishing and completion notices both land while the first read is in flight.
  harness.emitEvent(publicationEvent);
  harness.emitEvent(publicationEvent);
  release({ ...options, latestShared: { result: publishing, confirmation: null } });
  await vi.waitFor(() => expect(calls("status")).toHaveLength(1));
  expect((await settled()).result).toEqual(published);
});

it("offers My GitHub when the failed receipt's shared publisher is gone", async () => {
  const { settled, calls } = setup({
    "sessions.github.options": () => ({
      ...options,
      shared: null,
      latestShared: { result: failed, confirmation: null },
    }),
    "sessions.github.publish": () => published,
  });
  const view = await settled();
  expect(view.result).toEqual(failed);
  expect(view.source).toBe("personal");
  view.publish();
  await settled();
  expect(calls("publish")[0]?.[1]).toMatchObject({
    selection: { source: "personal", generation, account },
  });
});

it("publishes with My GitHub and confirms the original request", async () => {
  const pending = {
    requestId: "request-3",
    publisher: { source: "personal" as const, ...account },
    status: "needs_confirmation" as const,
    message: "Review the original publication.",
  };
  const confirmation = {
    account,
    generation,
    requestDigest: "a".repeat(64),
    pushRepository: "alice/demo",
    repository: "team/demo",
    branch: "feature/one",
    baseBranch: "main",
    sourceHeadCommit: "1".repeat(40),
    workspaceTree: "3".repeat(40),
  };
  const { binding, settled, calls } = setup({
    "sessions.github.options": () => options,
    "sessions.github.publish": () => pending,
    "sessions.github.status": () => ({ result: pending, confirmation }),
    "sessions.github.confirm": () => ({ ...published, publisher: pending.publisher }),
  });
  const view = await settled();
  view.select("personal");
  expect(binding.view()?.source).toBe("personal");
  binding.view()!.publish();
  const review = await settled();
  expect(calls("publish")[0]?.[1]).toMatchObject({
    selection: { source: "personal", generation, account },
  });
  expect(review.confirmation).toEqual(confirmation);

  review.confirm();
  const done = await settled();
  expect(calls("confirm")[0]?.[1]).toMatchObject({
    requestId: pending.requestId,
    requestDigest: confirmation.requestDigest,
  });
  expect(done.result?.status).toBe("published");
});

it("rereads the Gateway when a publication event names the session", async () => {
  let latest: unknown = null;
  const { settled, harness, calls } = setup({
    "sessions.github.options": () => ({ ...options, latestShared: latest }),
  });
  expect((await settled()).result).toBeNull();
  latest = { result: published, confirmation: null };
  harness.emitEvent(publicationEvent);
  await vi.waitFor(() => expect(calls("options")).toHaveLength(2));
  expect((await settled()).result).toEqual(published);
});

const selectionRejected = (params: unknown) =>
  new GatewayRequestError({
    code: "UNAVAILABLE",
    message: "My GitHub changed. Choose an account again.",
    details: {
      code: "GITHUB_PUBLICATION_SELECTION_REJECTED",
      idempotencyKey: (params as { idempotencyKey: string }).idempotencyKey,
    },
  });

it("keeps the original key after a rejected resend finds no receipt, and Retry replays it", async () => {
  let attempt = 0;
  const { binding, settled, calls } = setup({
    "sessions.github.options": () => options,
    "sessions.github.publish": (params) => {
      attempt += 1;
      if (attempt === 1) {
        throw new Error("connection lost");
      }
      if (attempt === 2) {
        throw selectionRejected(params);
      }
      return published;
    },
  });
  (await settled()).publish();
  await vi.waitFor(async () => expect((await settled()).error).toContain("connection lost"));
  binding.view()!.retry();
  expect((await settled()).error).toContain("My GitHub changed");
  // The first send may still land, so an empty keyed read keeps it and its account.
  binding.view()!.refresh();
  const empty = await settled();
  const [lost] = sentPublishes(calls);
  expect(calls("options").at(-1)?.[1]).toMatchObject({ idempotencyKey: lost?.idempotencyKey });
  expect(empty.unconfirmed).toBe(true);
  empty.retry();
  const done = await settled();
  expect(done.result).toEqual(published);
  expect(done.unconfirmed).toBe(false);
  expect(new Set(sentPublishes(calls).map((sent) => sent.idempotencyKey)).size).toBe(1);
  expect(sentPublishes(calls).at(-1)).toEqual(lost);
});

it("keeps a newer publish's key when a retired pane's publish settles late", async () => {
  const replies: Array<{ resolve: (value: unknown) => void; reject: (error: unknown) => void }> =
    [];
  const { binding, sessions, settled, calls } = setup({
    "sessions.github.options": () => options,
    "sessions.github.publish": () =>
      new Promise((resolve, reject) => {
        replies.push({ resolve, reject });
      }),
  });
  (await settled()).publish();
  await vi.waitFor(() => expect(replies).toHaveLength(1));
  binding.detach();

  const moved = { ...row, sessionId: "publication-moved" };
  const attach = () => {
    const next = sessions.githubPublication.attach(moved, createGitHubPublicationOwner)!;
    onTestFinished(() => next.detach());
    next.sync({ canPublishShared: true, canPublishPersonal: true, personalReady: true });
    return next;
  };
  const newer = attach();
  await vi.waitFor(() => expect(newer.view()?.busy).toBeNull());
  newer.view()!.publish();
  await vi.waitFor(() => expect(replies).toHaveLength(2));
  replies[0]!.resolve(published);
  replies[1]!.reject(new Error("connection lost"));
  await vi.waitFor(() => expect(newer.view()?.error).toContain("connection lost"));
  newer.detach();

  const [, kept] = sentPublishes(calls);
  const returned = attach();
  await vi.waitFor(() => expect(returned.view()?.busy).toBeNull());
  expect(calls("options").at(-1)?.[1]).toMatchObject({ idempotencyKey: kept?.idempotencyKey });
});

it("never settles a held My GitHub publish with another request's pending receipt", async () => {
  const other = {
    requestId: "request-other",
    publisher: { source: "personal" as const, ...account },
    status: "requested" as const,
  };
  const own = { ...other, requestId: "request-own" };
  let attempt = 0;
  let competing = false;
  const { binding, settled, calls } = setup({
    "sessions.github.options": () => ({
      ...options,
      pendingPersonal: competing ? { result: other, confirmation: null } : null,
    }),
    "sessions.github.publish": () => {
      attempt += 1;
      if (attempt === 1) {
        throw new Error("connection lost");
      }
      return own;
    },
  });
  (await settled()).select("personal");
  binding.view()!.publish();
  await vi.waitFor(async () => expect((await settled()).error).toContain("connection lost"));
  // Another client's My GitHub request for this session is now pending.
  competing = true;
  binding.view()!.refresh();
  const reread = await settled();
  expect(reread.result).toBeNull();
  expect(reread.unconfirmed).toBe(true);
  reread.publish();
  const settledOwn = await settled();
  expect(settledOwn.result).toEqual(own);
  expect(settledOwn.unconfirmed).toBe(false);
  const [lost, resent] = sentPublishes(calls);
  expect(resent).toEqual(lost);
});

it("keeps a My GitHub outcome that settles after the last pane closes until it is hidden", async () => {
  const failedPersonal = { ...failed, publisher: { source: "personal" as const, ...account } };
  let reply: ((value: unknown) => void) | undefined;
  const { binding, sessions, settled } = setup({
    "sessions.github.options": () => options,
    "sessions.github.publish": () =>
      new Promise((resolve) => {
        reply = resolve;
      }),
  });
  (await settled()).select("personal");
  binding.view()!.publish();
  await vi.waitFor(() => expect(reply).toBeTypeOf("function"));
  binding.detach();
  reply!(failedPersonal);

  const attach = () => {
    const next = sessions.githubPublication.attach(row, createGitHubPublicationOwner)!;
    onTestFinished(() => next.detach());
    next.sync({ canPublishShared: true, canPublishPersonal: true, personalReady: true });
    return next;
  };
  const returned = attach();
  await vi.waitFor(() => expect(returned.view()?.result).toEqual(failedPersonal));
  expect(returned.view()?.unconfirmed).toBe(false);
  returned.view()!.dismiss();
  returned.detach();
  const again = attach();
  await vi.waitFor(() => expect(again.view()?.busy).toBeNull());
  expect(again.view()?.result).toBeNull();
});

it("keeps a newer My GitHub outcome ahead of the session's older shared receipt", async () => {
  const personal = {
    ...published,
    requestId: "request-5",
    publisher: { source: "personal" as const, ...account },
  };
  const { binding, sessions, settled, calls } = setup({
    "sessions.github.options": () => ({
      ...options,
      latestShared: { result: failed, confirmation: null },
    }),
    "sessions.github.publish": () => personal,
  });
  expect((await settled()).result).toEqual(failed);
  binding.view()!.select("personal");
  binding.view()!.publish();
  expect((await settled()).result).toEqual(personal);
  binding.detach();

  const reopen = async (reads: number) => {
    const returned = sessions.githubPublication.attach(row, createGitHubPublicationOwner)!;
    onTestFinished(() => returned.detach());
    returned.sync({ canPublishShared: true, canPublishPersonal: true, personalReady: true });
    await vi.waitFor(() => expect(calls("options")).toHaveLength(reads));
    await vi.waitFor(() => expect(returned.view()?.busy).toBeNull());
    expect(returned.view()?.result).toEqual(personal);
    return returned;
  };
  // Redisplaying the retained outcome keeps the shared receipt it superseded, so a second
  // reopen still ranks it ahead of that older receipt.
  (await reopen(2)).detach();
  await reopen(3);
});

it("leaves a pending My GitHub receipt to the Gateway after the last pane closes", async () => {
  const requested = {
    requestId: "request-6",
    publisher: { source: "personal" as const, ...account },
    status: "requested" as const,
  };
  const { binding, sessions, settled, calls } = setup({
    "sessions.github.options": () => options,
    "sessions.github.publish": () => requested,
  });
  (await settled()).select("personal");
  binding.view()!.publish();
  expect((await settled()).result).toEqual(requested);
  binding.detach();

  const returned = sessions.githubPublication.attach(row, createGitHubPublicationOwner)!;
  onTestFinished(() => returned.detach());
  returned.sync({ canPublishShared: true, canPublishPersonal: true, personalReady: true });
  await vi.waitFor(() => expect(returned.view()?.options).not.toBeNull());
  returned.sync({ canPublishShared: true, canPublishPersonal: true, personalReady: true });
  expect(returned.view()?.result).toBeNull();
  expect(calls("status")).toHaveLength(0);
});

it("replaces a kept My GitHub outcome with a lost shared publish's keyed receipt", async () => {
  const failedPersonal = { ...failed, publisher: { source: "personal" as const, ...account } };
  let attempt = 0;
  const { binding, settled } = setup({
    "sessions.github.options": (params) =>
      (params as { idempotencyKey?: string }).idempotencyKey
        ? { ...options, latestShared: { result: published, confirmation: null } }
        : options,
    "sessions.github.publish": () => {
      attempt += 1;
      if (attempt === 1) {
        return failedPersonal;
      }
      throw new Error("connection lost");
    },
  });
  (await settled()).select("personal");
  binding.view()!.publish();
  expect((await settled()).result).toEqual(failedPersonal);
  binding.view()!.select("shared");
  binding.view()!.publish();
  await vi.waitFor(async () => expect((await settled()).error).toContain("connection lost"));
  binding.view()!.refresh();
  const recovered = await settled();
  expect(recovered.result).toEqual(published);
  expect(recovered.unconfirmed).toBe(false);
});

it("keeps a hidden shared failure hidden after the last pane closes", async () => {
  const { binding, sessions, settled, calls } = setup({
    "sessions.github.options": () => ({
      ...options,
      latestShared: { result: failed, confirmation: null },
    }),
  });
  expect((await settled()).result).toEqual(failed);
  binding.view()!.dismiss();
  binding.detach();

  const returned = sessions.githubPublication.attach(row, createGitHubPublicationOwner)!;
  onTestFinished(() => returned.detach());
  returned.sync({ canPublishShared: true, canPublishPersonal: true, personalReady: true });
  await vi.waitFor(() => expect(calls("options")).toHaveLength(2));
  await vi.waitFor(() => expect(returned.view()?.busy).toBeNull());
  expect(returned.view()?.result).toBeNull();
});

it("sends the account the viewer picked, even after My GitHub changes before the send", async () => {
  const other = { accountId: 3, login: "bob-tools" };
  const changedGeneration = "4b0f1a3e-2f75-4b51-9a65-1d3f0c8e9b21";
  let changed = false;
  const { settled, harness, calls } = setup({
    "sessions.github.options": () =>
      changed
        ? {
            ...options,
            personal: { ...options.personal, account: other, generation: changedGeneration },
          }
        : options,
    "sessions.github.publish": () => published,
  });
  (await settled()).select("personal");
  changed = true;
  harness.emitEvent(publicationEvent);
  await vi.waitFor(() => expect(calls("options")).toHaveLength(2));
  const stale = await settled();
  // The control names the captured account it will send, never the changed offer.
  expect(stale.account).toBe(account.login);
  stale.publish();
  await settled();
  expect(sentPublishes(calls)[0]?.selection).toEqual({ source: "personal", generation, account });
});

it("lets a newer shared receipt replace a kept My GitHub outcome", async () => {
  const failedPersonal = { ...failed, publisher: { source: "personal" as const, ...account } };
  const newer = {
    requestId: "request-7",
    publisher: shared,
    status: "publishing" as const,
    message: "Pushing the branch.",
  };
  let latest: unknown = { result: failed, confirmation: null };
  const { binding, settled, harness, calls } = setup({
    "sessions.github.options": () => ({ ...options, latestShared: latest }),
    "sessions.github.publish": () => failedPersonal,
  });
  (await settled()).select("personal");
  binding.view()!.publish();
  expect((await settled()).result).toEqual(failedPersonal);
  // The already known shared failure does not replace it; another client's new publish does.
  harness.emitEvent(publicationEvent);
  await vi.waitFor(() => expect(calls("options")).toHaveLength(2));
  expect((await settled()).result).toEqual(failedPersonal);
  latest = { result: newer, confirmation: null };
  harness.emitEvent(publicationEvent);
  await vi.waitFor(() => expect(calls("options")).toHaveLength(3));
  await vi.waitFor(() => expect(binding.view()?.result).toEqual(newer));
});

it("reads instead of writing when a closed pane's first send is rejected after reopening", async () => {
  let reject: ((error: unknown) => void) | undefined;
  let sent: unknown;
  const { binding, sessions, settled, calls } = setup({
    "sessions.github.options": () => options,
    "sessions.github.publish": (params) =>
      new Promise((_, fail) => {
        sent = params;
        reject = fail;
      }),
  });
  (await settled()).publish();
  await vi.waitFor(() => expect(reject).toBeTypeOf("function"));
  binding.detach();
  const returned = sessions.githubPublication.attach(row, createGitHubPublicationOwner)!;
  onTestFinished(() => returned.detach());
  returned.sync({ canPublishShared: true, canPublishPersonal: true, personalReady: true });
  await vi.waitFor(() => expect(returned.view()?.unconfirmed).toBe(true));
  const retry = returned.view()!.retry;

  reject!(selectionRejected(sent));
  await vi.waitFor(() => expect(returned.view()?.unconfirmed).toBe(false));
  await vi.waitFor(() => expect(returned.view()?.busy).toBeNull());
  const reads = calls("options").length;
  // The Retry rendered before the release now reads instead of starting a new publish.
  retry();
  await vi.waitFor(() => expect(calls("options")).toHaveLength(reads + 1));
  expect(calls("publish")).toHaveLength(1);
});

it("resends a lost My GitHub publish only while the initiating pane's workspace is ready", async () => {
  let attempt = 0;
  const { binding, settled, calls } = setup({
    "sessions.github.options": () => options,
    "sessions.github.publish": () => {
      attempt += 1;
      if (attempt === 1) {
        throw new Error("connection lost");
      }
      return { ...published, publisher: { source: "personal" as const, ...account } };
    },
  });
  (await settled()).select("personal");
  binding.view()!.publish();
  await vi.waitFor(async () => expect((await settled()).error).toContain("connection lost"));
  binding.sync({ canPublishShared: true, canPublishPersonal: true, personalReady: false });
  binding.view()!.retry();
  binding.view()!.refresh();
  const blocked = await settled();
  expect(calls("publish")).toHaveLength(1);
  expect(blocked.unconfirmed).toBe(true);
  expect(calls("options").length).toBeGreaterThan(1);

  binding.sync({ canPublishShared: true, canPublishPersonal: true, personalReady: true });
  binding.view()!.retry();
  expect((await settled()).result?.status).toBe("published");
  const [lost, resent] = sentPublishes(calls);
  expect(resent).toEqual(lost);
});

it("retries a failed recovery read as a read while a lost publish is held", async () => {
  let reads = 0;
  const { binding, sessions, settled, calls } = setup({
    "sessions.github.options": () => {
      reads += 1;
      if (reads === 2) {
        throw new Error("Gateway unavailable");
      }
      return options;
    },
    "sessions.github.publish": () => {
      throw new Error("connection lost");
    },
  });
  (await settled()).publish();
  await vi.waitFor(async () => expect((await settled()).error).toContain("connection lost"));
  binding.detach();
  const returned = sessions.githubPublication.attach(row, createGitHubPublicationOwner)!;
  onTestFinished(() => returned.detach());
  returned.sync({ canPublishShared: true, canPublishPersonal: true, personalReady: true });
  await vi.waitFor(() => expect(returned.view()?.error).toContain("Gateway unavailable"));
  returned.view()!.retry();
  await vi.waitFor(() => expect(calls("options")).toHaveLength(3));
  expect(calls("publish")).toHaveLength(1);
  expect(returned.view()?.unconfirmed).toBe(true);
});

it("keeps the known shared receipt behind a My GitHub outcome recovered by resend", async () => {
  const personal = {
    ...published,
    requestId: "request-8",
    publisher: { source: "personal" as const, ...account },
  };
  let attempt = 0;
  const { binding, settled, harness, calls } = setup({
    "sessions.github.options": (params) =>
      (params as { idempotencyKey?: string }).idempotencyKey
        ? options
        : { ...options, latestShared: { result: failed, confirmation: null } },
    "sessions.github.publish": () => {
      attempt += 1;
      if (attempt === 1) {
        throw new Error("connection lost");
      }
      return personal;
    },
  });
  (await settled()).select("personal");
  binding.view()!.publish();
  await vi.waitFor(async () => expect((await settled()).error).toContain("connection lost"));
  binding.view()!.refresh();
  // A held My GitHub publish does not narrow the read, so the shared failure stays known.
  expect(calls("options").at(-1)?.[1]).not.toHaveProperty("idempotencyKey");
  (await settled()).retry();
  expect((await settled()).result).toEqual(personal);
  harness.emitEvent(publicationEvent);
  await vi.waitFor(() => expect(calls("options")).toHaveLength(3));
  expect((await settled()).result).toEqual(personal);
});

it("keeps a recovered shared publish ahead of a stale My GitHub failure on later reads", async () => {
  const stalePersonal = {
    result: {
      ...failed,
      requestId: "request-stale",
      publisher: { source: "personal" as const, ...account },
      code: "identity_changed" as const,
    },
    confirmation: null,
  };
  const confirmation = {
    account,
    generation,
    requestDigest: "a".repeat(64),
    pushRepository: "alice/demo",
    repository: "team/demo",
    branch: "feature/one",
    baseBranch: "main",
    sourceHeadCommit: "1".repeat(40),
    workspaceTree: "3".repeat(40),
  };
  let attempt = 0;
  const { binding, settled, harness, calls } = setup({
    "sessions.github.options": () => ({
      ...options,
      pendingPersonal: stalePersonal,
      latestShared: attempt ? { result: published, confirmation } : null,
    }),
    "sessions.github.publish": () => {
      attempt += 1;
      throw new Error("connection lost");
    },
  });
  expect((await settled()).result).toEqual(stalePersonal.result);
  binding.view()!.select("shared");
  binding.view()!.publish();
  await vi.waitFor(async () => expect((await settled()).error).toContain("connection lost"));
  binding.view()!.refresh();
  const recovered = await settled();
  expect(recovered.result).toEqual(published);
  // Result and confirmation come from the same receipt.
  expect(recovered.confirmation).toEqual(confirmation);
  harness.emitEvent(publicationEvent);
  await vi.waitFor(() => expect(calls("options")).toHaveLength(3));
  expect((await settled()).result).toEqual(published);
});

it("keeps a hidden My GitHub failure hidden when the Gateway reports it again", async () => {
  const stalePersonal = {
    result: {
      ...failed,
      requestId: "request-hidden",
      publisher: { source: "personal" as const, ...account },
    },
    confirmation: null,
  };
  const { binding, settled, harness, calls } = setup({
    "sessions.github.options": () => ({ ...options, pendingPersonal: stalePersonal }),
  });
  expect((await settled()).result).toEqual(stalePersonal.result);
  binding.view()!.dismiss();
  harness.emitEvent(publicationEvent);
  await vi.waitFor(() => expect(calls("options")).toHaveLength(2));
  expect((await settled()).result).toBeNull();
});

it("reads a pending receipt's status as a read, not as publishing", async () => {
  const requested = {
    requestId: "request-9",
    publisher: { source: "personal" as const, ...account },
    status: "requested" as const,
  };
  let release: ((value: unknown) => void) | undefined;
  const { binding, settled } = setup({
    "sessions.github.options": () => ({
      ...options,
      pendingPersonal: { result: requested, confirmation: null },
    }),
    "sessions.github.status": () =>
      new Promise((resolve) => {
        release = resolve;
      }),
  });
  expect((await settled()).result).toEqual(requested);
  binding.view()!.refresh();
  await vi.waitFor(() => expect(release).toBeTypeOf("function"));
  expect(binding.view()?.busy).toBe("loading");
  release!({ result: requested, confirmation: null });
  await settled();
});

it("retires the earlier My GitHub request on a direct shared acknowledgement", async () => {
  const requested = {
    requestId: "request-old",
    publisher: { source: "personal" as const, ...account },
    status: "requested" as const,
  };
  let acknowledged = false;
  const { binding, settled, harness, calls } = setup({
    // Before the shared send the Gateway reports the request pending; afterwards it projects the
    // same request as an identity_changed failure.
    "sessions.github.options": () => ({
      ...options,
      pendingPersonal: {
        result: acknowledged
          ? {
              ...failed,
              requestId: "request-old",
              publisher: requested.publisher,
              code: "identity_changed" as const,
            }
          : requested,
        confirmation: null,
      },
      latestShared: acknowledged ? { result: published, confirmation: null } : null,
    }),
    "sessions.github.publish": () => {
      acknowledged = true;
      return published;
    },
  });
  expect((await settled()).result).toEqual(requested);
  binding.view()!.select("shared");
  binding.view()!.publish();
  await vi.waitFor(async () => expect((await settled()).result).toEqual(published));
  harness.emitEvent(publicationEvent);
  await vi.waitFor(() => expect(calls("options")).toHaveLength(2));
  expect((await settled()).result).toEqual(published);
});
