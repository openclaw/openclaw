import { expect, it, onTestFinished, vi } from "vitest";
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
  message: "fatal: the remote rejected the push",
  nextAction: "Retry",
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
  return { binding, harness, settled, calls };
}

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

it("shows a lost publish as a one-line error that Retry resends under the same key", async () => {
  let attempt = 0;
  const { settled, calls } = setup({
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

  rejected.publish();
  const retried = await settled();
  expect(retried.error).toBeNull();
  expect(retried.result).toEqual(published);
  const keys = calls("publish").map(
    ([, params]) => (params as { idempotencyKey: string }).idempotencyKey,
  );
  expect(keys).toHaveLength(2);
  expect(keys[1]).toBe(keys[0]);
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
  harness.emitEvent({
    type: "event",
    event: "sessions.changed",
    payload: { agentId: "main", reason: "github-publication", session: row },
  });
  await vi.waitFor(() => expect(calls("options")).toHaveLength(2));
  expect((await settled()).result).toEqual(published);
});
