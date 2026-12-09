import { expect, it } from "vitest";
import { createAdmittedRunOperatorAuthority } from "../agents/admitted-run-context.js";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../config/runtime-snapshot.js";
import { upsertSessionEntryCore as upsertEntry } from "../config/sessions/session-accessor.js";
import { prepareUserProfileCatalog } from "../state/user-profile-list.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { decideTurnGrant } from "./operator-admission.js";
import { retainGatewayOperatorInvocation } from "./operator-run-invocation.js";
import type { GatewayClient } from "./server-methods/shared-types.js";
import { createGatewayRequestContext } from "./server-request-context.js";
import { makeContextParams } from "./server-request-context.test-support.js";
import { resolveSessionMutationAuthorizationAsync } from "./session-sharing-authorization-async.js";
import { roleClient, rolePolicyConfig } from "./session-sharing.test-utils.js";

type Scope = { agentId: string; sessionKey: string; sessionId: string };

/** Admits one chat.send and hands its sharing facts to a started run, as chat admission does. */
async function startRun(scope: Scope, client: GatewayClient) {
  const cfg = rolePolicyConfig();
  const context = createGatewayRequestContext(makeContextParams());
  context.getRuntimeConfig = () => cfg;
  context.getCommittedRuntimeConfig = () => cfg;
  const request = () =>
    resolveSessionMutationAuthorizationAsync({
      client,
      method: "chat.send",
      requestParams: scope,
      context,
    });
  const admitted = await request();
  expect(admitted.error).toBeNull();
  const run = admitted.authorization!.retainForRun!();
  admitted.authorization!.release?.();
  const source = createAdmittedRunOperatorAuthority({
    profileId: client.authenticatedUserProfile!.profileId,
    canonicalIdentity: null,
    scopes: client.connect.scopes ?? [],
    grant: decideTurnGrant(client.connect.scopes ?? []),
  });
  const started = retainGatewayOperatorInvocation({ authority: source, release() {} }, run);
  return { cfg, request, authority: started.authority, release: started.release };
}

const inState = (run: (env: NodeJS.ProcessEnv) => Promise<void>) =>
  withOpenClawTestState({ scenario: "minimal", prepareProfileCatalog: true }, async ({ env }) => {
    using _ = { [Symbol.dispose]: (await prepareUserProfileCatalog({ env })).release };
    setRuntimeConfigSnapshot(rolePolicyConfig());
    try {
      await run(env);
    } finally {
      clearRuntimeConfigSnapshot();
    }
  });

const startedRun = async (env: NodeJS.ProcessEnv, kind: "plain" | "incognito") => {
  const scope = {
    agentId: "main",
    env,
    sessionId: kind,
    sessionKey: kind === "plain" ? "agent:main:plain-run" : "agent:main:dashboard:incognito-run",
  };
  const entry = {
    sessionId: scope.sessionId,
    lifecycleRevision: `${kind}-revision-1`,
    updatedAt: 1,
    ...(kind === "plain" ? { visibility: "shared" as const } : { incognito: true as const }),
  };
  await upsertEntry(scope, entry);
  const client = roleClient("write", `${kind}-runner`);
  if (kind === "incognito") {
    client.connect.scopes = ["operator.admin"];
  }
  return { scope, entry, run: await startRun(scope, client) };
};

it.each([
  ["plain", "reset", { sessionId: "reset", lifecycleRevision: "revision-reset" }],
  ["plain", "lifecycle revision change", { lifecycleRevision: "revision-2" }],
  ["incognito", "reset", { sessionId: "reset", lifecycleRevision: "revision-reset" }],
] as const)("trips a started %s chat run at retain on a session %s", (kind, _change, next) =>
  inState(async (env) => {
    const { scope, entry, run } = await startedRun(env, kind);
    using _ = { [Symbol.dispose]: run.release };
    run.authority.retain!()();

    await upsertEntry(scope, { ...entry, ...next, updatedAt: 2 });
    expect(() => run.authority.retain!()).toThrow();
  }),
);

it("keeps a started Incognito run through a role-definition edit and refuses the next request", () =>
  inState(async (env) => {
    const { run } = await startedRun(env, "incognito");
    using _ = { [Symbol.dispose]: run.release };

    run.cfg.gateway!.roles!.definitions.write!.agents = ["other"];
    expect(() => run.authority.retain!()()).not.toThrow();
    expect((await run.request()).error).not.toBeNull();
  }));
