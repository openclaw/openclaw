import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { expect, it, vi } from "vitest";
import {
  loadSessionEntry,
  upsertSessionEntryCore,
} from "../../config/sessions/session-accessor.js";
import * as workerAdmission from "../../infra/sqlite-worker-operation-admission.js";
import { sqliteWorkerOwnerProbe } from "../../infra/sqlite-worker-owner-probe.test-support.js";
import { openOpenClawAgentDatabase } from "../../state/openclaw-agent-db.js";
import { prepareUserProfileCatalog } from "../../state/user-profile-list.js";
import { ensureProfileForEmail } from "../../state/user-profiles.js";
import type { OpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { resolveSessionMutationAuthorizationAsync } from "../session-sharing-authorization-async.js";
import * as audienceStop from "./session-audience-stop.js";
import { sessionMutationHandlers } from "./sessions-mutations.js";
import {
  createSessionMutationTestClient,
  createSessionMutationTestContext,
} from "./sessions-mutations.owner.test-support.js";
import { setupSessionMutationState } from "./sessions-mutations.state.test-support.js";
import type { GatewayClient, RespondFn } from "./types.js";

const withState = setupSessionMutationState();
const key = "agent:main:dashboard:audience-stop";
const sessionId = "test-session";
const lifecycleRevision = "test-lifecycle";
type Access = { mode: "audience"; profileIds: string[] };
type AudienceFixture = {
  client: GatewayClient;
  creatorId: string;
  beforeAccess: Access;
  afterAccess: Access;
  expandedAccess: Access;
};

function withAudienceState(
  run: (state: OpenClawTestState, fixture: AudienceFixture) => Promise<void>,
) {
  return withState(async (state) => {
    const options = { env: state.env };
    const creatorId = ensureProfileForEmail("audience-creator@example.test", options).id;
    const aliceId = ensureProfileForEmail("audience-alice@example.test", options).id;
    const bobId = ensureProfileForEmail("audience-bob@example.test", options).id;
    const carolId = ensureProfileForEmail("audience-carol@example.test", options).id;
    using _ = { [Symbol.dispose]: (await prepareUserProfileCatalog(options)).release };
    const client = createSessionMutationTestClient(creatorId);
    client.connect.scopes = ["operator.admin"];
    await run(state, {
      client,
      creatorId,
      beforeAccess: { mode: "audience", profileIds: [aliceId, bobId] },
      afterAccess: { mode: "audience", profileIds: [aliceId] },
      expandedAccess: { mode: "audience", profileIds: [aliceId, bobId, carolId] },
    });
  });
}

async function patch(
  fixture: AudienceFixture,
  method: "sessions.patch" | "sessions.patchMany",
  guard?: { assertCurrent(): void; assertTargetCurrent(): void },
  access = fixture.afterAccess,
) {
  const target = {
    key,
    expectedSessionId: sessionId,
    expectedLifecycleRevision: lifecycleRevision,
  };
  const params =
    method === "sessions.patch" ? { ...target, access } : { targets: [target], patch: { access } };
  const context = createSessionMutationTestContext({});
  const admission = await resolveSessionMutationAuthorizationAsync({
    client: fixture.client,
    method,
    requestParams: params,
    context,
  });
  expect(admission.error).toBeNull();
  if (!admission.authorization) {
    throw new Error("Expected retained session mutation authority");
  }
  const authorization = admission.authorization;
  const responses: Parameters<RespondFn>[] = [];
  try {
    await sessionMutationHandlers[method]!({
      req: { type: "req", id: method, method, params },
      params,
      client: fixture.client,
      context,
      isWebchatConnect: () => false,
      sessionMutationAuthorization: guard
        ? {
            ...authorization,
            assertCurrent: () => {
              authorization.assertCurrent();
              guard.assertCurrent();
            },
            assertTargetCurrent: (requestedTarget) => {
              authorization.assertTargetCurrent(requestedTarget);
              guard.assertTargetCurrent();
            },
          }
        : authorization,
      respond: (...args) => responses.push(args),
    });
    return responses;
  } finally {
    authorization.release?.();
  }
}

it.each(["sessions.patch", "sessions.patchMany"] as const)(
  "%s dispatches Stop using committed preimage and postimage",
  async (method) =>
    withAudienceState(async (state, fixture) => {
      const { beforeAccess, afterAccess } = fixture;
      const scope = { agentId: "main", env: state.env, sessionKey: key };
      await upsertSessionEntryCore(scope, {
        sessionId,
        lifecycleRevision,
        updatedAt: 1,
        access: beforeAccess,
        createdActor: { type: "human", source: "profile", id: fixture.creatorId },
      });
      const db = openOpenClawAgentDatabase({ agentId: "main", env: state.env });
      const events: string[] = [];
      const observed: audienceStop.CommittedAudienceChange[] = [];
      const stop = vi
        .spyOn(audienceStop, "requestStopForCommittedSessionAudience")
        .mockImplementation((change) => {
          const row = db.db
            .prepare("SELECT entry_json FROM session_nodes WHERE session_key = ?")
            .get(key) as { entry_json: string } | undefined;
          const actual = row && JSON.parse(row.entry_json);
          events.push(
            !row
              ? "missing-row"
              : JSON.stringify(actual?.access) === JSON.stringify(afterAccess)
                ? "committed-row"
                : "other-row",
          );
          observed.push(structuredClone({ ...change, context: undefined }) as typeof change);
          events.push("stop");
          return Promise.resolve();
        });
      const responses = await patch(fixture, method);
      events.push("response");
      expect(responses[0]?.[0]).toBe(true);
      if (method === "sessions.patchMany") {
        expect(responses[0]?.[1]).toMatchObject({ outcomes: [{ ok: true }] });
      }
      expect(stop).toHaveBeenCalledTimes(1);
      expect(events).toEqual(["committed-row", "stop", "response"]);
      expect(observed[0]).toMatchObject({
        session: {
          storePath: db.path,
          agentId: "main",
          sessionKey: key,
          sessionId: "test-session",
          lifecycleRevision: "test-lifecycle",
        },
        before: { access: beforeAccess },
        after: { access: afterAccess },
      });
      expect(loadSessionEntry(scope)?.access).toEqual(afterAccess);
    }),
);

it.each(["sessions.patch", "sessions.patchMany"] as const)(
  "%s does not dispatch Stop when its commit guard rolls back",
  async (method) =>
    withAudienceState(async (state, fixture) => {
      const { beforeAccess } = fixture;
      const scope = { agentId: "main", env: state.env, sessionKey: key };
      await upsertSessionEntryCore(scope, {
        sessionId,
        lifecycleRevision,
        updatedAt: 1,
        access: beforeAccess,
        createdActor: { type: "human", source: "profile", id: fixture.creatorId },
      });
      const events: string[] = [];
      let revoked = false;
      const stop = vi
        .spyOn(audienceStop, "requestStopForCommittedSessionAudience")
        .mockImplementation(async () => {
          events.push("stop");
        });
      const probe = sqliteWorkerOwnerProbe.admission(workerAdmission, (request, grant, admit) => {
        if (
          request.stage === "commit" &&
          isRecord(request.facts) &&
          (request.facts.kind === "session-entry-replacements" ||
            request.facts.kind === "session-entry-patch-committed" ||
            (isRecord(request.facts.publication) &&
              (request.facts.publication.kind === "session-entry-replacements" ||
                request.facts.publication.kind === "session-entry-patch-committed")))
        ) {
          events.push("commit-attempt");
          revoked = true;
        }
        admit(request, grant);
      });
      const check = () => {
        if (revoked) {
          events.push("guard-rejected");
          throw new Error("fixture: authorization revoked before commit");
        }
      };
      try {
        const responses = await patch(fixture, method, {
          assertCurrent: check,
          assertTargetCurrent: check,
        });
        if (method === "sessions.patch") {
          expect(responses[0]?.[0]).toBe(false);
        } else {
          expect(responses[0]?.[1]).toMatchObject({ outcomes: [{ ok: false }] });
        }
        events.push("rollback-observed");
        expect(events).toContain("commit-attempt");
        expect(events).toContain("guard-rejected");
        expect(events.at(-1)).toBe("rollback-observed");
        expect(stop).not.toHaveBeenCalled();
        expect(loadSessionEntry(scope)?.access).toEqual(beforeAccess);
      } finally {
        probe.mockRestore();
      }
    }),
);

it.each(["sessions.patch", "sessions.patchMany"] as const)(
  "%s does not dispatch Stop for an unchanged or expanded audience",
  async (method) =>
    withAudienceState(async (state, fixture) => {
      const { beforeAccess } = fixture;
      const scope = { agentId: "main", env: state.env, sessionKey: key };
      await upsertSessionEntryCore(scope, {
        sessionId,
        lifecycleRevision,
        updatedAt: 1,
        access: beforeAccess,
        createdActor: { type: "human", source: "profile", id: fixture.creatorId },
      });
      const stop = vi
        .spyOn(audienceStop, "requestStopForCommittedSessionAudience")
        .mockImplementation(async () => {});
      const unchanged = await patch(fixture, method, undefined, beforeAccess);
      const expanded = await patch(fixture, method, undefined, fixture.expandedAccess);
      expect(unchanged[0]?.[0]).toBe(true);
      expect(expanded[0]?.[0]).toBe(true);
      if (method === "sessions.patchMany") {
        expect(unchanged[0]?.[1]).toMatchObject({ outcomes: [{ ok: true }] });
        expect(expanded[0]?.[1]).toMatchObject({ outcomes: [{ ok: true }] });
      }
      expect(stop).not.toHaveBeenCalled();
      expect(loadSessionEntry(scope)?.access).toEqual(fixture.expandedAccess);
    }),
);
