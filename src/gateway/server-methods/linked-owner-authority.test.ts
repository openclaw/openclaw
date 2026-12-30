import { expectDefined } from "@openclaw/normalization-core";
import { afterAll, afterEach, beforeEach, expect, it, vi } from "vitest";
import { clearRuntimeConfigSnapshot } from "../../config/runtime-snapshot.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { saveSkillLibrary } from "../../skills/library/service.js";
import { prepareUserProfileCatalog } from "../../state/user-profile-list.js";
import { setCanonicalUserProfileRole } from "../../state/user-profile-writes.js";
import { ensureGatewayOwnerProfile, ensureProfileForEmail } from "../../state/user-profiles.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import {
  cleanupSessionStateForTest,
  useSessionStoreTempDirs,
} from "../../test-utils/session-state-cleanup.js";
import {
  setOpenClawIdTunnelPrincipalLookup,
  type OpenClawIdTunnelPrincipal,
} from "../openclaw-id/tunnel-principal.js";
import { isRemoteApprovalRequester } from "../operator-approval-requester-access.js";
import { acceptRemoteApprovalRequester } from "../operator-approval-requester.js";
import { invalidateOperatorRolePolicy } from "../operator-role-policy.js";
import { gatewayWithRole } from "../operator-role.test-support.js";
import { prepareGatewayOperatorRunAuthority } from "../operator-run-authority.js";
import { createDirectChatContext } from "../server-chat.agent-events.test-helpers.js";
import { dispatchProfile } from "../server/client-fixtures.test-support.js";
import type { GatewayWsClient } from "../server/ws-types.js";
import { prepareSkillLibrarySessionCreation } from "../skill-library-session.js";
import { bindApprovalRequesterMetadata } from "./approval-shared.js";

const temps = useSessionStoreTempDirs(afterAll, "linked-owner-library-");
const OWNER: OpenClawIdTunnelPrincipal = { kind: "owner", peerKey: `iroh:${"3c".repeat(32)}` };
const cfg: OpenClawConfig = {
  gateway: gatewayWithRole("talker", {
    scopes: ["operator.talk"],
    agents: [],
    sessions: { others: "none" },
  }),
};
let stateDir: string | undefined;

beforeEach(() => {
  setOpenClawIdTunnelPrincipalLookup((peerKey) => (peerKey === OWNER.peerKey ? OWNER : undefined));
});

afterEach(async () => {
  setOpenClawIdTunnelPrincipalLookup(undefined);
  if (stateDir) {
    await cleanupSessionStateForTest({ stateDir });
    stateDir = undefined;
  }
  clearRuntimeConfigSnapshot();
  vi.unstubAllEnvs();
});

it("seeds a linked owner's new session with the person's library skills", async () => {
  stateDir = temps.make();
  vi.stubEnv("OPENCLAW_STATE_DIR", stateDir);
  const person = ensureProfileForEmail("linked-owner-skills@example.test");
  using _ = { [Symbol.dispose]: (await prepareUserProfileCatalog()).release };
  const saved = await saveSkillLibrary(
    {
      profileId: person.id,
      scopes: ["operator.read", "operator.write"],
      getConfig: () => ({}),
      assertCurrent: () => {},
    },
    {
      slug: "owner-procedure",
      content: "---\nname: owner-procedure\ndescription: Owner procedure\n---\n# Steps\n",
      expectedRevision: null,
    },
  );
  const socket = (principal?: OpenClawIdTunnelPrincipal) =>
    ({
      connId: "c1",
      connect: { role: "operator", scopes: ["operator.admin"] },
      authenticatedUserProfile: { profileId: person.id },
      internal: principal ? { openclawIdPrincipal: principal } : {},
    }) as unknown as Parameters<typeof prepareSkillLibrarySessionCreation>[0];
  const seeded = async (principal?: OpenClawIdTunnelPrincipal) =>
    (await prepareSkillLibrarySessionCreation(socket(principal), cfg, { via: "create" } as never))
      .skillLibrarySelections ?? [];
  expect((await seeded(OWNER)).map((pin) => pin.skillId)).toEqual([saved.entry.skillId]);
  expect(await seeded()).toEqual([]);
});

it("keeps a linked owner's accepted work when the person's stored role changes", () =>
  withOpenClawTestState({ scenario: "minimal" }, async () => {
    const person = ensureProfileForEmail("linked-owner-run@example.test");
    const runConfig: OpenClawConfig = {
      gateway: {
        roles: {
          default: "admin",
          definitions: {
            ...cfg.gateway?.roles?.definitions,
            admin: { scopes: ["operator.admin"], agents: "*", sessions: { others: "none" } },
          },
        },
      },
    };
    const context = createDirectChatContext({
      getRuntimeConfig: () => runConfig,
      getCommittedRuntimeConfig: () => runConfig,
    });
    const capture = async (principal?: OpenClawIdTunnelPrincipal) =>
      expectDefined(
        await prepareGatewayOperatorRunAuthority({
          client: {
            connId: `run-${principal?.kind ?? "person"}`,
            connectionSignal: new AbortController().signal,
            connect: {
              minProtocol: 1,
              maxProtocol: 1,
              client: {
                id: "openclaw-control-ui",
                version: "dev",
                platform: "test",
                mode: "webchat",
              },
              role: "operator",
              scopes: ["operator.admin"],
            },
            authenticatedUserProfile: dispatchProfile(person.id),
            internal: {
              authenticatedOperator: true,
              operatorRoleActor: principal
                ? { kind: "system" }
                : { kind: "operator", profileId: person.id },
              ...(principal ? { openclawIdPrincipal: principal } : {}),
            },
          } as unknown as GatewayWsClient,
          context,
        }),
        "captured run authority",
      );
    const owner = await capture(OWNER);
    const personal = await capture();
    await setCanonicalUserProfileRole(person.id, "talker", {
      onCommitted: (id) => invalidateOperatorRolePolicy(id, { roleOnly: true }),
    });
    expect(owner.authority.signal?.aborted).not.toBe(true);
    expect(personal.authority.signal?.aborted).not.toBe(true);
    await expect(capture()).rejects.toThrow();
    const nextOwner = await capture(OWNER);
    expect(nextOwner.authority.profileId).toBe(person.id);
    nextOwner.release();
    invalidateOperatorRolePolicy(person.id);
    expect(owner.authority.signal?.aborted).not.toBe(true);
    owner.release();
    personal.release();
  }));

it.each(["linked", "shared"] as const)(
  "lets a %s owner's other v2 device answer for a run that an admitted v2 browser started",
  (owner) =>
    withOpenClawTestState({ scenario: "minimal" }, async () => {
      const profileId =
        owner === "linked"
          ? ensureProfileForEmail("linked-owner-approval@example.test").id
          : ensureGatewayOwnerProfile(null).id;
      const authority = { v: 2 as const, clawId: "claw", generation: "1", grantId: "grant" };
      const device = (
        id: string,
        byte: string,
        scope = "operator.approvals",
        grantId = "grant",
      ) => {
        const principal = {
          kind: "owner" as const,
          peerKey: `iroh:${byte.repeat(32)}`,
          authority: { ...authority, grantId },
        };
        return {
          principal,
          client: {
            connId: id,
            connectionSignal: new AbortController().signal,
            connect: {
              minProtocol: 1,
              maxProtocol: 1,
              client: {
                id: "openclaw-control-ui",
                version: "dev",
                platform: "test",
                mode: "webchat",
              },
              device: { id },
              role: "operator",
              scopes: [scope],
            },
            authenticatedUserProfile: dispatchProfile(profileId),
            internal: {
              authenticatedOperator: true,
              operatorRoleActor: { kind: "system" },
              openclawIdPrincipal: principal,
            },
          } as unknown as GatewayWsClient,
        };
      };
      const laptop = device("laptop", "4a", "operator.admin");
      const phone = device("phone", "4b");
      const otherOwner = device("other-owner", "4c", "operator.approvals", "other-grant");
      const listed = [laptop.principal, phone.principal, otherOwner.principal];
      setOpenClawIdTunnelPrincipalLookup((peerKey) => listed.find((p) => p.peerKey === peerKey));
      const context = createDirectChatContext({
        getRuntimeConfig: () => ({}),
        getCommittedRuntimeConfig: () => ({}),
      });
      const run = expectDefined(
        await prepareGatewayOperatorRunAuthority({ client: laptop.client, context }),
        "captured run authority",
      );
      const raise = (id: string, reviewer: string) => {
        const record = {
          id,
          request: { command: "ok" },
          createdAtMs: Date.now(),
          expiresAtMs: Date.now() + 60_000,
          approvalReviewerDeviceIds: [reviewer],
        };
        bindApprovalRequesterMetadata({
          record,
          client: { ...laptop.client, internal: { operatorRunAuthority: run.authority } },
        });
        acceptRemoteApprovalRequester(record);
        expect(isRemoteApprovalRequester(id, otherOwner.client)).toBe(false);
        return isRemoteApprovalRequester(id, phone.client);
      };
      expect(raise("to-the-starting-device", "laptop")).toBe(true);
      expect(raise("to-another-device", "tablet")).toBe(false);
      run.release();
    }),
);
