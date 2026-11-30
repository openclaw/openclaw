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

it.each([
  ["reset", { sessionId: "plain-reset", lifecycleRevision: "plain-revision-reset" }],
  ["lifecycle revision change", { lifecycleRevision: "plain-revision-2" }],
] as const)("trips a started chat run at retain on a session %s", (_change, next) =>
  inState(async (env) => {
    const scope = { agentId: "main", env, sessionId: "plain", sessionKey: "agent:main:plain-run" };
    const entry = {
      sessionId: scope.sessionId,
      lifecycleRevision: "plain-revision-1",
      updatedAt: 1,
      visibility: "shared" as const,
    };
    await upsertEntry(scope, entry);
    const run = await startRun(scope, roleClient("write", "plain-runner"));
    using _ = { [Symbol.dispose]: run.release };
    run.authority.retain!()();

    await upsertEntry(scope, { ...entry, ...next, updatedAt: 2 });
    expect(() => run.authority.retain!()).toThrow();
  }),
);

it("keeps a started Incognito run through a role-definition edit and refuses the next request", () =>
  inState(async (env) => {
    const scope = {
      agentId: "main",
      env,
      sessionId: "incognito",
      sessionKey: "agent:main:dashboard:incognito-run",
    };
    await upsertEntry(scope, { incognito: true, sessionId: scope.sessionId, updatedAt: 1 });
    const client = roleClient("write", "incognito-runner");
    client.connect.scopes = ["operator.admin"];
    const run = await startRun(scope, client);
    using _ = { [Symbol.dispose]: run.release };

    run.cfg.gateway!.roles!.definitions.write!.agents = ["other"];
    expect(() => run.authority.retain!()()).not.toThrow();
    expect((await run.request()).error).not.toBeNull();
  }));
