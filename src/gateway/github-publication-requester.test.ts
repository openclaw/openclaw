import { createServer, request as httpRequest } from "node:http";
import { registerPublicationCredentialFixture } from "./github-publication-credential.test-helpers.js";

// oxfmt-ignore
import {
    commandResult,
    createTestGitHubPublicationCoordinator,
    githubPublicationTestMocks,
    installGitHubPublicationTestHarness,
} from "./github-publication.test-support.js";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { setRuntimeConfigSnapshot } from "../config/config.js";
import {
  loadSessionEntryReadOnly,
  upsertSessionEntryCore,
} from "../config/sessions/session-accessor.js";
import { GatewayOperatorAccessDeniedError } from "../infra/operator-authority-error.js";
import { encodeGitHubPublicationRequester } from "../state/github-publication-requester.js";
import {
  ensureCanonicalUserProfileForEmail,
  linkCanonicalUserProfileEmail,
  setCanonicalUserProfileRole,
} from "../state/user-profile-writes.js";
import {
  GitHubPublicationRecoveryPendingError,
  GitHubPublicationRequesterUnavailableError,
} from "./github-publication-failure.js";
import { admitGitHubPublicationRequester } from "./github-publication-requester.js";
import {
  createGitHubPublicationRequesterFixture,
  capturePublicationGuest as guestRequester,
  createRequesterPolicyFixture,
  createRequesterPublicationFixture,
  forPublicationBackends as backendCases,
  guestScopes,
  holdWorkerTurn,
  publicationBackends as backends,
  publicationPullRequest as pullRequest,
  publicationGuestEmail as email,
  queueGuestPublication as queueGuest,
  requireVisitorPublicationPolicy,
  resumePublicationFixture,
  startVisitorPublicationFixture,
  withPublicationGuestRole,
} from "./github-publication-requester.test-support.js";
import { invalidateOperatorRolePolicy } from "./operator-role-policy.js";
import { prepareGatewayOperatorRunAuthority } from "./operator-run-authority.js";
import { createSyntheticPluginRuntimeClient } from "./server-plugin-runtime-client.js";
import { createWorkerSessionPlacementStore } from "./worker-environments/placement-store.js";

const mocks = githubPublicationTestMocks();
const checkpoint = vi.hoisted(() => vi.fn());
// mock-isolation: Synthetic checkpoints isolate publication from real repository and session state.
vi.mock("./worker-environments/session-repository-checkpoints.js", () => ({
  withSessionRepositoryPublicationCheckpoint: (...args: unknown[]) => checkpoint(...args),
}));

const fixture = createRequesterPublicationFixture.bind(undefined, checkpoint);
type Fixture = Awaited<ReturnType<typeof fixture>>;
const request = (f: Fixture, key: string, requester = f.guest) =>
  f.coordinator.requestForSessionV2(f.request(key, requester));
const identityChanged = { status: "failed", code: "identity_changed" } as const;
function interceptTransport(
  intercept: (
    argv: string[],
    options: { input?: string } | undefined,
    transport: NonNullable<ReturnType<typeof mocks.runCommand.getMockImplementation>>,
  ) => Promise<ReturnType<typeof commandResult>>,
) {
  const transport = mocks.runCommand.getMockImplementation()!;
  mocks.runCommand.mockImplementation((argv, options) => intercept(argv, options, transport));
}
async function expectResult(
  coordinator: Fixture["coordinator"],
  requestId: string,
  expected: object = { status: "published" },
) {
  expect(await coordinator.readAsync(requestId)).toMatchObject(expected);
}
function expectPending(f: Fixture, requestId: string) {
  const receipt = f.readReceipt(requestId)!;
  expect(["requested", "publishing"]).toContain(receipt.status);
  expect(receipt.error_code).toBeNull();
}
const published = {
  status: "published",
  publisher: { accountId: 42, login: "roboclaw-bot" },
} as const;

describe("shared GitHub publication requester authority", () => {
  installGitHubPublicationTestHarness({
    creatorEmail: email,
    sandbox: "required",
    realWorktree: true,
  });

  it("distinguishes explicit System authority from missing, unclassified, and closed sources", async () => {
    const f = await createRequesterPolicyFixture();
    const { context, session } = f.guestSource;
    const system = await admitGitHubPublicationRequester(session, {
      request: {
        client: createSyntheticPluginRuntimeClient({
          operatorRoleActor: { kind: "system" },
          scopes: ["operator.admin"],
        }),
        context,
      },
    });
    onTestFinished(system.release);
    expect(system.requester.snapshot).toEqual({
      version: 1,
      authenticationSource: "non-member",
      actor: { kind: "system" },
      scopes: ["operator.admin"],
      grant: null,
    });
    for (const [label, client] of [
      ["missing", null],
      ["unknown", createSyntheticPluginRuntimeClient({ scopes: ["operator.admin"] })],
      ["unclassified", { ...f.guestSource.client, internal: undefined }],
    ] as const) {
      await expect(
        admitGitHubPublicationRequester(session, { request: { client, context } }),
        label,
      ).rejects.toThrow(GitHubPublicationRequesterUnavailableError);
    }
    const source = (await prepareGatewayOperatorRunAuthority({
      client: f.guestSource.client,
      context,
    }))!;
    source.release();
    await expect(
      admitGitHubPublicationRequester(session, {
        request: {
          client: {
            ...f.guestSource.client,
            internal: {
              ...f.guestSource.client.internal,
              operatorRunAuthority: source.authority,
            },
          },
          context,
        },
      }),
    ).rejects.toThrow("Operator execution ended.");
    expect(f.externalWrites).toEqual([]);
  });

  it("restores task publication under the original scope ceiling and exact parent lifecycle", async () => {
    const f = await createRequesterPolicyFixture();
    const parent = f.guestSource.session;
    const entry = loadSessionEntryReadOnly(parent)!;
    const source = { agentId: parent.agentId, sessionKey: "agent:main:publication:source" };
    await upsertSessionEntryCore(source, {
      sessionId: "publication-source",
      updatedAt: 1,
      createdActor: entry.createdActor,
      owner: entry.owner,
      parentSessionKey: parent.sessionKey,
    });
    const origin = {
      ...parent,
      sessionId: entry.sessionId,
      lifecycleRevision: entry.lifecycleRevision ?? null,
      runId: "publication-parent-run",
    };
    const transferred = await admitGitHubPublicationRequester(source, {
      transfer: f.guest,
      origin,
      getCommittedRuntimeConfig: f.guestSource.context.getCommittedRuntimeConfig,
    });
    onTestFinished(transferred.release);
    expect(transferred.requester.snapshot).toEqual({ ...f.guest.snapshot, origin });
    expect(transferred.requester.assertCurrent).not.toThrow();
    const restored = await admitGitHubPublicationRequester(source, {
      stored: JSON.stringify(transferred.requester.snapshot),
      getCommittedRuntimeConfig: f.guestSource.context.getCommittedRuntimeConfig,
    });
    onTestFinished(restored.release);
    f.guestSource.release();
    expect(transferred.requester.assertCurrent).toThrow(GitHubPublicationRequesterUnavailableError);
    expect(restored.requester.assertCurrent).not.toThrow();
    await upsertSessionEntryCore(parent, { ...entry, lifecycleRevision: "parent-reset" });
    expect(restored.requester.assertCurrent).toThrow(GitHubPublicationRecoveryPendingError);
    await expect(
      admitGitHubPublicationRequester(source, {
        stored: JSON.stringify(transferred.requester.snapshot),
        getCommittedRuntimeConfig: f.guestSource.context.getCommittedRuntimeConfig,
      }),
    ).rejects.toThrow(GitHubPublicationRequesterUnavailableError);
    expect(f.externalWrites).toEqual([]);
  });

  it("refuses task publication for a different parent or another creator's source", async () => {
    const f = await createRequesterPolicyFixture();
    const parent = f.guestSource.session;
    const entry = loadSessionEntryReadOnly(parent)!;
    const source = { agentId: parent.agentId, sessionKey: "agent:main:publication:other-source" };
    await upsertSessionEntryCore(source, {
      sessionId: "other-publication-source",
      updatedAt: 1,
      createdActor: { type: "human", source: "profile", id: f.maintainerProfile },
    });
    const origin = {
      ...parent,
      sessionId: entry.sessionId,
      lifecycleRevision: entry.lifecycleRevision ?? null,
    };
    for (const target of [
      { ...origin, sessionKey: "agent:main:unrelated-parent" },
      { ...origin, sessionId: "another-parent-incarnation" },
      origin,
    ]) {
      await expect(
        admitGitHubPublicationRequester(source, {
          transfer: f.guest,
          origin: target,
          getCommittedRuntimeConfig: f.guestSource.context.getCommittedRuntimeConfig,
        }),
      ).rejects.toThrow(GitHubPublicationRequesterUnavailableError);
    }
    expect(f.externalWrites).toEqual([]);
  });

  it("settles revoked repository requests while waiting for the first checkpoint", async () => {
    const f = await fixture("repository", undefined, { initialCheckpoint: false });
    const accepted = await request(f, "revoked-before-checkpoint");
    expect(accepted.status).toBe("requested");
    await f.revoke();
    const restarted = createTestGitHubPublicationCoordinator({ placements: f.placements });
    await restarted.resumeSessionRequests();
    await expectResult(restarted, accepted.requestId, identityChanged);
    expect(f.externalWrites).toEqual([]);
  });

  it("persists the accepted request's narrower scope ceiling from an inherited maintainer source", async () => {
    const f = await fixture("local");
    await setCanonicalUserProfileRole(f.guestProfile, "maintainer");
    invalidateOperatorRolePolicy(f.guestProfile);
    const { client, context, session } = await createGitHubPublicationRequesterFixture({
      profileId: f.guestProfile,
      scopes: ["operator.admin"],
      ...f.guestSource.session,
    });
    const source = (await prepareGatewayOperatorRunAuthority({ client, context }))!;
    onTestFinished(source.release);
    const captured = await admitGitHubPublicationRequester(session, {
      request: {
        client: {
          ...client,
          connect: { ...client.connect, scopes: guestScopes },
          internal: { ...client.internal, operatorRunAuthority: source.authority },
        },
        context,
      },
    });
    onTestFinished(captured.release);
    expect(source.authority.scopes).toEqual(["operator.admin"]);
    expect(captured.requester.snapshot.scopes).toEqual(guestScopes);
    const claim = await holdWorkerTurn(f);
    const accepted = await request(f, "narrow-requester", captured.requester);
    const stored = f.readRequester(accepted.requestId);
    expect(stored).toEqual({
      version: 1,
      authenticationSource: "non-member",
      actor: { kind: "operator", profileId: f.guestProfile },
      scopes: guestScopes,
      grant: null,
    });
    captured.release();
    source.release();
    await f.placements.releaseTurn(claim);
    const restarted = await resumePublicationFixture(f);
    await expectResult(restarted, accepted.requestId);
    expect(f.readRequester(accepted.requestId)).toEqual(stored);
    expect(f.publishedTitles).toEqual(["narrow-requester"]);
  });

  it.each(backends)(
    "defers a grant-free %s request when its newly required policy is unavailable",
    async (backend) => {
      const f = await fixture(backend);
      const claim = await holdWorkerTurn(f);
      const guest = await request(f, "before-policy");
      const original = f.readRequester(guest.requestId);
      expect(original).toEqual(f.guest.snapshot);
      expect(original?.grant).toBeNull();
      expect(guest.status).toBe("requested");
      const beforePolicy = structuredClone(f.config);
      requireVisitorPublicationPolicy(f);
      await f.placements.releaseTurn(claim);
      f.guestSource.release();
      const restarted = f.restart();
      await expect(restarted.resumeSessionRequests()).rejects.toBeInstanceOf(AggregateError);
      expectPending(f, guest.requestId);
      expect(f.readRequester(guest.requestId)).toEqual(original);
      setRuntimeConfigSnapshot(beforePolicy);
      await restarted.resumeSessionRequests();
      await expectResult(restarted, guest.requestId);
      expect(f.publishedTitles).toEqual(["before-policy"]);
    },
  );

  it("captures and resumes from committed config while a tentative restriction is pending", async () => {
    const f = await fixture("local");
    let committed = f.config;
    const restricted = withPublicationGuestRole(f.config, { scopes: [] });
    const getCommittedRuntimeConfig = () => committed;
    const caller = await createGitHubPublicationRequesterFixture({
      profileId: f.guestProfile,
      scopes: guestScopes,
      ...f.guestSource.session,
      getCommittedRuntimeConfig,
    });
    setRuntimeConfigSnapshot(restricted);
    const captured = await admitGitHubPublicationRequester(caller.session, { request: caller });
    onTestFinished(captured.release);
    const { requester } = captured;
    const runner = createTestGitHubPublicationCoordinator({
      placements: f.placements,
      getCommittedRuntimeConfig,
    });
    const claim = await holdWorkerTurn(f);
    const tentative = await runner.requestForSessionV2(f.request("tentative-config", requester));
    expect(tentative.status).toBe("requested");
    await f.placements.releaseTurn(claim);
    await runner.resumeSessionRequests();
    await expectResult(runner, tentative.requestId);
    const later = await runner.requestForSessionV2(f.request("committed-config", requester));
    expect(later.status).toBe("requested");
    committed = restricted;
    await runner.resumeSessionRequests();
    await expectResult(runner, later.requestId, identityChanged);
    expect(f.readRequester(later.requestId)).toEqual(requester.snapshot);
    expect(f.publishedTitles).toEqual(["tentative-config"]);
  });

  it.each(backendCases(["policy unavailable", "alias restored"] as const))(
    "finishes admitted $backend publication after $change during a preparation read",
    async ({ backend, change }) => {
      const f = await fixture(backend);
      await linkCanonicalUserProfileEmail("publication-secondary@example.test", f.guestProfile);
      const other = await ensureCanonicalUserProfileForEmail(
        "publication-alias-recipient@example.test",
      );
      const visitors = await startVisitorPublicationFixture(f);
      const availability: { restore?: () => void; reached: boolean } = { reached: false };
      try {
        const { original, claim, queued: accepted } = await queueGuest(f, "policy-readiness");
        await f.placements.releaseTurn(claim);
        original.release();
        const prepare = mocks.prepareIdentity.getMockImplementation()!;
        mocks.prepareIdentity.mockImplementationOnce(async (...args) => {
          const identity = await prepare(...args);
          if (change === "policy unavailable") {
            availability.restore = visitors.suspendRegistry();
          } else {
            await linkCanonicalUserProfileEmail(email, other.id);
            await linkCanonicalUserProfileEmail(email, f.guestProfile);
          }
          availability.reached = true;
          return identity;
        });
        const restarted = f.restart();
        await restarted.resumeSessionRequests();
        expect(availability.reached).toBe(true);
        await expectResult(restarted, accepted.requestId, published);
        expect(f.readRequester(accepted.requestId)).toEqual(original.requester.snapshot);
        expect(f.publishedTitles).toEqual(["policy-readiness"]);
      } finally {
        availability.restore?.();
        await visitors.close();
      }
    },
  );

  it.each(backendCases(["direct", "orphaned-claim", "accepted-claim"] as const))(
    "keeps the original requester on $backend $change publication",
    async ({ backend, change }) => {
      const f = await fixture(backend);
      const claim = await holdWorkerTurn(f);
      const guestInput = f.request("guest-publication", f.guest);
      const guest =
        change === "direct"
          ? await f.coordinator.requestForSessionV2(guestInput)
          : await f.coordinator.requestForClaimV2({ ...guestInput, claim });
      const maintainer = await request(f, "maintainer-publication", f.maintainer);
      expect([guest.status, maintainer.status]).toEqual(["requested", "requested"]);
      expect(f.externalWrites).toEqual([]);

      if (change === "accepted-claim") {
        await f.placements.markWorkspaceResultPending(claim);
        await f.coordinator.prepareClaimWorkspace(claim);
        await f.placements.acceptWorkspaceResult(claim);
        await f.placements.completeWorkspaceResultAndReleaseTurn(claim);
        await f.coordinator.deferOrphanedRequestsAsync();
        await f.revoke();
        await f.coordinator.resumeSessionRequests();
      } else {
        await f.placements.releaseTurn(claim);
        await f.coordinator.deferOrphanedRequestsAsync();
        await f.revoke();
        await f.restart().resumeSessionRequests();
      }

      await expectResult(f.coordinator, guest.requestId, { status: "failed" });
      await expectResult(f.coordinator, maintainer.requestId, published);
      expect(f.publishedTitles).toEqual(["maintainer-publication"]);
    },
  );

  it.each(backends)(
    "does not rebind a %s receipt when a different operator replays its key",
    async (backend) => {
      const f = await fixture(backend);
      await holdWorkerTurn(f);
      const input = f.request("immutable-requester", f.guest);
      const accepted = await f.coordinator.requestForSessionV2(input);
      const stored = f.readRequester(accepted.requestId);
      expect(stored).toEqual(f.guest.snapshot);
      await expect(
        f.coordinator.requestForSessionV2({ ...input, requester: f.maintainer }),
      ).rejects.toThrow(
        backend === "local"
          ? "GitHub publication requester changed; use a new idempotency key."
          : "GitHub publication idempotency key was reused by a different requester.",
      );
      expect(f.readRequester(accepted.requestId)).toEqual(stored);
      expect(f.externalWrites).toEqual([]);
    },
  );

  it.each(["renewal", "revoke", "expiry"] as const)(
    "uses current Visitor access for queued work after %s and restart",
    async (ending) => {
      const f = await fixture("repository");
      const visitors = await startVisitorPublicationFixture(f);
      try {
        const first = (await visitors.store.lookup(email))!;
        const original = await guestRequester(f);
        const claim = await holdWorkerTurn(f);
        if (ending === "renewal") {
          expect(original.requester.snapshot.grant).toMatchObject({
            pluginId: "visitor-access",
            grantId: first.grantId,
          });
          const accepted = await request(f, "visitor-renewal", original.requester);
          await visitors.execute("visitor_invite", { email, days: 2 });
          const renewed = (await visitors.store.lookup(email))!;
          expect(renewed.grantId).toBe(first.grantId);
          expect(renewed.expiresAt!).toBeGreaterThan(first.expiresAt!);
          expect(original.requester.assertCurrent).not.toThrow();
          await f.placements.releaseTurn(claim);
          original.release();
          await visitors.reopen();
          expect(await visitors.store.lookup(email)).toEqual(renewed);
          const restarted = f.restart();
          await expect(restarted.resumeSessionRequests()).rejects.toBeInstanceOf(AggregateError);
          expectPending(f, accepted.requestId);
          expect(f.readRequester(accepted.requestId)).toEqual(original.requester.snapshot);
          expect(f.externalWrites).toEqual([]);
          await visitors.start();
          await restarted.resumeSessionRequests();
          await expectResult(restarted, accepted.requestId, published);
          expect(f.publishedTitles).toEqual(["visitor-renewal"]);
          expect(f.readRequester(accepted.requestId)).toEqual(original.requester.snapshot);
          return;
        }
        const input = f.request("ended-visitor-grant", original.requester);
        const ended = await f.coordinator.requestForSessionV2(input);
        const staff = await request(f, "independent-maintainer", f.maintainer);
        if (ending === "revoke") {
          await visitors.execute("visitor_revoke", { email });
          expect(await visitors.store.lookup(email)).toBeUndefined();
        } else {
          vi.useFakeTimers({ toFake: ["Date"] });
          vi.setSystemTime(first.expiresAt!);
        }
        expect(original.requester.assertCurrent).not.toThrow();
        await visitors.execute("visitor_invite", { email, days: 2 });
        const replacement = (await visitors.store.lookup(email))!;
        expect(replacement.grantId).not.toBe(first.grantId);
        vi.useRealTimers();
        const reinvited = await guestRequester(f);
        expect(reinvited.requester.snapshot.grant).toMatchObject({
          pluginId: "visitor-access",
          grantId: replacement.grantId,
        });
        await expect(
          f.coordinator.requestForSessionV2({ ...input, requester: reinvited.requester }),
        ).rejects.toThrow(
          "GitHub publication idempotency key was reused by a different requester.",
        );
        await setCanonicalUserProfileRole(f.guestProfile, "maintainer");
        invalidateOperatorRolePolicy(f.guestProfile);
        expect(original.requester.assertCurrent).not.toThrow();
        await f.placements.releaseTurn(claim);
        original.release();
        reinvited.release();
        await visitors.reopen();
        await visitors.start();
        const restarted = await resumePublicationFixture(f);
        await expectResult(restarted, ended.requestId, identityChanged);
        expect(f.readRequester(ended.requestId)).toEqual(original.requester.snapshot);
        await expectResult(restarted, staff.requestId, published);
        expect(f.publishedTitles).toEqual(["independent-maintainer"]);
      } finally {
        vi.useRealTimers();
        await visitors.close();
      }
    },
  );

  it.each([
    { backend: "local", change: "ingress released", key: "active-guest" },
    { backend: "repository", change: "ingress released", key: "active-guest" },
    { backend: "local", change: "identity merged", key: "merged-requester" },
    { backend: "local", change: "requester missing", key: "legacy-request" },
    { backend: "repository", change: "requester missing", key: "legacy-request" },
  ] as const)(
    "restores the original $backend requester after $change",
    async ({ backend, change, key }) => {
      const f = await fixture(backend);
      if (change === "ingress released") {
        expect(f.guestSource.client.internal?.operatorAccessAuthority).toBeNull();
        expect(f.guest.snapshot).toEqual({
          version: 1,
          authenticationSource: "non-member",
          actor: { kind: "operator", profileId: f.guestProfile },
          scopes: guestScopes,
          grant: null,
        });
      }
      const claim = await holdWorkerTurn(f);
      const accepted = await request(f, key);
      if (change === "ingress released") {
        expect(accepted.status).toBe("requested");
        expect(f.readRequester(accepted.requestId)).toEqual(f.guest.snapshot);
        f.guestSource.release();
        expect(f.guest.assertCurrent).toThrow(GitHubPublicationRequesterUnavailableError);
      } else if (change === "identity merged") {
        await linkCanonicalUserProfileEmail(email, f.maintainerProfile);
      } else {
        f.removeRequesterSnapshot(accepted.requestId);
      }
      await f.placements.releaseTurn(claim);
      const restarted = await resumePublicationFixture(f);
      if (change === "ingress released") {
        await expectResult(restarted, accepted.requestId, published);
        expect(f.publishedTitles).toEqual([key]);
      } else {
        await expectResult(restarted, accepted.requestId, { status: "failed" });
        expect(f.externalWrites).toEqual([]);
        if (change === "requester missing") {
          const fresh = await request(f, "fresh-request", f.maintainer);
          expect(fresh.status).toBe(backend === "local" ? "requested" : "published");
          await f.coordinator.resumeSessionRequests();
          await expectResult(f.coordinator, fresh.requestId);
          expect(f.publishedTitles).toEqual(["fresh-request"]);
        }
      }
    },
  );

  it.each(backendCases(["push", "pull_request"] as const))(
    "retains an accepted $backend $change response when its requester is revoked in flight",
    async ({ backend, change: effect }) => {
      const f = await fixture(backend);
      const local = f.local;
      interceptTransport(async (argv, options, transport) => {
        const result = await transport(argv, options);
        if (
          effect === "push"
            ? argv.includes("push") || argv.includes("graphql")
            : argv.includes("POST") && argv.some((arg) => arg.endsWith("/pulls"))
        ) {
          await f.revoke();
        }
        return result;
      });
      const result = await request(f, "late-pr-response");
      const receipt = f.readReceipt(result.requestId)!;
      expect(result.status).toBe("published");
      expect(receipt.pull_request_url).toBe(pullRequest({}, backend).url);
      const writes = [...f.externalWrites];
      const acceptedEffects = local && [...local.effects];
      await f.restart().resumeSessionRequests();
      expect(f.externalWrites).toEqual(writes);
      if (local) {
        expect(local.effects).toEqual(acceptedEffects);
        expect(local.effects).toEqual(["push", "pull_request"]);
      }
      expect(f.publishedTitles).toEqual(["late-pr-response"]);
    },
  );

  it.each(backends)(
    "preserves terminal %s receipts after removal of legacy requester metadata",
    async (backend) => {
      const f = await fixture(backend);
      const publication = await f.coordinator.requestForSessionV2(f.request("complete", f.guest));
      expect(publication.status).toBe("published");
      const writes = [...f.externalWrites];
      f.removeRequesterSnapshot(publication.requestId);
      await f.revoke();
      const restarted = await resumePublicationFixture(f);
      expect(await restarted.readAsync(publication.requestId)).toEqual(publication);
      expect(f.externalWrites).toEqual(writes);
    },
  );

  it("refuses a guest who neither created the session nor holds operator.write", async () => {
    const f = await createRequesterPolicyFixture();
    const other = await ensureCanonicalUserProfileForEmail("publication-other-guest@example.test");
    await expect(
      createGitHubPublicationRequesterFixture({
        profileId: other.id,
        scopes: guestScopes,
        ...f.guestSource.session,
      }),
    ).rejects.toThrow(GitHubPublicationRequesterUnavailableError);
    expect(f.maintainer.snapshot.actor).toEqual({
      kind: "operator",
      profileId: f.maintainerProfile,
    });
    expect(f.externalWrites).toEqual([]);
  });

  it("admits a stored requester row in the format main writes", async () => {
    const f = await createRequesterPolicyFixture();
    const stored = `{"version":1,"actor":{"kind":"operator","profileId":"${f.guestProfile}"},"scopes":["operator.sessions.read","operator.sessions.write"],"authenticationSource":"non-member","grant":null}`;
    const admitted = await admitGitHubPublicationRequester(f.guestSource.session, {
      stored,
      getCommittedRuntimeConfig: f.guestSource.context.getCommittedRuntimeConfig,
    });
    onTestFinished(admitted.release);
    expect(encodeGitHubPublicationRequester(admitted.requester.snapshot)).toBe(stored);
    expect(admitted.requester.assertCurrent).not.toThrow();
  });

  it.each(["system-configured", "agent-override"] as const)(
    "publishes for an admitted guest under the %s publisher",
    async (source) => {
      const f = await fixture("local");
      const identity = await mocks.prepareIdentity.getMockImplementation()!();
      mocks.prepareIdentity.mockResolvedValue({ ...identity, source });
      const result = await request(f, `publisher-${source}`);
      expect(result).toMatchObject({ status: "published", publisher: { source } });
      expect(f.publishedTitles).toEqual([`publisher-${source}`]);
    },
  );

  it.each(["routing refresh", "cancellation"] as const)(
    "keeps started publication on its admitted invocation after %s",
    async (change) => {
      const f = await fixture("local");
      const stop = new AbortController();
      const admitted = await admitGitHubPublicationRequester(f.guestSource.session, {
        request: {
          client: f.guestSource.client,
          context: f.guestSource.context,
          signal: stop.signal,
        },
      });
      onTestFinished(admitted.release);
      const before = loadSessionEntryReadOnly(f.guestSource.session)!;
      let changed = false;
      interceptTransport(async (argv, options, transport) => {
        const result = await transport(argv, options);
        if (argv.includes("push")) {
          changed = true;
          if (change === "routing refresh") {
            expect(f.config.session?.mainKey).toBeUndefined();
            setRuntimeConfigSnapshot({
              ...f.config,
              session: { ...f.config.session, mainKey: "main" },
            });
            expect(admitted.requester.assertCurrent).toThrow(GitHubPublicationRecoveryPendingError);
            expect(admitted.requester.assertInvocationCurrent).not.toThrow();
            const fresh = await guestRequester(f);
            expect(fresh.requester.snapshot.actor).toEqual(admitted.requester.snapshot.actor);
            expect(fresh.requester.snapshot.scopes).toEqual(admitted.requester.snapshot.scopes);
            expect(fresh.requester.assertCurrent).not.toThrow();
            expect(loadSessionEntryReadOnly(f.guestSource.session)).toMatchObject({
              sessionId: before.sessionId,
              createdActor: before.createdActor,
              worktree: before.worktree,
            });
          } else {
            stop.abort(new Error("The admitted publication was stopped"));
            expect(admitted.requester.signal.aborted).toBe(true);
          }
        }
        return result;
      });
      const result = await request(f, "admitted-invocation", admitted.requester).catch(
        (error: unknown) => ({
          error: String(error),
        }),
      );
      expect(changed).toBe(true);
      expect(result, JSON.stringify({ result, effects: f.local!.effects })).toMatchObject(
        change === "routing refresh" ? published : identityChanged,
      );
      expect(f.local!.effects).toEqual(
        change === "routing refresh" ? ["push", "pull_request"] : ["push"],
      );
      expect(f.publishedTitles).toEqual(
        change === "routing refresh" ? ["admitted-invocation"] : [],
      );
    },
  );

  it("finishes a started request after revocation and refuses the next request", async () => {
    const f = await fixture("local");
    interceptTransport(async (argv, options, transport) => {
      if (argv.includes("push")) {
        await f.revoke();
      }
      return await transport(argv, options);
    });
    expect(await request(f, "started-before-revocation")).toMatchObject(published);
    expect(f.guest.assertCurrent).not.toThrow();
    expect(f.guest.assertInvocationCurrent).not.toThrow();
    await expect(guestRequester(f)).rejects.toThrow(GatewayOperatorAccessDeniedError);
    expect(f.publishedTitles).toEqual(["started-before-revocation"]);
  });

  it.each(["allowed", "revoked", "reassigned"] as const)(
    "qualifies credential-before-network authority with real owners: %s",
    async (scenario) => {
      const f = await createRequesterPolicyFixture();
      const identity = { ...f.session, agentId: "main" };
      const placements = createWorkerSessionPlacementStore({ database: f.database });
      const events: string[] = [];
      const synthetic = registerPublicationCredentialFixture(f, events);
      const server = createServer((req, res) => {
        events.push("network");
        expect(req.headers.authorization).toBe("Bearer " + synthetic);
        res.end("ok");
      });
      await new Promise<void>((resolve) => {
        server.listen(0, "127.0.0.1", resolve);
      });
      const address = server.address();
      if (!address || typeof address === "string") {
        throw new Error("Missing loopback address");
      }

      try {
        if (scenario === "revoked") {
          await f.revoke();
          await expect(
            admitGitHubPublicationRequester(f.guestSource.session, {
              stored: encodeGitHubPublicationRequester(f.guest.snapshot),
              getCommittedRuntimeConfig: f.guestSource.context.getCommittedRuntimeConfig,
            }),
          ).rejects.toBeInstanceOf(GitHubPublicationRequesterUnavailableError);
        }
        if (scenario === "reassigned") {
          await placements.startDispatch({ ...identity, agentId: "other-agent" });
        }
        const run = placements.withRepositoryWorkspaceReservation(
          identity,
          async (assertPlacementCurrent) => {
            events.push("placement-admitted");
            const read = f.guest.prepareDispatchCredential!({
              sessionId: identity.sessionId,
              requestDigest: "local-proof",
              assertCurrent: assertPlacementCurrent,
            });
            expect(read).toBeTypeOf("function");
            const credential = await read!({});
            await new Promise<void>((resolve, reject) => {
              const req = httpRequest(
                {
                  host: "127.0.0.1",
                  port: address.port,
                  headers: { authorization: "Bearer " + credential },
                },
                (res) => {
                  res.resume();
                  res.on("end", resolve);
                },
              );
              req.setTimeout(5000, () => req.destroy(new Error("Loopback sink timed out")));
              req.on("error", reject);
              req.end();
            });
          },
        );
        if (scenario !== "reassigned") {
          await run;
          expect(events).toEqual([
            "placement-admitted",
            "integration-admitted",
            "credential",
            "network",
          ]);
        } else {
          await expect(run).rejects.toThrow("workspace placement identity changed");
          expect(events).not.toContain("credential");
          expect(events).not.toContain("network");
          expect(events).not.toContain("integration-admitted");
        }
      } finally {
        await new Promise<void>((resolve, reject) => {
          server.close((error) => {
            if (error) {
              reject(error);
            } else {
              resolve();
            }
          });
        });
      }
    },
  );
});
