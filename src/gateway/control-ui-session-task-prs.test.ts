import { setImmediate as nextTurn } from "node:timers/promises";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createSubagentRunRecord } from "../agents/subagent-test-fixtures.test-helpers.js";
import { subagentRuns } from "../agents/subagents/registry/subagent-registry-memory.js";
import { publishSubagentRunChanges } from "../agents/subagents/registry/subagent-registry-publication.js";
import { setRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import { deleteSessionEntryLifecycle } from "../config/sessions/session-accessor.js";
import * as gitReads from "../infra/git-read-cache.js";
import {
  listAgentDatabaseAdmissionRefusals,
  recordAgentDatabaseAdmissions,
} from "../state/agent-database-admission.js";
import {
  holdStateRead,
  publicationRowDefaults,
  waitForPublicationGate,
} from "../state/github-publication-fixtures.test-support.js";
import type { RepositoryGitHubPublicationRow } from "../state/github-publication-read.types.js";
import * as stateReads from "../state/openclaw-state-db-readonly.js";
import { mergeProfiles } from "../state/user-profile-writes.worker.js";
import {
  createOpenClawTestState,
  type OpenClawTestState,
} from "../test-utils/openclaw-test-state.js";
import type { ControlUiSessionPullRequestSnapshot } from "./control-ui-contract.js";
import { createFixture, sessionKey } from "./control-ui-session-pr-access.test-support.js";
import {
  createControlUiSessionPrRead,
  prepareControlUiSessionPrServiceTarget,
} from "./control-ui-session-pr-read.js";
import { githubJson, pullListItem, requestUrl } from "./control-ui-session-prs.test-support.js";
import { prepareTaskPublicationSessions } from "./control-ui-session-task-prs.js";
import { prepareGatewayRecipientProfile } from "./expected-profile.js";
import { insertRepositoryGitHubPublicationFixture } from "./github-publication-store.test-support.js";
import { repositoryGitHubPublicationDigest } from "./github-repository-publication.kernel.js";
import { startExactAuthorizationRequest } from "./server-methods.authorization.test-support.js";
import { getSessionRowProjection } from "./session-row-projection-access.js";
import * as records from "./session-row-projection-record.js";

let state: OpenClawTestState;
let fixture: Awaited<ReturnType<typeof createFixture>>;
beforeEach(async () => {
  state = await createOpenClawTestState({ scenario: "minimal" });
  fixture = await createFixture("operator.read", true);
  vi.stubEnv("GH_TOKEN", "");
  vi.stubEnv("GITHUB_TOKEN", "");
});
afterEach(async () => {
  await fixture.close();
  await state.cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

function receipt(
  key: string,
  number: number,
  id = key + "-" + number,
  patch: Partial<RepositoryGitHubPublicationRow> = {},
) {
  const row: RepositoryGitHubPublicationRow = {
    ...publicationRowDefaults(id),
    session_key: key,
    session_id:
      key === sessionKey ? fixture.sessionId : key + "-" + fixture.sessionId.split("-").at(-1),
    session_lifecycle_revision: null,
    requester_authority_json: null,
    workspace_id: "workspace-" + id,
    owner_profile_id: null,
    connection_generation: null,
    identity_source: "system-configured",
    identity_profile_id: "fixture-profile",
    previous_head_commit: null,
    pushed_head_commit: null,
    claim_id: null,
    run_id: null,
    environment_id: null,
    owner_epoch: null,
    placement_generation: null,
    checkpoint_ref: null,
    checkpoint_digest: null,
    status: "published",
    pull_request_url: "https://github.com/example/repository/pull/" + number,
    ...patch,
  };
  row.request_digest = repositoryGitHubPublicationDigest(row);
  insertRepositoryGitHubPublicationFixture(row, () => {});
}
function deliveries(
  socket = fixture.socket,
): Record<string, ControlUiSessionPullRequestSnapshot>[] {
  return socket.send.mock.calls
    .map(([raw]) => JSON.parse(String(raw)))
    .filter((frame) => frame.event === "controlUi.sessionPullRequests.changed")
    .map((frame) => frame.payload.sessions);
}
function snapshots(socket = fixture.socket) {
  return deliveries(socket).map((sessions) => {
    const snapshot = sessions[sessionKey];
    if (!snapshot) {
      throw new Error("Expected a snapshot for the watched session");
    }
    return snapshot;
  });
}
const latest = () => snapshots().at(-1);
const taskNumbers = () => latest()?.taskPullRequests?.map((pr) => pr.number);
function closedPull(number: number) {
  return pullListItem({
    number,
    state: "closed",
    html_url: "https://github.com/example/repository/pull/" + number,
    base: { repo: { name: "repository", owner: { login: "example" } } },
  });
}
function stubGitHub(branchPull = closedPull(40)) {
  const fetcher = vi.fn<typeof fetch>(async (input) => {
    const url = requestUrl(input);
    return githubJson(
      url.includes("?head=")
        ? [branchPull]
        : closedPull(Number(new URL(url).pathname.split("/").at(-1)) || 40),
    );
  });
  vi.stubGlobal("fetch", fetcher);
  return fetcher;
}
function stubOffline(message = "offline") {
  const fetcher = vi.fn<typeof fetch>(async () => {
    throw new Error(message);
  });
  vi.stubGlobal("fetch", fetcher);
  return fetcher;
}

it("retires watcher currency on owner publications", async () => {
  const f = fixture;
  const child = "agent:main:currency-child";
  await f.seed(child, f.other.id, { parentSessionKey: sessionKey });
  const projection = getSessionRowProjection(f.context)!;
  const read = createControlUiSessionPrRead({
    client: f.client,
    sessionKey,
    getRuntimeConfig: f.context.getRuntimeConfig,
    getSessionRowProjection: () => projection,
    isCurrentClient: () => !f.client.invalidated,
  })!;
  const target = (await read())!;
  expect(target.taskReceipts?.sessions.map((session) => session.sessionKey)).toEqual([
    child,
    sessionKey,
  ]);
  target.assertCurrent!();
  const captures = vi.spyOn(projection, "capture");
  try {
    await f.seed("agent:main:currency-unrelated", f.profile.id);
    await projection.ensureMaterialized();
    const memberships = vi.spyOn(projection, "hasMembership");
    try {
      expect(await read()).toBe(target);
      await f.seed("agent:main:currency-unrelated", f.profile.id, { label: "Updated" });
      await projection.ensureMaterialized();
      captures.mockClear();
      expect(await read()).toBe(target);
      expect(memberships).not.toHaveBeenCalled();
      expect(captures.mock.calls.map(([query]) => query.key)).toEqual([sessionKey]);
    } finally {
      memberships.mockRestore();
    }

    const admissions = listAgentDatabaseAdmissionRefusals();
    try {
      recordAgentDatabaseAdmissions([
        {
          agentId: "main",
          paths: [],
          code: "agent-database-inspection-pending",
          reason: "Synthetic admission change",
          repairHint: "Wait for admission",
        },
      ]);
      expect(() => target.assertCurrent!()).toThrow("Session pull-request target changed");
      expect(await read()).toBeUndefined();
    } finally {
      recordAgentDatabaseAdmissions(admissions);
    }
    expect((await read())?.taskReceipts?.sessions.map((session) => session.sessionKey)).toEqual([
      child,
      sessionKey,
    ]);

    await f.seed(child, f.other.id, {
      parentSessionKey: sessionKey,
      visibility: "draft",
    });
    await projection.ensureMaterialized();
    expect(() => target.assertCurrent!()).toThrow("Task pull-request audience changed");
    const narrowed = (await read())!;
    expect(narrowed.taskReceipts?.sessions.map((session) => session.sessionKey)).toEqual([
      sessionKey,
    ]);

    const cfg = f.context.getRuntimeConfig();
    cfg.gateway!.roles!.definitions.reader!.scopes = [];
    setRuntimeConfigSnapshot(cfg);
    expect(() => narrowed.assertCurrent!()).toThrow("Session pull-request target changed");
    expect(await read()).toBeUndefined();
  } finally {
    captures.mockRestore();
  }
});

it("refreshes task audience authority after descendant visibility and profile merges", async () => {
  for (let index = 0; index < 4; index++) {
    await fixture.seed(`agent:main:foreign-${index}`, fixture.other.id, {
      parentSessionKey: sessionKey,
    });
  }
  const projection = getSessionRowProjection(fixture.context)!;
  const read = createControlUiSessionPrRead({
    client: fixture.client,
    sessionKey,
    getRuntimeConfig: fixture.context.getRuntimeConfig,
    getSessionRowProjection: () => projection,
    isCurrentClient: () => true,
  })!;
  const target = (await read())!;
  expect(target.taskReceipts?.sessions).toHaveLength(5);

  await fixture.seed("agent:main:foreign-0", fixture.other.id, {
    parentSessionKey: sessionKey,
    visibility: "draft",
  });
  await projection.ensureMaterialized();
  expect(() => target.assertCurrent!()).toThrow("Task pull-request audience changed");
  const narrowed = (await read())!;
  expect(narrowed.taskReceipts?.sessions).toHaveLength(4);

  mergeProfiles(fixture.other.id, fixture.profile.id);
  prepareGatewayRecipientProfile(fixture.client);
  expect(() => narrowed.assertCurrent!()).toThrow("Task pull-request audience changed");
  expect((await read())?.taskReceipts?.sessions).toHaveLength(5);
});

it("keeps task publication audiences isolated and refreshes descendant lineage", async () => {
  const child = "agent:main:a-child";
  const hidden = "agent:main:b-hidden";
  const leaf = "agent:main:c-leaf";
  const privateChild = "agent:main:d-private";
  await fixture.seed(child, fixture.profile.id, { parentSessionKey: sessionKey });
  await fixture.seed(hidden, fixture.other.id, {
    parentSessionKey: sessionKey,
    visibility: "draft",
  });
  await fixture.seed(leaf, fixture.profile.id, { parentSessionKey: child });
  await fixture.seed(privateChild, fixture.profile.id, {
    parentSessionKey: sessionKey,
    incognito: true,
  });
  const projection = getSessionRowProjection(fixture.context)!;
  await projection.ensureMaterialized();
  const root = projection.describe({ agentId: "main", key: sessionKey })!;
  const expected = (keys: string[]) =>
    keys.map((key) => ({
      agentId: "main",
      sessionKey: key,
      sessionId:
        key === sessionKey ? fixture.sessionId : key + "-" + fixture.sessionId.split("-").at(-1),
      lifecycleRevision: null,
    }));
  const allowsAll = () => true;
  const allowsShared = ({ key }: records.EntryRow) => key !== hidden;
  const selected = prepareTaskPublicationSessions(projection, root, () => allowsAll).sessions;
  expect(selected).toEqual(expected([child, hidden, leaf, sessionKey]));
  selected.reverse();
  expect(prepareTaskPublicationSessions(projection, root, () => allowsAll).sessions).toEqual(
    expected([child, hidden, leaf, sessionKey]),
  );
  expect(prepareTaskPublicationSessions(projection, root, () => allowsShared).sessions).toEqual(
    expected([child, leaf, sessionKey]),
  );
  expect(prepareTaskPublicationSessions(projection, root, () => allowsAll).sessions).toEqual(
    expected([child, hidden, leaf, sessionKey]),
  );

  let allows: typeof allowsShared = allowsAll;
  const retained = prepareTaskPublicationSessions(projection, root, () => allows);
  retained.assertCurrent();
  allows = allowsShared;
  expect(() => retained.assertCurrent()).toThrow("Task pull-request audience changed");
  const restricted = prepareTaskPublicationSessions(projection, root, () => allows);
  allows = allowsAll;
  expect(() => restricted.assertCurrent()).toThrow("Task pull-request audience changed");
  retained.assertCurrent();

  await fixture.seed(hidden, fixture.profile.id, {
    parentSessionKey: sessionKey,
    visibility: "shared",
  });
  await projection.ensureMaterialized();
  expect(
    prepareTaskPublicationSessions(
      projection,
      root,
      () =>
        ({ entry }) =>
          entry.visibility !== "draft",
    ).sessions,
  ).toEqual(expected([child, hidden, leaf, sessionKey]));

  await fixture.seed(leaf, fixture.profile.id, { parentSessionKey: hidden, updatedAt: 2 });
  await projection.ensureMaterialized();
  const current = projection.describe({ agentId: "main", key: sessionKey })!;
  expect(prepareTaskPublicationSessions(projection, current, () => allowsShared).sessions).toEqual(
    expected([child, sessionKey]),
  );
  expect(prepareTaskPublicationSessions(projection, current, () => allowsAll).sessions).toEqual(
    expected([child, hidden, leaf, sessionKey]),
  );

  const runId = "task-pr-registry-lineage";
  subagentRuns.set(
    runId,
    createSubagentRunRecord({
      runId,
      childSessionKey: leaf,
      requesterSessionKey: child,
      controllerSessionKey: child,
      expectsCompletionMessage: false,
    }),
  );
  try {
    publishSubagentRunChanges();
    expect(
      prepareTaskPublicationSessions(projection, current, () => allowsShared).sessions,
    ).toEqual(expected([child, leaf, sessionKey]));
  } finally {
    subagentRuns.delete(runId);
    publishSubagentRunChanges();
  }
  expect(prepareTaskPublicationSessions(projection, current, () => allowsShared).sessions).toEqual(
    expected([child, sessionKey]),
  );
});

it("keeps task descendants current across generated parent and child churn", async () => {
  const rootKey = "agent:main:generated-root";
  await fixture.seed(rootKey);
  const projection = getSessionRowProjection(fixture.context)!;
  const children = new Map<
    string,
    { parentSessionKey: string; sessionId: string; archivedAt?: number; status?: "done" | "failed" }
  >();
  let random = 221;
  for (let step = 0; step < 42; step++) {
    random = (Math.imul(random, 1664525) + 1013904223) >>> 0;
    const slot = random % 7;
    const key = `agent:main:generated-${slot}`;
    const previous = children.get(key);
    const operation = previous ? step % 6 : 0;
    if (operation === 5) {
      await deleteSessionEntryLifecycle({
        agentId: "main",
        storePath: projection.capture({ agentId: "main", key })!.storeTarget.storePath,
        archiveTranscript: false,
        target: { canonicalKey: key, storeKeys: [key] },
      });
      children.delete(key);
    } else {
      const entry: NonNullable<typeof previous> = previous
        ? { ...previous }
        : {
            parentSessionKey: rootKey,
            sessionId: `generated-session-${step}`,
          };
      if (operation === 1) {
        entry.status = step % 2 ? "done" : "failed";
      }
      if (operation === 2) {
        entry.archivedAt = step + 1;
      }
      if (operation === 3) {
        entry.sessionId = `replacement-${step}`;
      }
      if (operation === 4) {
        entry.parentSessionKey = slot > 0 ? `agent:main:generated-${slot - 1}` : sessionKey;
      }
      await fixture.seed(key, fixture.profile.id, entry);
      children.set(key, entry);
    }
    await projection.ensureMaterialized();
    const root = projection.capture({ agentId: "main", key: rootKey })!;
    expect(root.entry).toBeDefined();
    if (!root.entry) {
      throw new Error("Missing generated root");
    }
    const reachable = new Set([rootKey]);
    for (const parent of reachable) {
      for (const [childKey, entry] of children) {
        if (entry.parentSessionKey === parent) {
          reachable.add(childKey);
        }
      }
    }
    const actual = prepareTaskPublicationSessions(
      projection,
      { ...root, entry: root.entry },
      () => () => true,
    ).sessions;
    expect(actual.map((row) => row.sessionKey).toSorted()).toEqual([...reachable].toSorted());
    for (const row of actual) {
      if (row.sessionKey !== rootKey) {
        expect(row.sessionId).toBe(children.get(row.sessionKey)!.sessionId);
      }
    }
  }
});

it("projects three descendant receipts without mixing the parent's current branch", async () => {
  await fixture.seedRepository();
  for (let number = 1; number <= 3; number++) {
    const key = "agent:main:child-" + number;
    await fixture.seed(key, fixture.profile.id, { parentSessionKey: sessionKey });
    receipt(key, number);
  }
  receipt("agent:main:child-1", 1, "duplicate");
  const fetcher = stubGitHub(pullListItem({ number: 40, state: "closed" }));
  await fixture.subscribe();
  await fixture.subscriptions.pollNow();
  expect(latest()).toMatchObject({
    pullRequests: [{ number: 40 }],
    taskPullRequestCount: 3,
  });
  expect(taskNumbers()?.toSorted((a, b) => a - b)).toEqual([1, 2, 3]);
  const sharedTarget = await prepareControlUiSessionPrServiceTarget(
    () => getSessionRowProjection(fixture.context),
    { sessionKey, agentId: "main" },
  );
  expect(sharedTarget).toBeDefined();
  const shared = fixture.subscriptions.readPrepared(sharedTarget!, () => false);
  expect(shared).toMatchObject({ status: "ready", pullRequests: [{ number: 40 }] });
  expect(shared?.taskPullRequests).toBeUndefined();
  expect(shared?.taskPullRequestCount).toBeUndefined();
  expect(shared?.pullRequestCount).toBeUndefined();
  const calls = fetcher.mock.calls.length;
  await fixture.subscriptions.pollNow();
  expect(fetcher).toHaveBeenCalledTimes(calls);

  vi.spyOn(Date, "now").mockReturnValue(Date.now() + 100_000);
  fetcher.mockImplementation(async () => {
    throw new Error("offline");
  });
  await fixture.subscriptions.pollNow();
  expect(latest()).toMatchObject({ status: "unavailable", taskPullRequestCount: 3 });
  expect(latest()?.taskPullRequests?.every((pr) => pr.pullRequest?.state === "closed")).toBe(true);
});

async function passive(client = fixture.client, passiveSessionKeys = [sessionKey]) {
  const { request, respond } = startExactAuthorizationRequest(
    "controlUi.sessionPullRequests.subscribe",
    { sessionKeys: [], passiveSessionKeys },
    { client, context: fixture.context },
    "passive",
  );
  await request;
  expect(respond).toHaveBeenCalledWith(true, { subscribed: true }, undefined);
  await fixture.subscriptions.pollNow();
}

it.each([false, true])(
  "sends only populated initial receipt snapshots across 42 sidebar watches (saved=%s)",
  async (saved) => {
    const keys = [sessionKey];
    for (let i = 1; i < 42; i++) {
      const key = "agent:main:sidebar-" + i;
      await fixture.seed(key);
      keys.push(key);
    }
    if (saved) {
      receipt(sessionKey, 73);
    }
    const offline = stubOffline();
    const observe = async (reader: Pick<typeof fixture, "client" | "socket">) => {
      reader.socket.send.mockClear();
      await passive(reader.client, keys);
      expect(deliveries(reader.socket).map(Object.keys)).toEqual(saved ? [[sessionKey]] : []);
      expect(snapshots(reader.socket)).toMatchObject(
        saved ? [{ branchRead: false, taskPullRequests: [{ number: 73 }] }] : [],
      );
    };
    await observe(fixture);
    await fixture.subscribe([]);
    await observe(fixture);
    await observe(fixture.addReader("fresh"));
    expect(offline).not.toHaveBeenCalled();
  },
);

it.each(["pause", "replace", "pause then replace"] as const)(
  "clears a withdrawn badge once for a returning viewer but not a fresh reader after %s",
  async (mode) => {
    const other = "agent:main:other-sidebar";
    const keys = [sessionKey];
    if (mode !== "pause") {
      await fixture.seed(other);
      keys.push(other);
    }
    const child = "agent:main:prior-publication";
    await fixture.seed(child, fixture.other.id, { parentSessionKey: sessionKey });
    receipt(child, 73);
    await passive(fixture.client, keys);
    expect(taskNumbers()).toEqual([73]);
    if (mode !== "replace") {
      await fixture.subscribe([]);
    }
    if (mode !== "pause") {
      await passive(fixture.client, [other]);
    }
    await fixture.seed(child, fixture.other.id, {
      parentSessionKey: sessionKey,
      visibility: "draft",
      updatedAt: 2,
    });
    const fresh = fixture.addReader("fresh");
    await passive(fresh.client);
    expect(snapshots(fresh.socket)).toEqual([]);
    await passive(fixture.client, keys);
    expect(snapshots()).toHaveLength(2);
    expect(latest()).toMatchObject({
      branchRead: false,
      taskPullRequests: [],
      taskPullRequestCount: 0,
    });
    await fixture.subscribe([]);
    await passive(fixture.client, keys);
    expect(snapshots()).toHaveLength(2);
  },
);

it("delivers one empty recovery when an unrelated receipt follows a failed first passive read", async () => {
  const other = "agent:main:unrelated";
  await fixture.seed(other);
  const read = stateReads.executeExistingOpenClawStateRead;
  const failReceipts: typeof read = async (options, command, readOptions) => {
    if (command.type === "githubPublications.taskReceipts") {
      throw new Error("Receipt read unavailable");
    }
    return read(options, command, readOptions);
  };
  const reads = vi
    .spyOn(stateReads, "executeExistingOpenClawStateRead")
    .mockImplementation(failReceipts);
  await passive();
  reads.mockRestore();
  expect(snapshots()).toMatchObject([{ status: "unavailable" }]);
  receipt(other, 73);
  await vi.waitFor(() => expect(latest()?.status).toBe("ready"));
  receipt(other, 74);
  await passive();
  expect(snapshots()).toMatchObject([
    { status: "unavailable" },
    { status: "ready", branchRead: false, taskPullRequestCount: 0, taskPullRequests: [] },
  ]);
});

it("recovers a rate-limited passive row only for the reader that received the warning", async () => {
  await fixture.seedRepository();
  const other = "agent:main:other";
  await fixture.seed(other);
  vi.stubGlobal("fetch", async () => githubJson({}, 429));
  await fixture.subscribe();
  await fixture.subscriptions.pollNow();
  await passive();
  expect(latest()).toMatchObject({
    status: "rate-limited",
    branchRead: false,
    taskPullRequestCount: 0,
  });
  await passive(fixture.client, [other]);
  const fresh = fixture.addReader("fresh");
  await passive(fresh.client);
  expect(deliveries(fresh.socket)).toEqual([]);
  fixture.socket.send.mockClear();
  await passive();
  expect(snapshots()).toMatchObject([
    { status: "ready", branchRead: false, taskPullRequestCount: 0 },
  ]);
  await fixture.subscribe([]);
  await passive();
  expect(snapshots()).toHaveLength(1);
});

it("does not recheck unrelated PR audiences for owner-certified metadata writes", async () => {
  const unrelated = "agent:main:metadata-only";
  await fixture.seed(unrelated);
  await passive();
  const projection = getSessionRowProjection(fixture.context)!;
  const captures = vi.spyOn(projection, "capture");
  await fixture.seed(unrelated, fixture.profile.id, { updatedAt: 2 });
  await nextTurn();
  await nextTurn();
  expect(captures.mock.calls.filter(([query]) => query.key === sessionKey)).toEqual([]);
  await fixture.seed(sessionKey, fixture.profile.id, { updatedAt: 2 });
  await nextTurn();
  await nextTurn();
  expect(captures.mock.calls.some(([query]) => query.key === sessionKey)).toBe(true);
  receipt(sessionKey, 73);
  await vi.waitFor(() => expect(taskNumbers()).toEqual([73]));
});

it("reads own and nested receipts without a checkout, refreshes on commit, and never polls GitHub", async () => {
  const child = "agent:main:child";
  const grandchild = "agent:main:grandchild";
  await fixture.seed(child, fixture.profile.id, { parentSessionKey: sessionKey });
  await fixture.seed(grandchild, fixture.profile.id, { parentSessionKey: child });
  const attached = "agent:main:attached";
  await fixture.seed(attached);
  receipt(sessionKey, 1);
  receipt(grandchild, 2);
  receipt(attached, 4);
  const fetcher = stubOffline("No GitHub allowed for passive rows");
  const reads = vi.spyOn(stateReads, "executeExistingOpenClawStateRead");
  await passive();
  expect(latest()).toMatchObject({
    branchRead: false,
    pullRequests: [],
    taskPullRequestCount: 2,
  });
  expect(latest()?.pullRequestCount).toBeUndefined();
  expect(latest()?.taskPullRequests?.every((pr) => !pr.pullRequest)).toBe(true);
  const work = reads.mock.calls.filter(
    ([, command]) => command.type === "githubPublications.taskReceipts",
  ).length;
  expect(work).toBe(1);
  await fixture.subscriptions.pollNow();
  expect(
    reads.mock.calls.filter(([, command]) => command.type === "githubPublications.taskReceipts"),
  ).toHaveLength(work);
  receipt(child, 3);
  await vi.waitFor(() => expect(latest()?.taskPullRequestCount).toBe(3));
  await fixture.seed(attached, fixture.profile.id, { parentSessionKey: child });
  await vi.waitFor(() => expect(taskNumbers()?.toSorted()).toEqual([1, 2, 3, 4]));
  expect(fetcher).not.toHaveBeenCalled();
});

it.each([false, true])(
  "counts branch PRs beyond the receipt preview (passive=%s)",
  async (watchPassively) => {
    await fixture.seedRepository();
    for (let number = 1; number <= 25; number++) {
      receipt(sessionKey, number);
    }
    const fetcher = stubGitHub();
    await fixture.subscribe();
    await fixture.subscriptions.pollNow();
    const active = latest();
    expect(active).toMatchObject({
      pullRequests: [{ number: 40 }],
      taskPullRequestCount: 25,
      pullRequestCount: 26,
    });
    expect(active?.taskPullRequests).toHaveLength(20);
    const git = vi.spyOn(gitReads, "runGitReadOperation");
    const networkCalls = fetcher.mock.calls.length;
    if (watchPassively) {
      await passive(fixture.addReader("passive-peer").client);
      await passive();
      expect(latest()).toMatchObject({
        branchRead: false,
        pullRequests: active?.pullRequests,
        repository: active?.repository,
        taskPullRequestCount: 25,
        pullRequestCount: 26,
      });
    }
    receipt(sessionKey, 40, "passive-overlap", { updated_at_ms: 1 });
    await vi.waitFor(() =>
      expect(latest()).toMatchObject({
        ...(watchPassively ? { branchRead: false } : {}),
        taskPullRequestCount: 26,
        pullRequestCount: 26,
      }),
    );
    expect(taskNumbers()?.includes(40)).toBe(false);
    if (watchPassively) {
      await fixture.subscriptions.pollNow();
      expect(git).not.toHaveBeenCalled();
      expect(fetcher).toHaveBeenCalledTimes(networkCalls);
    }
  },
);

it("withholds task receipts when a descendant becomes private during their read", async ({
  signal,
}) => {
  const child = "agent:main:pending-private-child";
  await fixture.seed(child, fixture.other.id, { parentSessionKey: sessionKey });
  receipt(child, 1);
  stubOffline();
  const held = holdStateRead("githubPublications.taskReceipts");
  const pending = passive();
  try {
    await waitForPublicationGate(signal, pending, held.ready);
    await fixture.seed(child, fixture.other.id, {
      parentSessionKey: sessionKey,
      visibility: "draft",
    });
    held.release();
    await pending;
    await fixture.subscriptions.pollNow();
    await vi.waitFor(() => expect(taskNumbers()).toEqual([]));
    expect(snapshots().flatMap((snapshot) => snapshot.taskPullRequests ?? [])).toEqual([]);
  } finally {
    held.release();
    await pending.catch(() => {});
    held.restore();
  }
});

it("keeps personal receipts viewer-scoped and withdraws inaccessible descendants", async () => {
  const child = "agent:main:private-child";
  await fixture.seed(child, fixture.other.id, {
    parentSessionKey: sessionKey,
    visibility: "shared",
  });
  receipt(child, 1);
  receipt(sessionKey, 2, "personal", {
    owner_profile_id: fixture.profile.id,
    identity_source: "personal",
    connection_generation: "personal-generation",
  });
  const incognito = "agent:main:incognito-child";
  await fixture.seed(incognito, fixture.profile.id, {
    parentSessionKey: sessionKey,
    incognito: true,
  });
  receipt(incognito, 3);
  const childReceipt = {
    url: "https://github.com/example/repository/pull/1",
    owner: "example",
    repo: "repository",
    number: 1,
    branch: "openclaw/worker-proof",
    sourceSessionKey: child,
    sourceAgentId: "main",
  };
  const personalReceipt = {
    ...childReceipt,
    url: "https://github.com/example/repository/pull/2",
    number: 2,
    sourceSessionKey: sessionKey,
  };
  const expectedSnapshot = {
    pullRequests: [],
    rateLimited: false,
    taskPullRequests: [personalReceipt, childReceipt],
    taskPullRequestCount: 2,
    branchRead: false,
    status: "ready",
  };
  stubOffline();
  await passive();
  expect(latest()).toEqual(expectedSnapshot);
  const other = fixture.addReader("other-viewer");
  other.client.authenticatedUserProfile = {
    ...other.client.authenticatedUserProfile!,
    profileId: fixture.other.id,
  };
  prepareGatewayRecipientProfile(other.client);
  await passive(other.client);
  expect(snapshots(other.socket).at(-1)).toEqual({
    ...expectedSnapshot,
    taskPullRequests: [childReceipt],
    taskPullRequestCount: 1,
  });
  await fixture.seed(child, fixture.other.id, {
    parentSessionKey: sessionKey,
    visibility: "draft",
    updatedAt: 2,
  });
  await fixture.subscriptions.pollNow();
  await vi.waitFor(() =>
    expect(latest()).toEqual({
      ...expectedSnapshot,
      taskPullRequests: [personalReceipt],
      taskPullRequestCount: 1,
    }),
  );
  await fixture.changeReader("grant");
  const delivered = snapshots().length;
  receipt(sessionKey, 3);
  await fixture.subscriptions.pollNow();
  expect(snapshots()).toHaveLength(delivered);
});

it("gives passive rows the PR state an active viewer already verified, without GitHub reads", async () => {
  receipt(sessionKey, 1);
  const phone = fixture.addReader("phone");
  const fetcher = stubOffline("No GitHub allowed for passive rows");
  await passive(phone.client);
  const phoneLatest = () => snapshots(phone.socket).at(-1)?.taskPullRequests?.[0]?.pullRequest;
  expect(phoneLatest()).toBeUndefined();
  fetcher.mockImplementation(async (input) =>
    githubJson(
      pullListItem({
        number: Number(new URL(requestUrl(input)).pathname.split("/").at(-1)),
        state: "closed",
        merged_at: "2026-11-01T00:00:00Z",
        html_url: "https://github.com/example/repository/pull/1",
        base: { repo: { name: "repository", owner: { login: "example" } } },
      }),
    ),
  );
  await fixture.subscribe();
  await fixture.subscriptions.pollNow();
  expect(latest()?.taskPullRequests?.[0]?.pullRequest?.state).toBe("merged");
  const verifiedReads = fetcher.mock.calls.length;
  await vi.waitFor(() => expect(phoneLatest()?.state).toBe("merged"));
  expect(Object.keys(phoneLatest() ?? {}).toSorted()).toEqual([
    "branch",
    "number",
    "owner",
    "repo",
    "state",
    "title",
    "url",
  ]);
  const reconnected = fixture.addReader("phone-reconnected");
  await passive(reconnected.client);
  expect(snapshots(reconnected.socket).at(-1)?.taskPullRequests?.[0]?.pullRequest?.state).toBe(
    "merged",
  );
  await fixture.subscriptions.pollNow();
  expect(fetcher).toHaveBeenCalledTimes(verifiedReads);
});

it("keeps a known cold URL when GitHub metadata fails, and ignores a replaced session lifecycle", async () => {
  receipt(sessionKey, 1);
  stubOffline();
  await fixture.subscribe();
  await fixture.subscriptions.pollNow();
  expect(latest()).toMatchObject({
    status: "unavailable",
    taskPullRequestCount: 1,
    taskPullRequests: [{ url: "https://github.com/example/repository/pull/1" }],
  });
  expect(latest()?.taskPullRequests?.[0]?.pullRequest).toBeUndefined();
  await fixture.seed(sessionKey, fixture.profile.id, {
    sessionId: "replacement",
    lifecycleRevision: "replacement-revision",
    updatedAt: 2,
  });
  await fixture.subscriptions.pollNow();
  await vi.waitFor(() => expect(latest()?.taskPullRequestCount).toBe(0));
});

it("reuses unrestricted task publication lineage selection across connections and isolates interleaved targets", async () => {
  const otherKey = "agent:main:dashboard:interleaved-target";
  const childA = "agent:main:subagent:child-a";
  const childB = "agent:main:subagent:child-b";
  await fixture.seed(childA, fixture.profile.id, {
    sessionId: "child-a-id",
    spawnedBy: sessionKey,
    updatedAt: 2,
  });
  await fixture.seed(otherKey, fixture.profile.id, {
    sessionId: "other-root-id",
    updatedAt: 3,
  });
  await fixture.seed(childB, fixture.profile.id, {
    sessionId: "child-b-id",
    spawnedBy: otherKey,
    updatedAt: 4,
  });
  const projection = getSessionRowProjection(fixture.context)!;
  await projection.ensureMaterialized();
  const rootA = projection.describe({ key: sessionKey, agentId: "main" })!;
  const rootB = projection.describe({ key: otherKey, agentId: "main" })!;

  const selectSpy = vi.spyOn(projection, "selectEntries");
  const watcherA1 = prepareTaskPublicationSessions(projection, rootA, () => undefined);
  const watcherA2 = prepareTaskPublicationSessions(projection, rootA, () => undefined);
  const watcherB1 = prepareTaskPublicationSessions(projection, rootB, () => undefined);
  const watcherB2 = prepareTaskPublicationSessions(projection, rootB, () => undefined);

  expect(watcherA1.sessions.map((entry) => entry.sessionKey)).toEqual(
    [sessionKey, childA].toSorted(),
  );
  expect(watcherA2.sessions).toBe(watcherA1.sessions);
  expect(watcherB1.sessions.map((entry) => entry.sessionKey)).toEqual(
    [otherKey, childB].toSorted(),
  );
  expect(watcherB2.sessions).toBe(watcherB1.sessions);
  // Each root's child lookup should only run once across both connections at the same revision.
  const callsForRootA = selectSpy.mock.calls.filter(
    ([query]) =>
      (query as { parentSessionKey?: { key?: string } }).parentSessionKey?.key === sessionKey,
  );
  const callsForRootB = selectSpy.mock.calls.filter(
    ([query]) =>
      (query as { parentSessionKey?: { key?: string } }).parentSessionKey?.key === otherKey,
  );
  expect(callsForRootA).toHaveLength(1);
  expect(callsForRootB).toHaveLength(1);

  await fixture.seed("agent:main:dashboard:unrelated-bump", fixture.profile.id, {
    parentSessionKey: "agent:main:dashboard",
    sessionId: "unrelated-bump-id",
    updatedAt: 5,
  });
  await projection.ensureMaterialized();
  selectSpy.mockClear();
  watcherA1.assertCurrent();
  watcherB1.assertCurrent();
  watcherA2.assertCurrent();
  watcherB2.assertCurrent();
  expect(
    selectSpy.mock.calls.filter(
      ([query]) =>
        (query as { parentSessionKey?: { key?: string } }).parentSessionKey?.key === sessionKey,
    ),
  ).toHaveLength(1);
  expect(
    selectSpy.mock.calls.filter(
      ([query]) =>
        (query as { parentSessionKey?: { key?: string } }).parentSessionKey?.key === otherKey,
    ),
  ).toHaveLength(1);
});
