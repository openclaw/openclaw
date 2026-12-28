import { expectDefined } from "@openclaw/normalization-core";
import { expect, it, vi } from "vitest";
import type { AdmittedRunOperatorAuthority } from "../agents/admitted-run-context.js";
import { emitResetCommandHooks } from "../auto-reply/reply/commands-reset-hooks.js";
import { createQueueTestRun } from "../auto-reply/reply/queue.test-helpers.js";
import {
  markFollowupRunEnqueued,
  prepareFollowupRunOperatorAuthority,
} from "../auto-reply/reply/queue/lifecycle.js";
import type { FollowupRun } from "../auto-reply/reply/queue/types.js";
import { setRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import { patchSessionEntryCore } from "../config/sessions/session-accessor.js";
import { assignSessionOwner } from "../config/sessions/session-accessor.sqlite-owner.js";
import { installSessionActorMemoryEntry } from "../config/sessions/session-actor-memory-entry-install.js";
import { createSessionActorMemoryState } from "../config/sessions/session-actor-memory-state.js";
import { readSessionEntryReadOnlyInWorker } from "../config/sessions/session-entry-read-runtime.js";
import type { InternalSessionEntry } from "../config/sessions/types.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import {
  captureRealIngressOperator,
  principalGatewayPolicy,
} from "../cron/isolated-agent/run.operator-restart.test-support.js";
import { registerInternalHook, unregisterInternalHook } from "../hooks/internal-hooks.js";
import {
  GatewayOperatorAccessUnavailableError,
  SessionAccessRefusedError,
} from "../infra/operator-authority-error.js";
import {
  retireSessionControllerInput,
  submitSessionControllerInput,
} from "../sessions/session-controller.mailbox.js";
import {
  linkUserChannelIdentity,
  unlinkUserChannelIdentity,
} from "../state/user-channel-identities.js";
import {
  ensureOpenClawIdUserProfile,
  linkOpenClawIdUserProfile,
} from "../state/user-profile-openclaw-id.worker.js";
import { setUserProfileRole } from "../state/user-profile-writes.worker.js";
import {
  ensureProfileForEmail,
  ensureProfileForTailscaleIdentity,
} from "../state/user-profiles.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { captureAgentTurnPrincipal } from "./agent-turn/principal.js";
import { captureGatewayAuthPolicy } from "./auth-policy.js";
import { setOpenClawIdOwnerAccountResolver } from "./openclaw-id/owner-account.js";
import {
  guardBrowserChannel,
  setOpenClawIdMemberAccountLookup,
  setOpenClawIdTunnelPrincipalLookup,
  type OpenClawIdTunnelPrincipal,
} from "./openclaw-id/tunnel-principal.js";
import { authorizeGatewaySessionCreation } from "./operator-role-policy.js";
import { gatewayWithRole } from "./operator-role.test-support.js";
import { prepareGatewayOperatorRunAuthority } from "./operator-run-authority.js";
import { retainGatewayOperatorRun } from "./operator-run-cancellation.js";
import {
  captureGatewayOperatorContinuation,
  restoreScheduledAutomationOperator,
} from "./operator-run-recovery.js";
import {
  pairedOperator,
  persistDevices,
  recoveryFixture,
} from "./operator-run-recovery.test-support.js";
import { cronWakeHandler } from "./server-methods/cron-wake.js";
import { createOperatorClient } from "./server-plugin-in-process-dispatch.test-support.js";
import { recordSessionOperatorSource } from "./session-operator-sources.js";
import { triggerSessionPatchHook } from "./session-patch-hooks.js";
import { prepareSessionPrincipalRunAuthority } from "./session-sharing-authorization-async.js";

const log = { warn: (message: string) => expect.fail(message) };

async function recordedFixture(stateDir: string, scopes: string[]) {
  setRuntimeConfigSnapshot({});
  const profile = ensureProfileForEmail("untiered-principal@example.test");
  const fixture = await recoveryFixture(stateDir, profile.id, {
    device: pairedOperator(),
    scopes,
  });
  const admit = () =>
    prepareSessionPrincipalRunAuthority({
      context: fixture.context,
      profileId: profile.id,
      ...fixture.target,
      sessionPrincipal: true,
    });
  const record = () =>
    recordSessionOperatorSource({ ...fixture.target, authority: fixture.sourceAuthority, log });
  return { profile, fixture, admit, record };
}

it("admits an untiered person's session work only through their recorded, current source", () =>
  withOpenClawTestState({ scenario: "minimal" }, async ({ stateDir }) => {
    const { admit, record } = await recordedFixture(stateDir, ["operator.write"]);
    await expect(admit()).rejects.toThrow("Your role on this Gateway does not allow it");

    await record();
    const admitted = await admit();
    try {
      expect(admitted.authority.scopes).toEqual(["operator.write"]);
    } finally {
      admitted.release();
    }

    persistDevices(stateDir, [], "both");
    await expect(admit()).rejects.toThrow();
  }));

it("admits a restart wake for a Tailscale Control UI person whose browser key was never paired", () =>
  withOpenClawTestState({ scenario: "minimal" }, async ({ stateDir }) => {
    setRuntimeConfigSnapshot({});
    const profile = ensureProfileForEmail("tailscale-principal@example.test");
    const fixture = await recoveryFixture(stateDir, profile.id, {
      device: pairedOperator(),
      tokenlessDevice: true,
    });
    const config: OpenClawConfig = {
      gateway: { auth: { mode: "token", token: "fixture-token", allowTailscale: true } },
    };
    fixture.setConfig(config);
    fixture.client.authPolicy = captureGatewayAuthPolicy(config, {
      role: "operator",
      authMethod: "tailscale",
      verifiedIdentity: "tailscale-principal@example.test",
    });
    persistDevices(stateDir, [], "both");
    const admit = () =>
      prepareSessionPrincipalRunAuthority({
        context: fixture.context,
        profileId: profile.id,
        ...fixture.target,
        sessionPrincipal: true,
      });
    await expect(admit()).rejects.toThrow("Your role on this Gateway does not allow it");

    const message = expectDefined(
      await prepareGatewayOperatorRunAuthority({
        client: captureAgentTurnPrincipal(fixture.client),
        context: fixture.context,
        sourceAuthority: null,
      }),
      "new message admission",
    );
    try {
      await recordSessionOperatorSource({ ...fixture.target, authority: message.authority, log });
    } finally {
      message.release();
    }
    const wake = await admit();
    try {
      expect(wake.authority.scopes).toEqual(["operator.admin"]);
    } finally {
      wake.release();
    }

    fixture.setConfig({
      gateway: { auth: { mode: "token", token: "fixture-token", allowTailscale: false } },
    });
    await expect(admit()).rejects.toThrow();
  }));

it("keeps recorded sources across transcript rotation and defers to configured roles", () =>
  withOpenClawTestState({ scenario: "minimal" }, async ({ stateDir }) => {
    const { profile, fixture, record } = await recordedFixture(stateDir, ["operator.admin"]);
    await record();
    await patchSessionEntryCore(fixture.target, () => ({ sessionId: "compacted-session" }), {
      skipMaintenance: true,
    });
    const rotated = await readSessionEntryReadOnlyInWorker(fixture.target);
    expect(rotated?.sessionId).toBe("compacted-session");
    expect(rotated?.operatorSources?.[profile.id]?.scopes).toEqual(["operator.admin"]);

    const reader: OpenClawConfig = {
      gateway: gatewayWithRole("reader", {
        scopes: ["operator.read"],
        agents: "*",
        sessions: { others: "none" },
      }),
    };
    fixture.setConfig(reader);
    await expect(
      prepareSessionPrincipalRunAuthority({
        context: fixture.context,
        profileId: profile.id,
        ...fixture.target,
        sessionId: "compacted-session",
        sessionPrincipal: true,
      }),
    ).rejects.toThrow("no current run authority");
  }));

it("fills in a sender's own source without replacing anyone's saved source", () =>
  withOpenClawTestState({ scenario: "minimal" }, async ({ stateDir }) => {
    const { profile, fixture } = await recordedFixture(stateDir, ["operator.write"]);
    const read = async () =>
      (await readSessionEntryReadOnlyInWorker(fixture.target))?.operatorSources ?? {};
    const seed = (sources: InternalSessionEntry["operatorSources"]) =>
      patchSessionEntryCore(fixture.target, () => ({ operatorSources: sources }), {
        skipMaintenance: true,
      });
    const owner = { type: "human", id: "owner" } as const;
    assignSessionOwner(fixture.target, { owner, assignedBy: owner });
    const send = () =>
      recordSessionOperatorSource({
        ...fixture.target,
        authority: fixture.sourceAuthority,
        keepExisting: true,
        log,
      });
    const saved = (profileId: string) => ({ ...fixture.snapshot, profileId });
    // The owner's source is the oldest of a full set.
    const others = Object.fromEntries(
      ["owner", ...Array.from({ length: 7 }, (_, index) => `person-${index}`)].map((id) => [
        id,
        saved(id),
      ]),
    );
    await seed(others);
    await send();
    const filled = await read();
    expect(filled[profile.id]?.scopes).toEqual(["operator.write"]);
    expect(filled.owner).toEqual(others.owner);
    expect(filled["person-0"]).toBeUndefined();
    expect(filled["person-6"]).toEqual(others["person-6"]);

    const own = { ...saved(profile.id), scopes: ["operator.sessions.write"] };
    await seed({ [profile.id]: own });
    await send();
    expect((await read())[profile.id]).toEqual(own);

    const ended = {
      kind: "member" as const,
      peerKey: `iroh:${"ab".repeat(32)}`,
      accountId: "acct",
      role: "worker",
      authority: { v: 2, clawId: "claw", generation: "g1", grantId: "replaced" } as const,
    };
    for (const unusable of [
      { ...own, scopes: [] },
      { ...own, scopes: ["operator.read", "operator.talk"] },
      { ...own, openclawIdPrincipal: ended },
      {
        ...own,
        participationCeiling: {
          kind: "send" as const,
          profileId: profile.id,
          sessionKey: "agent:main:invited",
          tools: ["read"],
          permission: "guarded" as const,
          source: {
            agentId: "main",
            sessionId: "invited",
            lifecycleRevision: null,
            creatorProfileId: "owner",
            root: stateDir,
          },
        },
      },
    ]) {
      await seed({ [profile.id]: unusable });
      await send();
      expect((await read())[profile.id]).toEqual(filled[profile.id]);
    }
  }));

it("keeps an incognito session's recorded sources through reset but not into a new node", () => {
  const target = {
    database: { kind: "memory", handle: "incognito-sources", incarnation: "1" },
    sessionKey: "agent:main:incognito:sources",
  } as const;
  const sources = { person: { profileId: "person" } } as unknown as NonNullable<
    InternalSessionEntry["operatorSources"]
  >;
  const state = createSessionActorMemoryState(target);
  installSessionActorMemoryEntry(state, { sessionId: "first", updatedAt: 1 });
  installSessionActorMemoryEntry(state, {
    sessionId: "first",
    updatedAt: 2,
    operatorSources: sources,
  });
  const reset = installSessionActorMemoryEntry(state, { sessionId: "after-reset", updatedAt: 2 });
  expect(reset.operatorSources).toEqual(sources);

  const copied = installSessionActorMemoryEntry(
    createSessionActorMemoryState({ ...target, sessionKey: "agent:main:incognito:fork" }),
    { sessionId: "fork", updatedAt: 3, operatorSources: sources },
  );
  expect(copied.operatorSources).toBeUndefined();
});

it("keeps recorded sources out of reset and patch hook payloads", async () => {
  const sources = { person: { profileId: "person" } } as unknown as NonNullable<
    InternalSessionEntry["operatorSources"]
  >;
  const entry: InternalSessionEntry = {
    sessionId: "hooked",
    updatedAt: 1,
    operatorSources: sources,
  };
  const seen: unknown[] = [];
  const handler = (event: { context: Record<string, unknown> }) => {
    seen.push(event.context.sessionEntry, event.context.previousSessionEntry);
  };
  registerInternalHook("command:reset", handler);
  registerInternalHook("session:patch", handler);
  try {
    await emitResetCommandHooks({
      action: "reset",
      ctx: {} as Parameters<typeof emitResetCommandHooks>[0]["ctx"],
      cfg: {},
      command: { surface: "webchat", senderId: "person", channel: "webchat" },
      sessionKey: "agent:main:hooked",
      sessionEntry: entry,
      previousSessionEntry: entry,
      workspaceDir: "/tmp",
    });
    triggerSessionPatchHook({
      sessionKey: "agent:main:hooked",
      sessionEntry: entry,
      patch: { key: "agent:main:hooked" },
      cfg: {},
    });
    await vi.waitFor(() => expect(seen).toHaveLength(4));
  } finally {
    unregisterInternalHook("command:reset", handler);
    unregisterInternalHook("session:patch", handler);
  }
  expect(seen.slice(0, 3)).toEqual([
    expect.objectContaining({ sessionId: "hooked" }),
    expect.objectContaining({ sessionId: "hooked" }),
    expect.objectContaining({ sessionId: "hooked" }),
  ]);
  expect(JSON.stringify(seen)).not.toContain("operatorSources");
  expect(entry.operatorSources).toBe(sources);
});

it.each([
  { enforced: false, preserve: false },
  { enforced: false, preserve: true },
  { enforced: true, preserve: false },
  { enforced: true, preserve: true },
])(
  "retains member agent and session authority for session turns ($enforced, $preserve)",
  ({ enforced, preserve }) =>
    withOpenClawTestState({ scenario: "minimal" }, async ({ stateDir }) => {
      const profile = ensureProfileForEmail("member-source@example.test");
      const principal = {
        kind: "member" as const,
        peerKey: `iroh:${"ab".repeat(32)}`,
        accountId: "member",
        role: "limited",
        authority: { clawId: "claw", rootPub: "root", listedSeq: 1 },
      };
      const config: OpenClawConfig = {
        gateway: {
          openclawId: { enabled: true },
          roles: {
            ...(enforced ? { default: "reader" } : {}),
            definitions: {
              limited: {
                scopes: ["operator.read", "operator.write"],
                agents: ["main"],
                sessions: { others: "none" },
              },
              reader: { scopes: ["operator.read"], agents: "*", sessions: { others: "view" } },
            },
          },
        },
      };
      setUserProfileRole(profile.id, "limited");
      linkOpenClawIdUserProfile(
        { profileId: profile.id, accountId: principal.accountId, email: null },
        {},
      );
      setOpenClawIdMemberAccountLookup((accountId) => accountId === principal.accountId);
      setRuntimeConfigSnapshot(config);
      setOpenClawIdTunnelPrincipalLookup(() => principal);
      try {
        const fixture = await recoveryFixture(stateDir, profile.id, {
          config,
          scopes: ["operator.read", "operator.write"],
          openclawIdPrincipal: principal,
        });
        await recordSessionOperatorSource({
          ...fixture.target,
          authority: fixture.sourceAuthority,
          log,
        });
        const admitted = await prepareSessionPrincipalRunAuthority({
          context: fixture.context,
          profileId: profile.id,
          ...fixture.target,
          sessionPrincipal: true,
          ...(preserve ? { preserveRecordedSource: true as const } : {}),
        });
        try {
          const client = createOperatorClient({
            profileId: profile.id,
            scopes: [...admitted.authority.scopes],
          });
          client.internal = { operatorRunAuthority: admitted.authority };
          expect(
            authorizeGatewaySessionCreation({ cfg: config, client, agentId: "foreign" }),
          ).toMatchObject({ code: "FORBIDDEN" });
          expect(admitted.authority.rolePolicy?.sessionAccessCap).toBe("none");
          expect(admitted.authority.openclawIdPrincipal).toEqual(principal);
        } finally {
          admitted.release();
        }
      } finally {
        setOpenClawIdTunnelPrincipalLookup(undefined);
        setOpenClawIdMemberAccountLookup(undefined);
      }
    }),
);

async function roleOnlyTurn(
  stateDir: string,
  profileId: string,
  auth?: NonNullable<OpenClawConfig["gateway"]>["auth"],
  channels?: OpenClawConfig["channels"],
  trustedProxyUser?: string,
) {
  const config: OpenClawConfig = {
    channels,
    gateway: {
      auth,
      openclawId: { enabled: true },
      roles: {
        default: "worker",
        definitions: {
          worker: { agents: "*", scopes: ["operator.write"], sessions: { others: "none" } },
        },
      },
    },
  };
  setRuntimeConfigSnapshot(config);
  setUserProfileRole(profileId, "worker");
  const { context, target, sourceAuthority, setConfig } = await recoveryFixture(
    stateDir,
    profileId,
    {
      config: { ...config, gateway: { ...config.gateway, auth: undefined } },
      scopes: ["operator.write"],
      trustedProxyUser,
    },
  );
  setConfig(config);
  if (trustedProxyUser) {
    await recordSessionOperatorSource({ ...target, authority: sourceAuthority, log });
  }
  return async () => {
    const admitted = await prepareSessionPrincipalRunAuthority({
      context,
      profileId,
      ...target,
      sessionPrincipal: true,
    });
    admitted.release();
    return admitted.authority.scopes;
  };
}

it("stops role-only session turns once a person's only sign-in has ended", () =>
  withOpenClawTestState({ scenario: "minimal" }, async ({ stateDir }) => {
    const { id } = ensureOpenClawIdUserProfile(
      { accountId: "acct", email: "person@id.example.test" },
      {},
    );
    const turn = await roleOnlyTurn(stateDir, id);
    try {
      // OpenClaw ID is still starting, so membership is unknown rather than ended.
      await expect(turn()).rejects.toBeInstanceOf(GatewayOperatorAccessUnavailableError);
      setOpenClawIdMemberAccountLookup((account) => account === "acct");
      expect(await turn()).toEqual(["operator.write"]);
      setOpenClawIdMemberAccountLookup(() => false);
      await expect(turn()).rejects.toMatchObject({ refusal: "sign-in-ended" });
      setOpenClawIdOwnerAccountResolver(() => "acct");
      expect(await turn()).toEqual(["operator.write"]);
      setOpenClawIdOwnerAccountResolver(undefined);

      const channel = { channelId: "telegram", accountId: "default", senderId: "42" };
      linkUserChannelIdentity(id, channel);
      expect(await turn()).toEqual(["operator.write"]);
      unlinkUserChannelIdentity(id, channel);
      await expect(turn()).rejects.toMatchObject({ refusal: "sign-in-ended" });
    } finally {
      setOpenClawIdMemberAccountLookup(undefined);
      setOpenClawIdOwnerAccountResolver(undefined);
    }
  }));

it.each([
  ["email", () => ensureProfileForEmail("person@example.test")],
  ["Tailscale passkey", () => ensureProfileForTailscaleIdentity({ login: "person@passkey" })],
])("keeps role-only session turns for a former member who still has %s sign-in", (_, create) =>
  withOpenClawTestState({ scenario: "minimal" }, async ({ stateDir }) => {
    const { id } = create();
    linkOpenClawIdUserProfile({ profileId: id, accountId: "acct", email: null }, {});
    const turn = await roleOnlyTurn(stateDir, id);
    setOpenClawIdMemberAccountLookup(() => false);
    // A failed OpenClaw ID load must not affect another way in.
    setOpenClawIdTunnelPrincipalLookup(
      () => undefined,
      () => Promise.reject(new Error("membership storage is unavailable")),
    );
    try {
      expect(await turn()).toEqual(["operator.write"]);
    } finally {
      setOpenClawIdMemberAccountLookup(undefined);
      setOpenClawIdTunnelPrincipalLookup(undefined);
    }
  }),
);

it("stops role-only session turns for a person removed from the proxy's allowed users", () =>
  withOpenClawTestState({ scenario: "minimal" }, async ({ stateDir }) => {
    const { id } = ensureProfileForEmail("Alice");
    const allow = (
      allowUsers: string[],
      channels?: OpenClawConfig["channels"],
      signedInAs?: string,
    ) =>
      roleOnlyTurn(
        stateDir,
        id,
        {
          mode: "trusted-proxy",
          trustedProxy: { userHeader: "x-forwarded-user", allowUsers },
        },
        channels,
        signedInAs,
      );
    expect(await (await allow(["Alice", "bob"]))()).toEqual(["operator.write"]);
    expect(await (await allow([]))()).toEqual(["operator.write"]);
    expect(await (await allow(["Alice"], undefined, "Alice"))()).toEqual(["operator.write"]);
    const respelled = await allow(["alice"], undefined, "Alice");
    await expect(respelled()).rejects.toMatchObject({ refusal: "requester-access-ended" });
    const removed = await allow(["bob"]);
    await expect(removed()).rejects.toMatchObject({ refusal: "requester-access-ended" });
    linkUserChannelIdentity(id, { channelId: "telegram", accountId: "default", senderId: "42" });
    expect(await removed()).toEqual(["operator.write"]);
    for (const telegram of [{ enabled: false }, { accounts: { default: { enabled: false } } }]) {
      const disabled = await allow(["bob"], { telegram });
      await expect(disabled()).rejects.toMatchObject({ refusal: "requester-access-ended" });
    }
  }));

it("starts no new work from a role-only turn after its person is removed from sign-in", () =>
  withOpenClawTestState(
    { scenario: "minimal", prepareProfileCatalog: true },
    async ({ stateDir }) => {
      const { id } = ensureProfileForEmail("Alice");
      const config = (...allowUsers: string[]): OpenClawConfig => ({
        gateway: {
          auth: {
            mode: "trusted-proxy",
            trustedProxy: { userHeader: "x-forwarded-user", allowUsers },
          },
          roles: {
            default: "administrator",
            definitions: {
              administrator: {
                agents: "*",
                scopes: ["operator.admin"],
                sessions: { others: "write" },
              },
            },
          },
        },
      });
      setRuntimeConfigSnapshot(config("Alice"));
      const { context, target, sourceAuthority, setConfig } = await recoveryFixture(stateDir, id, {
        config: config("Alice"),
        scopes: ["operator.admin"],
        trustedProxyUser: "Alice",
      });
      await recordSessionOperatorSource({ ...target, authority: sourceAuthority, log });
      const start = async (authority: AdmittedRunOperatorAuthority, sourceTool?: string) => {
        const client = createOperatorClient({ profileId: id, scopes: [...authority.scopes] });
        client.internal = { operatorRunAuthority: authority };
        const started = await retainGatewayOperatorRun({
          client,
          context,
          runId: "started",
          inputProvenance: sourceTool ? { kind: "inter_session", sourceTool } : undefined,
        });
        started.release();
        return expectDefined(started.authority, "started run");
      };
      const wakeChat = async (authority: AdmittedRunOperatorAuthority, sessionKey: string) => {
        const client = createOperatorClient({ profileId: id, scopes: [...authority.scopes] });
        const operationalRunInstance = { instanceId: "waking", runId: "waking" };
        client.internal = {
          operatorRunAuthority: authority,
          agentRuntimeIdentity: {
            kind: "agentRuntime",
            agentId: target.agentId,
            sessionKey: target.sessionKey,
            operationalRunInstance,
            delegatedAuthority: {
              kind: "local",
              operationalRunInstance,
              lifecycleGeneration: "waking",
              claimId: "waking",
            },
          },
        };
        Object.assign(context, {
          cron: {
            getDefaultAgentId: () => target.agentId,
            wake: async ({ captureWakeTarget }: Parameters<typeof context.cron.wake>[0]) => {
              await captureWakeTarget?.(target.agentId, sessionKey);
              return { ok: true };
            },
          },
        });
        const params = { mode: "now" as const, text: "wake up", sessionKey };
        await cronWakeHandler({
          client,
          context,
          params,
          req: { type: "req", id: "wake", method: "wake", params },
          respond: vi.fn(),
          isWebchatConnect: () => false,
        });
      };
      const wakeAgain = async (authority: AdmittedRunOperatorAuthority, sourceTool = "exec") => {
        const run: FollowupRun = createQueueTestRun(
          { prompt: "carry on" },
          {
            ...target,
            inputProvenance: { kind: "internal_system", sourceTool },
          },
        );
        run.operatorAuthority = authority;
        run.controllerInput = submitSessionControllerInput(target.sessionKey, run, {
          mode: "followup",
        });
        try {
          await prepareFollowupRunOperatorAuthority(run, context);
        } finally {
          retireSessionControllerInput(run.controllerInput);
        }
      };
      const useNodeOrAsk = async (authority: AdmittedRunOperatorAuthority) => {
        const client = createOperatorClient({ profileId: id, scopes: [...authority.scopes] });
        client.internal = { operatorRunAuthority: authority };
        (await captureGatewayOperatorContinuation({ client, context }))?.release();
      };
      const turn = await prepareSessionPrincipalRunAuthority({
        context,
        profileId: id,
        ...target,
        sessionPrincipal: true,
      });
      turn.release();
      const worker = await start(turn.authority);

      const typed = expectDefined(sourceAuthority, "typed turn");
      await wakeAgain(turn.authority);
      await wakeAgain(typed);
      setConfig(config("bob"));
      await expect(wakeAgain(typed)).rejects.toMatchObject({ refusal: "requester-access-ended" });
      for (const sourceTool of ["exec", "session_goal_continue", "tool_handoff"]) {
        await expect(wakeAgain(turn.authority, sourceTool)).rejects.toMatchObject({
          refusal: "requester-access-ended",
        });
      }
      for (const sourceTool of ["cron", "task"]) {
        await wakeAgain(turn.authority, sourceTool);
      }
      for (const running of [turn.authority, worker]) {
        for (const newWork of [undefined, "sessions_send", "exec_approval_followup"]) {
          await expect(start(running, newWork)).rejects.toMatchObject({
            refusal: "requester-access-ended",
          });
        }
        expect((await start(running, "subagent_announce")).grant.owner).toBe(true);
        for (const chat of ["agent:main:other", target.sessionKey]) {
          await expect(wakeChat(running, chat)).rejects.toMatchObject({
            refusal: "requester-access-ended",
          });
        }
        await useNodeOrAsk(running);
      }
      setConfig(config("Alice", "bob"));
      expect((await start(worker)).grant.owner).toBe(true);
    },
  ));

it("starts a job's queued command result for an owner who may manage automations, but no message", () =>
  withOpenClawTestState({ scenario: "minimal" }, async ({ stateDir }) => {
    const owner = ensureProfileForEmail("automation-owner@example.test");
    const config = (...scopes: Array<"operator.read" | "operator.cron">): OpenClawConfig => ({
      gateway: gatewayWithRole("planner", { scopes, agents: "*", sessions: { others: "write" } }),
    });
    setRuntimeConfigSnapshot(config("operator.read", "operator.cron"));
    const fixture = await recoveryFixture(stateDir, owner.id, {
      config: config("operator.read", "operator.cron"),
      device: pairedOperator(),
      scopes: ["operator.read", "operator.cron"],
    });
    const { context, target } = fixture;
    const job = await restoreScheduledAutomationOperator({
      source: { kind: "gateway", snapshot: fixture.snapshot },
      context,
      assertCurrent() {},
    });
    const own = expectDefined(
      await prepareGatewayOperatorRunAuthority({
        client: captureAgentTurnPrincipal(fixture.client),
        context,
        sourceAuthority: null,
      }),
      "owner's own permission",
    );
    const wait = (operatorAuthority: AdmittedRunOperatorAuthority, sourceTool?: string) => {
      const run: FollowupRun = createQueueTestRun(
        { prompt: "carry on" },
        {
          ...target,
          inputProvenance: sourceTool ? { kind: "internal_system", sourceTool } : undefined,
        },
      );
      run.operatorAuthority = operatorAuthority;
      run.controllerInput = submitSessionControllerInput(target.sessionKey, run, {
        mode: "followup",
      });
      expect(markFollowupRunEnqueued(run)).toBe(true);
      return run;
    };
    const result = wait(job.authority, "exec");
    const lateResult = wait(job.authority, "exec");
    const refused = [wait(own.authority), wait(own.authority, "exec"), wait(job.authority)];
    try {
      for (const run of refused) {
        await expect(prepareFollowupRunOperatorAuthority(run, context)).rejects.toMatchObject({
          refusal: "role-denies",
        });
      }
      await prepareFollowupRunOperatorAuthority(result, context);
      expect(result.operatorAuthority?.scopes.toSorted()).toEqual([
        "operator.cron",
        "operator.read",
      ]);

      fixture.setConfig(config("operator.read"));
      await expect(prepareFollowupRunOperatorAuthority(lateResult, context)).rejects.toMatchObject({
        refusal: "role-denies",
      });
    } finally {
      for (const { controllerInput } of [result, lateResult, ...refused]) {
        retireSessionControllerInput(expectDefined(controllerInput, "queued input"));
      }
      own.release();
      job.release();
    }
  }));

it.each([
  { access: "write", refused: false },
  { access: "view", refused: true },
] as const)(
  "checks a remote sign-in's waiting message against today's $access access to the chat",
  ({ access, refused }) =>
    withOpenClawTestState({ scenario: "minimal" }, async ({ stateDir }) => {
      const creator = ensureProfileForEmail("chat-creator@example.test");
      const person = ensureProfileForEmail("remote-person@example.test");
      setUserProfileRole(person.id, "writer");
      const config = (others: "write" | "view"): OpenClawConfig => ({
        gateway: {
          ...principalGatewayPolicy(),
          ...gatewayWithRole("writer", {
            scopes: ["operator.read", "operator.write"],
            agents: "*",
            sessions: { others },
          }),
        },
      });
      setRuntimeConfigSnapshot(config("write"));
      const { context, target, setConfig } = await recoveryFixture(stateDir, creator.id, {
        config: config("write"),
        device: pairedOperator(),
        scopes: ["operator.read", "operator.write"],
      });
      const remote = await captureRealIngressOperator({
        context,
        config: config("write"),
        profileId: person.id,
        scopes: ["operator.read", "operator.write"],
      });
      const run: FollowupRun = createQueueTestRun({ prompt: "carry on" }, target);
      run.operatorAuthority = remote.authority;
      run.controllerInput = submitSessionControllerInput(target.sessionKey, run, {
        mode: "followup",
      });
      try {
        expect(markFollowupRunEnqueued(run)).toBe(true);
        setConfig(config(access));
        const start = prepareFollowupRunOperatorAuthority(run, context);
        if (refused) {
          await expect(start).rejects.toBeInstanceOf(SessionAccessRefusedError);
        } else {
          await start;
          expect(run.operatorAuthority).not.toBe(remote.authority);
          expect(run.operatorAuthority?.profileId).toBe(person.id);
        }
      } finally {
        retireSessionControllerInput(run.controllerInput);
        remote.release();
      }
    }),
);

it("saves a v2 member's automation source without scopes and keeps their own", () =>
  withOpenClawTestState({ scenario: "minimal" }, async ({ stateDir }) => {
    const profile = ensureProfileForEmail("v2-member@example.test");
    const config: OpenClawConfig = {
      gateway: {
        openclawId: { enabled: true },
        roles: {
          default: "worker",
          definitions: {
            worker: {
              agents: "*",
              scopes: ["operator.read", "operator.write", "operator.cron"],
              sessions: { others: "none" },
            },
          },
        },
      },
    };
    setUserProfileRole(profile.id, "worker");
    setRuntimeConfigSnapshot(config);
    linkOpenClawIdUserProfile({ profileId: profile.id, accountId: "acct", email: null }, {});
    const grant = { v: 2, clawId: "claw", generation: "g1", grantId: "member" } as const;
    let current: typeof grant | undefined = grant;
    const principal: OpenClawIdTunnelPrincipal = Object.freeze({
      kind: "member",
      peerKey: `iroh:${"ab".repeat(32)}`,
      accountId: "acct",
      role: "worker",
      authority: grant,
    });
    guardBrowserChannel(principal, () => true);
    setOpenClawIdMemberAccountLookup((id) => current !== undefined && id === "acct");
    setOpenClawIdTunnelPrincipalLookup(
      () => undefined,
      undefined,
      () => current,
    );
    try {
      const fixture = await recoveryFixture(stateDir, profile.id, {
        config,
        scopes: ["operator.write", "operator.cron"],
        openclawIdPrincipal: principal,
      });
      const admit = () =>
        prepareSessionPrincipalRunAuthority({
          context: fixture.context,
          profileId: profile.id,
          ...fixture.target,
          sessionPrincipal: true,
        });
      const recordAutomation = async () => {
        const run = await restoreScheduledAutomationOperator({
          source: { kind: "gateway", snapshot: fixture.snapshot },
          context: fixture.context,
          assertCurrent() {},
        });
        await recordSessionOperatorSource({ ...fixture.target, authority: run.authority, log });
        run.release();
      };
      await recordAutomation();
      await expect(admit()).rejects.toMatchObject({ refusal: "role-denies" });

      const own = expectDefined(await fixture.restore(), "member's own turn");
      await recordSessionOperatorSource({ ...fixture.target, authority: own.authority, log });
      own.release();
      await recordAutomation();
      (await admit()).release();

      current = undefined;
      await expect(admit()).rejects.toMatchObject({ refusal: "sign-in-ended" });
    } finally {
      setOpenClawIdTunnelPrincipalLookup(undefined);
      setOpenClawIdMemberAccountLookup(undefined);
    }
  }));
