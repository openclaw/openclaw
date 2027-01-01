// oxfmt-ignore
import { installGitHubPublicationTestHarness } from "./github-publication.test-support.js";
import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { setRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import {
  decodeGitHubPublicationRequester,
  encodeGitHubPublicationRequester,
} from "../state/github-publication-requester.js";
import { prepareUserProfileCatalog } from "../state/user-profile-list.js";
import {
  ensureCanonicalUserProfileForOpenClawIdIdentity,
  mergeCanonicalUserProfiles,
  setCanonicalUserProfileRole,
} from "../state/user-profile-writes.js";
import {
  GitHubPublicationRecoveryPendingError,
  GitHubPublicationRequesterUnavailableError,
} from "./github-publication-failure.js";
import { admitGitHubPublicationRequester } from "./github-publication-requester.js";
import {
  createGitHubPublicationRequesterFixture,
  createRequesterPublicationFixture,
  holdWorkerTurn,
  forPublicationBackends,
} from "./github-publication-requester.test-support.js";
import {
  guardBrowserChannel,
  isOpenClawIdTunnelPrincipalCurrent,
  setOpenClawIdTunnelPrincipalLookup,
  type OpenClawIdTunnelPrincipal,
  type ScheduledOwnerLookup,
} from "./openclaw-id/tunnel-principal.js";
import { GatewayOperatorAccessUnavailableError } from "./operator-access-policy.js";

const checkpoint = vi.hoisted(() => vi.fn());
// mock-isolation: Repository checkpoints are external worker I/O; requester policy and storage are real.
vi.mock("./worker-environments/session-repository-checkpoints.js", () => ({
  withSessionRepositoryPublicationCheckpoint: (...args: unknown[]) => checkpoint(...args),
}));

const principal: OpenClawIdTunnelPrincipal = {
  kind: "member",
  peerKey: `iroh:${"ab".repeat(32)}`,
  accountId: "publication-member",
  role: "maintainer",
  authority: { clawId: "publication-claw", rootPub: "publication-root", listedSeq: 1 },
};

const ownerPrincipal: OpenClawIdTunnelPrincipal = {
  kind: "owner",
  peerKey: `iroh:${"cd".repeat(32)}`,
  authority: {
    clawId: "publication-claw",
    rootPub: "publication-root",
    listedSeq: 1,
    ownerDevice: "publication-owner-device",
  },
};

afterEach(() => setOpenClawIdTunnelPrincipalLookup(undefined));

it("refuses unattested membership and member-attributed System publication snapshots", () => {
  const snapshot = {
    version: 1,
    actor: { kind: "operator", profileId: "profile" },
    scopes: ["operator.admin"],
    grant: null,
    openclawIdPrincipal: principal,
    authenticationSource: "openclaw-id-member",
  };
  expect(decodeGitHubPublicationRequester(JSON.stringify(snapshot))).toMatchObject({
    openclawIdPrincipal: principal,
  });
  expect(
    decodeGitHubPublicationRequester(
      JSON.stringify({ ...snapshot, openclawIdPrincipal: { ...principal, authority: undefined } }),
    ),
  ).toBeUndefined();
  for (const invalid of [
    { ...snapshot, openclawIdPrincipal: undefined },
    { ...snapshot, authenticationSource: "non-member" },
  ]) {
    expect(decodeGitHubPublicationRequester(JSON.stringify(invalid))).toBeUndefined();
  }
  expect(
    decodeGitHubPublicationRequester(JSON.stringify({ ...snapshot, actor: { kind: "system" } })),
  ).toBeUndefined();
});

it("keeps stored requester records from before participation byte-identical", () => {
  for (const stored of [
    '{"version":1,"actor":{"kind":"operator","profileId":"profile"},"scopes":["operator.write"],"grant":null}',
    '{"version":1,"actor":{"kind":"system"},"scopes":[],"grant":null}',
    '{"version":1,"actor":{"kind":"operator","profileId":"profile"},"scopes":["operator.write"],"grant":null,"origin":{"agentId":"main","sessionKey":"agent:main:main","sessionId":"session","lifecycleRevision":null,"runId":"run"}}',
  ]) {
    const decoded = expectDefined(decodeGitHubPublicationRequester(stored), stored);
    expect(decoded).not.toHaveProperty("participation");
    expect(encodeGitHubPublicationRequester(decoded)).toBe(stored);
  }
});

describe("member publication authority", () => {
  installGitHubPublicationTestHarness({
    creatorEmail: "publication-guest@example.test",
    sandbox: "required",
    realWorktree: true,
  });
  beforeEach(async () => {
    onTestFinished((await prepareUserProfileCatalog()).release);
  });

  it.each(
    (["allowed", "removed", "downgraded", "policy required"] as const).flatMap((change) =>
      ["recorded-source", "principal-only"].map((format) => ({ change, format })),
    ),
  )(
    "uses the canonical profile role and current membership on queued publication ($change, $format)",
    async ({ change, format }) => {
      const f = await createRequesterPublicationFixture(checkpoint, "repository");
      const linked = await ensureCanonicalUserProfileForOpenClawIdIdentity({
        accountId: "publication-member",
      });
      await mergeCanonicalUserProfiles(linked.id, f.guestProfile);
      await setCanonicalUserProfileRole(f.guestProfile, "maintainer");
      setOpenClawIdTunnelPrincipalLookup(() => principal);
      const captured = await createGitHubPublicationRequesterFixture({
        profileId: f.guestProfile,
        scopes: ["operator.admin"],
        ...f.guestSource.session,
        openclawIdPrincipal: principal,
      });
      expect(captured.requester.snapshot.actor).toEqual({
        kind: "operator",
        profileId: f.guestProfile,
      });
      expect(captured.requester.snapshot).toMatchObject({
        authenticationSource: "openclaw-id-member",
        openclawIdPrincipal: principal,
      });
      expect(Object.isFrozen(captured.requester.snapshot.openclawIdPrincipal)).toBe(true);
      expect(Object.isFrozen(captured.requester.snapshot.openclawIdPrincipal?.authority)).toBe(
        true,
      );
      const acceptedSnapshot = {
        ...captured.requester.snapshot,
        authenticationSource:
          format === "principal-only"
            ? undefined
            : captured.requester.snapshot.authenticationSource,
      };
      const json = encodeGitHubPublicationRequester(acceptedSnapshot);
      expect(decodeGitHubPublicationRequester(json)).toEqual(acceptedSnapshot);
      const restored = await admitGitHubPublicationRequester(f.guestSource.session, {
        stored: json,
        getCommittedRuntimeConfig: f.guestSource.context.getCommittedRuntimeConfig,
      });
      onTestFinished(restored.release);
      const claim = await holdWorkerTurn(f);
      const accepted = await f.coordinator.requestForSessionV2(
        f.request("member-publication", captured.requester),
      );
      expect(accepted.status).toBe("requested");
      f.replaceRequesterSnapshot(accepted.requestId, json);
      expect(
        await f.coordinator.requestForSessionV2(
          f.request("member-publication", captured.requester),
        ),
      ).toMatchObject({ requestId: accepted.requestId });
      expect(f.readRequester(accepted.requestId)).toEqual(acceptedSnapshot);
      captured.release();
      expect(restored.requester.assertCurrent).not.toThrow();
      if (change === "removed") {
        setOpenClawIdTunnelPrincipalLookup(() => undefined);
      } else if (change !== "allowed") {
        const next = structuredClone(f.config);
        const role = next.gateway!.roles!.definitions.maintainer!;
        if (change === "downgraded") {
          role.scopes = ["operator.read"];
        } else {
          role.accessPolicyPlugin = "member-policy";
        }
        setRuntimeConfigSnapshot(next);
      }
      if (change !== "allowed") {
        expect(restored.requester.assertCurrent).not.toThrow();
        await expect(
          admitGitHubPublicationRequester(f.guestSource.session, {
            stored: json,
            getCommittedRuntimeConfig: f.guestSource.context.getCommittedRuntimeConfig,
          }),
        ).rejects.toThrow(
          change === "policy required"
            ? GatewayOperatorAccessUnavailableError
            : GitHubPublicationRequesterUnavailableError,
        );
      }
      await f.placements.releaseTurn(claim);
      const restarted = f.restart();
      if (change === "policy required") {
        await expect(restarted.resumeSessionRequests()).rejects.toBeInstanceOf(AggregateError);
      } else {
        await restarted.resumeSessionRequests();
      }
      expect(await restarted.readAsync(accepted.requestId)).toMatchObject(
        change === "allowed"
          ? { status: "published" }
          : change === "policy required"
            ? { status: "requested" }
            : { status: "failed", code: "identity_changed" },
      );
      expect(f.publishedTitles).toEqual(change === "allowed" ? ["member-publication"] : []);
      if (change !== "allowed") {
        expect(f.externalWrites).toEqual([]);
      }
    },
  );
  it.each(forPublicationBackends(["member", "linked owner", "nonmember"] as const))(
    "rechecks parent-format $change provenance at recovery, not during admitted work ($backend)",
    async ({ backend, change }) => {
      const f = await createRequesterPublicationFixture(checkpoint, backend);
      const config = structuredClone(f.config);
      delete config.gateway!.roles!.default;
      setRuntimeConfigSnapshot(config);
      await setCanonicalUserProfileRole(f.guestProfile, "maintainer");
      if (change === "linked owner") {
        setOpenClawIdTunnelPrincipalLookup(() => ownerPrincipal);
      }
      const captured = await createGitHubPublicationRequesterFixture({
        profileId: f.guestProfile,
        scopes: ["operator.admin"],
        ...f.guestSource.session,
        openclawIdPrincipal: change === "linked owner" ? ownerPrincipal : undefined,
      });
      const currentJson = encodeGitHubPublicationRequester(captured.requester.snapshot);
      expect(decodeGitHubPublicationRequester(currentJson)).toEqual(captured.requester.snapshot);
      expect(captured.requester.snapshot.authenticationSource).toBe("non-member");
      const json = JSON.stringify({
        version: 1,
        actor: { kind: "operator", profileId: f.guestProfile },
        scopes: ["operator.admin"],
        grant: null,
      });
      const restored = await admitGitHubPublicationRequester(f.guestSource.session, {
        stored: json,
        getCommittedRuntimeConfig: f.guestSource.context.getCommittedRuntimeConfig,
      });
      onTestFinished(restored.release);
      const claim = await holdWorkerTurn(f);
      const accepted = await f.coordinator.requestForSessionV2(
        f.request("historical-publication", captured.requester),
      );
      expect(accepted.status).toBe("requested");
      f.replaceRequesterSnapshot(accepted.requestId, json);
      if (change !== "nonmember") {
        const linked = await ensureCanonicalUserProfileForOpenClawIdIdentity({
          accountId: change === "member" ? principal.accountId : "publication-owner",
        });
        await mergeCanonicalUserProfiles(linked.id, f.guestProfile);
        if (change === "member") {
          setOpenClawIdTunnelPrincipalLookup(undefined);
        }
        const knownNonmember = await admitGitHubPublicationRequester(f.guestSource.session, {
          stored: currentJson,
          getCommittedRuntimeConfig: f.guestSource.context.getCommittedRuntimeConfig,
        });
        onTestFinished(knownNonmember.release);
        expect(knownNonmember.requester.assertCurrent).not.toThrow();
        expect(restored.requester.assertCurrent).not.toThrow();
        await expect(
          admitGitHubPublicationRequester(f.guestSource.session, {
            stored: json,
            getCommittedRuntimeConfig: f.guestSource.context.getCommittedRuntimeConfig,
          }),
        ).rejects.toThrow(GitHubPublicationRequesterUnavailableError);
      } else {
        expect(restored.requester.assertCurrent).not.toThrow();
        expect(
          await f.coordinator.requestForSessionV2(
            f.request("historical-publication", captured.requester),
          ),
        ).toMatchObject({ requestId: accepted.requestId });
        expect(f.readRequester(accepted.requestId)).toEqual(JSON.parse(json));
      }
      await f.placements.releaseTurn(claim);
      const restarted = f.restart();
      await restarted.resumeSessionRequests();
      expect(await restarted.readAsync(accepted.requestId)).toMatchObject(
        change !== "nonmember"
          ? { status: "failed", code: "identity_changed" }
          : { status: "published" },
      );
      expect(f.publishedTitles).toEqual(change !== "nonmember" ? [] : ["historical-publication"]);
      if (change !== "nonmember") {
        expect(f.externalWrites).toEqual([]);
      }
    },
  );
  it.each(forPublicationBackends(["owner device", "other sign-in"] as const))(
    "recovers a linked owner's recorded-source publication over $change ($backend)",
    async ({ backend, change }) => {
      const f = await createRequesterPublicationFixture(checkpoint, backend);
      const config = structuredClone(f.config);
      delete config.gateway!.roles!.default;
      setRuntimeConfigSnapshot(config);
      const linked = await ensureCanonicalUserProfileForOpenClawIdIdentity({
        accountId: "publication-owner",
      });
      await mergeCanonicalUserProfiles(linked.id, f.guestProfile);
      if (change === "other sign-in") {
        await setCanonicalUserProfileRole(f.guestProfile, "maintainer");
      }
      setOpenClawIdTunnelPrincipalLookup(() => ownerPrincipal);
      const captured = await createGitHubPublicationRequesterFixture({
        profileId: f.guestProfile,
        scopes: ["operator.admin"],
        ...f.guestSource.session,
        openclawIdPrincipal: change === "owner device" ? ownerPrincipal : undefined,
      });
      expect(captured.requester.snapshot).toMatchObject({
        actor: { kind: "operator", profileId: f.guestProfile },
        authenticationSource: "non-member",
      });
      const json = encodeGitHubPublicationRequester(captured.requester.snapshot);
      expect(decodeGitHubPublicationRequester(json)).toEqual(captured.requester.snapshot);
      const restored = await admitGitHubPublicationRequester(f.guestSource.session, {
        stored: json,
        getCommittedRuntimeConfig: f.guestSource.context.getCommittedRuntimeConfig,
      });
      onTestFinished(restored.release);
      expect(captured.requester.assertCurrent).not.toThrow();
      expect(restored.requester.assertCurrent).not.toThrow();
      const claim = await holdWorkerTurn(f);
      const accepted = await f.coordinator.requestForSessionV2(
        f.request("recorded-source-publication", captured.requester),
      );
      expect(accepted.status).toBe("requested");
      expect(f.readRequester(accepted.requestId)).toEqual(captured.requester.snapshot);
      captured.release();
      await f.placements.releaseTurn(claim);
      const restarted = f.restart();
      await restarted.resumeSessionRequests();
      expect(await restarted.readAsync(accepted.requestId)).toMatchObject({ status: "published" });
      expect(f.publishedTitles).toEqual(["recorded-source-publication"]);
    },
  );
  it("uses the assigned nonadministrator profile role despite a stale member role label", async () => {
    const f = await createRequesterPublicationFixture(checkpoint, "repository");
    const writer = { ...principal, role: "stale-role-label" };
    const next = structuredClone(f.config);
    next.gateway!.roles!.definitions.writer = {
      scopes: ["operator.write"],
      agents: "*",
      sessions: { others: "write" },
    };
    setRuntimeConfigSnapshot(next);
    await setCanonicalUserProfileRole(f.guestProfile, "writer");
    setOpenClawIdTunnelPrincipalLookup(() => writer);
    const captured = await createGitHubPublicationRequesterFixture({
      profileId: f.guestProfile,
      scopes: ["operator.write"],
      ...f.guestSource.session,
      openclawIdPrincipal: writer,
    });
    expect(captured.requester.snapshot.grant).toBeNull();
    expect(captured.requester.assertCurrent).not.toThrow();
    const restored = await admitGitHubPublicationRequester(f.guestSource.session, {
      stored: encodeGitHubPublicationRequester(captured.requester.snapshot),
      getCommittedRuntimeConfig: f.guestSource.context.getCommittedRuntimeConfig,
    });
    onTestFinished(restored.release);
    expect(restored.requester.assertCurrent).not.toThrow();
  });
  it("captures a v2 owner on its live browser channel and stores the v2 authority", async () => {
    const f = await createRequesterPublicationFixture(checkpoint, "repository");
    await setCanonicalUserProfileRole(f.guestProfile, "maintainer");
    const authority = Object.freeze({
      v: 2 as const,
      clawId: "publication-claw",
      generation: "g1",
      grantId: "owner-grant",
    });
    const v2Owner: OpenClawIdTunnelPrincipal = Object.freeze({
      kind: "owner",
      peerKey: `iroh:${"ef".repeat(32)}`,
      authority,
    });
    let connected = true;
    guardBrowserChannel(v2Owner, () => connected);
    const captured = await createGitHubPublicationRequesterFixture({
      profileId: f.guestProfile,
      scopes: ["operator.admin"],
      ...f.guestSource.session,
      openclawIdPrincipal: v2Owner,
    });
    const live = expectDefined(captured.requester.snapshot.openclawIdPrincipal, "live owner");
    expect(live).toBe(v2Owner);
    expect(isOpenClawIdTunnelPrincipalCurrent(live)).toBe(true);
    const claim = await holdWorkerTurn(f);
    const accepted = await f.coordinator.requestForSessionV2(
      f.request("v2-owner-publication", captured.requester),
    );
    expect(accepted.status).toBe("requested");
    connected = false;
    expect(isOpenClawIdTunnelPrincipalCurrent(live)).toBe(false);
    const json = encodeGitHubPublicationRequester(captured.requester.snapshot);
    expect(decodeGitHubPublicationRequester(json)?.openclawIdPrincipal).toEqual(v2Owner);
    const recover = (owner: ScheduledOwnerLookup) => {
      setOpenClawIdTunnelPrincipalLookup(() => undefined, undefined, owner);
      return admitGitHubPublicationRequester(f.guestSource.session, {
        stored: json,
        getCommittedRuntimeConfig: f.guestSource.context.getCommittedRuntimeConfig,
      });
    };
    await f.placements.releaseTurn(claim);
    const restarted = f.restart();
    await expect(recover(() => null)).rejects.toBeInstanceOf(GitHubPublicationRecoveryPendingError);
    await expect(restarted.resumeSessionRequests()).rejects.toBeInstanceOf(AggregateError);
    expect(await restarted.readAsync(accepted.requestId)).toMatchObject({ status: "requested" });
    expect(f.externalWrites).toEqual([]);
    const restored = await recover((recorded) =>
      recorded.peerKey === v2Owner.peerKey ? { ...authority } : undefined,
    );
    onTestFinished(restored.release);
    expect(restored.requester.snapshot.openclawIdPrincipal).toEqual(v2Owner);
    await restarted.resumeSessionRequests();
    expect(await restarted.readAsync(accepted.requestId)).toMatchObject({ status: "published" });
    expect(f.publishedTitles).toEqual(["v2-owner-publication"]);
    await expect(recover(() => ({ ...authority, generation: "g2" }))).rejects.toBeInstanceOf(
      GitHubPublicationRequesterUnavailableError,
    );
  });
  it("waits for membership hydration rather than permanently revoking a valid requester", async () => {
    const f = await createRequesterPublicationFixture(checkpoint, "repository");
    await setCanonicalUserProfileRole(f.guestProfile, "maintainer");
    setOpenClawIdTunnelPrincipalLookup(() => principal);
    const captured = await createGitHubPublicationRequesterFixture({
      profileId: f.guestProfile,
      scopes: ["operator.admin"],
      ...f.guestSource.session,
      openclawIdPrincipal: principal,
    });
    const json = encodeGitHubPublicationRequester(captured.requester.snapshot);
    let ready = false;
    let unavailable = true;
    setOpenClawIdTunnelPrincipalLookup(
      () => (ready ? principal : undefined),
      async () => {
        if (unavailable) {
          throw new Error("membership storage unavailable");
        }
        ready = true;
      },
    );
    await expect(
      admitGitHubPublicationRequester(f.guestSource.session, {
        stored: json,
        getCommittedRuntimeConfig: f.guestSource.context.getCommittedRuntimeConfig,
      }),
    ).rejects.toBeInstanceOf(GitHubPublicationRecoveryPendingError);
    unavailable = false;
    const restored = await admitGitHubPublicationRequester(f.guestSource.session, {
      stored: json,
      getCommittedRuntimeConfig: f.guestSource.context.getCommittedRuntimeConfig,
    });
    onTestFinished(restored.release);
    expect(restored.requester.assertCurrent).not.toThrow();
  });
});
